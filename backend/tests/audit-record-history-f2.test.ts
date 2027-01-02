import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository, inMemoryCatalogBackend } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { FiscalReferenceService, InMemoryFiscalReferenceRepository } from '../api/src/fiscal-reference/index.js';
import { inMemoryPartiesStore } from '../api/src/parties/index.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerCatalogRoutes } from '../api/src/plugins/catalog.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerPartiesRoutes } from '../api/src/plugins/parties.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-FIX7 item 1: o histórico do registro (`GET /api/audit/records/:resource/:recordId`) passa a
 * aceitar pessoas (`parties`) e itens do catálogo (`catalog_items`), com a mesma regra de quem vê o
 * próprio cadastro:
 *   - pessoas: `decidePartyView` (papel → customers/suppliers, dono para "só os seus");
 *   - itens: `products.view` conferido contra o dono do item ("só os seus");
 *   - cadastro que não existe mais (excluído): só quem vê o recurso inteiro; o resto, 404;
 *   - recurso desconhecido continua 400/404 e os de workspace_records continuam como antes.
 */

const tenant = 'tenant-fix7';
const companyA = 'company-a';
const companyB = 'company-b';
const scopeA = { tenantId: tenant, companyId: companyA };

type Preset = PresetProfileKey | 'vazio' | 'clientes-proprios' | 'produtos-proprios';
const actors: Record<string, { id: string; tenantRole: string; companyRole: string; preset: Preset }> = {
  dono: { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner', preset: 'dono' },
  vendedor: { id: 'user-vendedor', tenantRole: 'operator', companyRole: 'operator', preset: 'vendedor' },
  comprador: { id: 'user-comprador', tenantRole: 'operator', companyRole: 'operator', preset: 'comprador' },
  atendente: { id: 'user-atendente', tenantRole: 'operator', companyRole: 'operator', preset: 'atendente' },
  vazio: { id: 'user-vazio', tenantRole: 'operator', companyRole: 'operator', preset: 'vazio' },
  clientesProprios: { id: 'user-cli-proprio', tenantRole: 'operator', companyRole: 'operator', preset: 'clientes-proprios' },
  produtosProprios: { id: 'user-prod-proprio', tenantRole: 'operator', companyRole: 'operator', preset: 'produtos-proprios' },
};

const ownCustomers: AccessGrant[] = [{ resource: 'customers', actions: ['view', 'create', 'edit'], ownOnly: true }];
const ownProducts: AccessGrant[] = [{ resource: 'products', actions: ['view', 'create', 'edit'], ownOnly: true }];

class MemoryRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource; companyId: string }> = [];

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData): string {
    const id = randomUUID();
    this.rows.push({ ...data, id, resource, tenantId: tenant, companyId: companyA });
    return id;
  }

  async get(input: { companyId: string; resource: WorkspaceRecordResource; id: string }) {
    const row = this.rows.find((item) => item.companyId === input.companyId && item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }
}

const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

function event(overrides: Partial<AuditTrailInsertRow>): AuditTrailInsertRow {
  return {
    tenantId: tenant, companyId: companyA, actorId: 'user-dono', actorKind: 'user', action: 'party.update',
    resource: 'parties', recordId: null, summary: 'Cadastro alterado', changes: null, requestId: null, ipHash: null,
    ...overrides,
  };
}

async function buildFixture() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const customersOwn = access.addProfile(scopeA, { name: 'Clientes só os seus', grants: ownCustomers });
  const productsOwn = access.addProfile(scopeA, { name: 'Produtos só os seus', grants: ownProducts });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty
      : actor.preset === 'clientes-proprios' ? customersOwn
        : actor.preset === 'produtos-proprios' ? productsOwn
          : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const records = new MemoryRecords();
  const store = new InMemoryAuditTrailStore();
  const parties = inMemoryPartiesStore();
  const catalog = new InMemoryCatalogRepository();

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id, tenantId: tenant, companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active',
      allowedCompanyIds: [companyA], allowedBusinessUnitIds: [], roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  // Ordem do app.ts: a trilha antes do catálogo e das pessoas (eles registram a regra do histórico).
  await registerAuditTrailRoutes(app, config, { repository: store, queryRepository: store });
  await registerCatalogRoutes(app, config, {
    backend: inMemoryCatalogBackend(catalog),
    fiscal: new FiscalReferenceService({ repository: new InMemoryFiscalReferenceRepository([]) }),
  });
  await registerPartiesRoutes(app, { store: parties });
  await app.ready();

  const customer = await parties.repository.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente do Vendedor' }, actors.vendedor!.id);
  const customerOfOwnOnly = await parties.repository.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Próprio' }, actors.clientesProprios!.id);
  const supplier = await parties.repository.create(undefined, scopeA, { kind: 'pj', roles: ['supplier'], name: 'Fornecedor Só' }, actors.dono!.id);
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000,
  }, actors.dono!.id));
  const ownItem = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Instalação', sku: 'INST-1', unit: 'H', salePriceCents: 5000,
  }, actors.produtosProprios!.id));
  return { app, store, records, customer, customerOfOwnOnly, supplier, item, ownItem };
}

async function get(app: FastifyInstance, actor: string | null, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: actor ? { 'x-test-actor': actor } : {} });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error?: { code: string } | null } };
}

describe('F2-FIX7 item 1: histórico de uma pessoa (parties)', () => {
  it('vendedor vê o histórico do cliente (só os eventos daquela pessoa, desta empresa e do recurso parties)', async () => {
    const f = await buildFixture();
    await f.store.insert(event({ recordId: f.customer.id, actorId: 'user-vendedor', action: 'party.create', summary: 'Criou o cliente' }));
    await f.store.insert(event({ recordId: f.customer.id, summary: 'Alterou o cliente' }));
    await f.store.insert(event({ recordId: f.supplier.id, summary: 'Outra pessoa' }));
    await f.store.insert(event({ recordId: f.customer.id, resource: 'catalog_items', summary: 'Mesmo id, outro recurso' }));
    await f.store.insert(event({ recordId: f.customer.id, companyId: companyB, summary: 'Outra empresa' }));

    const response = await get(f.app, 'vendedor', `/api/audit/records/parties/${f.customer.id}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.items.map((item: { summary: string }) => item.summary).sort()).toEqual(['Alterou o cliente', 'Criou o cliente']);
    expect(response.body.data.items[0]).toMatchObject({ resource: 'parties', recordId: f.customer.id });
  });

  it('pessoa que o perfil não vê → 404 sem os eventos; "só os seus" vê só a pessoa dele', async () => {
    const f = await buildFixture();
    await f.store.insert(event({ recordId: f.supplier.id, summary: 'Segredo do fornecedor' }));
    await f.store.insert(event({ recordId: f.customer.id, summary: 'Cliente do vendedor' }));
    await f.store.insert(event({ recordId: f.customerOfOwnOnly.id, summary: 'Cliente próprio' }));

    const seller = await get(f.app, 'vendedor', `/api/audit/records/parties/${f.supplier.id}`);
    expect(seller.status).toBe(404);
    expect(seller.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(JSON.stringify(seller.body)).not.toContain('Segredo');

    const foreign = await get(f.app, 'clientesProprios', `/api/audit/records/parties/${f.customer.id}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(JSON.stringify(foreign.body)).not.toContain('Cliente do vendedor');
    const own = await get(f.app, 'clientesProprios', `/api/audit/records/parties/${f.customerOfOwnOnly.id}`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['Cliente próprio']);

    for (const actor of ['vazio', 'produtosProprios']) {
      const denied = await get(f.app, actor, `/api/audit/records/parties/${f.customer.id}`);
      expect(denied.status, actor).toBe(403);
      expect(denied.body.error?.code).toMatch(/^ACCESS_/u);
    }
    expect((await get(f.app, 'dono', `/api/audit/records/parties/${f.supplier.id}`)).status).toBe(200);
  });

  it('pessoa excluída (ou que nunca existiu): só quem vê todos os clientes e fornecedores; o resto 404; id inválido 404', async () => {
    const f = await buildFixture();
    const deleted = randomUUID();
    await f.store.insert(event({ recordId: deleted, action: 'party.delete', summary: 'Excluiu a pessoa' }));
    for (const actor of ['dono', 'comprador']) {
      const allowed = await get(f.app, actor, `/api/audit/records/parties/${deleted}`);
      expect(allowed.status, actor).toBe(200);
      expect(allowed.body.data.items).toHaveLength(1);
    }
    for (const actor of ['vendedor', 'clientesProprios']) {
      const hidden = await get(f.app, actor, `/api/audit/records/parties/${deleted}`);
      expect(hidden.status, actor).toBe(404);
      expect(JSON.stringify(hidden.body)).not.toContain('Excluiu');
    }
    expect((await get(f.app, 'dono', '/api/audit/records/parties/nao-e-uuid')).status).toBe(404);
  });

  it('sem sessão → 401', async () => {
    const f = await buildFixture();
    expect((await get(f.app, null, `/api/audit/records/parties/${f.customer.id}`)).status).toBe(401);
  });
});

describe('F2-FIX7 item 1: histórico de um item do catálogo (catalog_items)', () => {
  it('quem tem products.view vê o histórico do item; sem products → 403', async () => {
    const f = await buildFixture();
    await f.store.insert(event({ resource: 'catalog_items', recordId: f.item.id, action: 'catalog_item.update', summary: 'Preço alterado' }));
    await f.store.insert(event({ resource: 'catalog_items', recordId: f.ownItem.id, summary: 'Outro item' }));
    const seller = await get(f.app, 'vendedor', `/api/audit/records/catalog_items/${f.item.id}`);
    expect(seller.status, JSON.stringify(seller.body)).toBe(200);
    expect(seller.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['Preço alterado']);
    for (const actor of ['atendente', 'vazio']) {
      const denied = await get(f.app, actor, `/api/audit/records/catalog_items/${f.item.id}`);
      expect(denied.status, actor).toBe(403);
      expect(denied.body.error?.code).toMatch(/^ACCESS_/u);
    }
  });

  it('produtos "só os seus": vê o histórico do próprio item; o de outro dono → 403 ACCESS_OWN_ONLY', async () => {
    const f = await buildFixture();
    await f.store.insert(event({ resource: 'catalog_items', recordId: f.item.id, summary: 'Item do dono' }));
    await f.store.insert(event({ resource: 'catalog_items', recordId: f.ownItem.id, summary: 'Item próprio' }));
    const own = await get(f.app, 'produtosProprios', `/api/audit/records/catalog_items/${f.ownItem.id}`);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['Item próprio']);
    const foreign = await get(f.app, 'produtosProprios', `/api/audit/records/catalog_items/${f.item.id}`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(JSON.stringify(foreign.body)).not.toContain('Item do dono');
  });

  it('item excluído: só quem vê todos os produtos; "só os seus" recebe 404; id inválido 404', async () => {
    const f = await buildFixture();
    const deleted = randomUUID();
    await f.store.insert(event({ resource: 'catalog_items', recordId: deleted, action: 'catalog_item.delete', summary: 'Excluiu o item' }));
    const seller = await get(f.app, 'vendedor', `/api/audit/records/catalog_items/${deleted}`);
    expect(seller.status).toBe(200);
    expect(seller.body.data.items).toHaveLength(1);
    const own = await get(f.app, 'produtosProprios', `/api/audit/records/catalog_items/${deleted}`);
    expect(own.status).toBe(404);
    expect(JSON.stringify(own.body)).not.toContain('Excluiu');
    expect((await get(f.app, 'dono', '/api/audit/records/catalog_items/nao-e-uuid')).status).toBe(404);
  });
});

describe('F2-FIX7 item 1: o resto do histórico não muda', () => {
  it('recurso desconhecido → 400/404; workspace_records seguem a regra de antes', async () => {
    const f = await buildFixture();
    expect([400, 404]).toContain((await get(f.app, 'dono', '/api/audit/records/nao-existe/abc')).status);
    expect([400, 404]).toContain((await get(f.app, 'dono', `/api/audit/records/catalog_categories/${randomUUID()}`)).status);
    const contact = f.records.seed('contacts', { name: 'Maria' });
    await f.store.insert(event({ resource: 'contacts', recordId: contact, summary: 'Contato' }));
    const response = await get(f.app, 'vendedor', `/api/audit/records/contacts/${contact}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['Contato']);
  });
});
