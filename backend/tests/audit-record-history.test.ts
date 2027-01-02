import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerAuditTrailRoutes } from '../api/src/plugins/audit-trail.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { validEnv } from './helpers/env.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuditTrailInsertRow } from '../api/src/audit-trail/index.js';
import type { AccessGrant } from '../api/src/access-control/access.types.js';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F1-D3 (pendências da D4):
 *   - `GET /api/audit` devolve `actorName` (nome de exibição do usuário; nada além do nome);
 *   - `GET /api/audit/records/:resource/:recordId`: histórico de UM registro, liberado por quem pode
 *     VER aquele registro (decideAccess(recurso, view, registro)), sem precisar de `audit.view`.
 *     Escopo sempre o da sessão; registro fora do escopo do perfil → 403; excluído → só quem vê
 *     o recurso inteiro.
 */

const tenant = 'tenant-d3h';
const companyA = 'company-a';
const companyB = 'company-b';
const scopeA = { tenantId: tenant, companyId: companyA };

const actors: Record<string, { id: string; tenantRole: string; companyRole: string }> = {
  dono: { id: 'user-dono', tenantRole: 'tenant_owner', companyRole: 'company_owner' },
  vendedor: { id: 'user-vendedor', tenantRole: 'operator', companyRole: 'operator' },
  comprasProprias: { id: 'user-compras-proprias', tenantRole: 'operator', companyRole: 'operator' },
  // FIX-F5-O2: compras da empresa inteira (sem "só os seus"), sem unidade de negócio na sessão e sem ser dono.
  comprasTodas: { id: 'user-compras-todas', tenantRole: 'operator', companyRole: 'operator' },
};

class MemoryRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource; companyId: string }> = [];

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData, companyId = companyA): string {
    const id = randomUUID();
    this.rows.push({ ...data, id, resource, tenantId: tenant, companyId });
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

// F3-C5: o exemplo era o financeiro antigo (conta bancária fora do escopo); o recurso acabou e o exemplo de
// "registro fora do alcance do perfil" passa a ser compras só das próprias (vendedor não tem compras).
const purchasesOwnOnly: AccessGrant[] = [
  { resource: 'purchases', actions: ['view', 'create', 'edit'], ownOnly: true },
];

function event(overrides: Partial<AuditTrailInsertRow>): AuditTrailInsertRow {
  return {
    tenantId: tenant, companyId: companyA, actorId: 'user-dono', actorKind: 'user', action: 'record.update',
    resource: 'contacts', recordId: null, summary: 'Editou um cliente', changes: null, requestId: null, ipHash: null,
    ...overrides,
  };
}

async function buildFixture() {
  const records = new MemoryRecords();
  const store = new InMemoryAuditTrailStore();
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const ownPurchases = access.addProfile(scopeA, { name: 'Compras só as suas', grants: purchasesOwnOnly, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember(scopeA, { userId: actors.dono!.id, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });
  access.addMember(scopeA, { userId: actors.vendedor!.id, companyRole: 'operator', accessProfileId: presets.vendedor });
  access.addMember(scopeA, { userId: actors.comprasProprias!.id, companyRole: 'operator', accessProfileId: ownPurchases });
  const allPurchases = access.addProfile(scopeA, { name: 'Compras da empresa', grants: [{ resource: 'purchases', actions: ['view', 'create', 'edit', 'delete'], ownOnly: false }],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
  access.addMember(scopeA, { userId: actors.comprasTodas!.id, companyRole: 'operator', accessProfileId: allPurchases });
  const units = { companyHasUnits: false };
  const names: Record<string, string> = { 'user-dono': 'Ana Dona', 'user-vendedor': 'Bruno Vendas' };

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('access', new AccessService(access));
  // FIX-F5-O2: a empresa tem unidade de negócio? (o histórico de registro excluído de recurso por unidade depende disso).
  app.decorate('inventoryStock', { hasBusinessUnits: async () => units.companyHasUnits } as unknown as FastifyInstance['inventoryStock']);
  app.decorate('config', config);
  app.decorate('users', {
    getUsersByIds: async (ids: string[]) => new Map(ids.filter((id) => names[id])
      .map((id) => [id, { id, email: `${id}@exemplo.com.br`, status: 'active', profile: { displayName: names[id] } }])),
  } as unknown as FastifyInstance['users']);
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
  await registerAuditTrailRoutes(app, config, { repository: store, queryRepository: store });
  await app.ready();
  return { app, records, store, units };
}

async function get(app: FastifyInstance, actor: string, url: string) {
  const response = await app.inject({ method: 'GET', url, headers: { 'x-test-actor': actor } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error?: { code: string } | null } };
}

describe('F1-D3: GET /api/audit devolve o nome de quem agiu', () => {
  it('actorName vem do nome de exibição do usuário; sem e-mail; sistema e desconhecido ficam null', async () => {
    const { app, store } = await buildFixture();
    await store.insert(event({ actorId: 'user-dono', summary: 'Dono editou' }));
    await store.insert(event({ actorId: 'system', actorKind: 'system', summary: 'Sistema' }));
    await store.insert(event({ actorId: 'user-sumiu', summary: 'Ex-membro' }));
    const response = await get(app, 'dono', '/api/audit');
    expect(response.status).toBe(200);
    const byActor = Object.fromEntries(response.body.data.items.map((item: { actorId: string; actorName: string | null }) => [item.actorId, item.actorName]));
    expect(byActor).toEqual({ 'user-dono': 'Ana Dona', system: null, 'user-sumiu': null });
    expect(JSON.stringify(response.body)).not.toContain('@exemplo.com.br');
  });
});

describe('F1-D3: GET /api/audit/records/:resource/:recordId (histórico de um registro)', () => {
  it('vendedor (sem audit.view) vê o histórico do cliente que ele pode ver, com o nome do autor', async () => {
    const { app, records, store } = await buildFixture();
    const id = records.seed('contacts', { name: 'Maria' });
    const other = records.seed('contacts', { name: 'João' });
    await store.insert(event({ recordId: id, actorId: 'user-vendedor', summary: 'Criou' }));
    await store.insert(event({ recordId: other, summary: 'Outro registro' }));
    await store.insert(event({ recordId: id, resource: 'deals', summary: 'Mesmo id, outro recurso' }));
    await store.insert(event({ recordId: id, companyId: companyB, summary: 'Outra empresa' }));

    expect((await get(app, 'vendedor', `/api/audit?resource=contacts&recordId=${id}`)).status).toBe(403);
    const response = await get(app, 'vendedor', `/api/audit/records/contacts/${id}`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.data.items.map((item: { summary: string }) => item.summary)).toEqual(['Criou']);
    expect(response.body.data.items[0]).toMatchObject({ actorId: 'user-vendedor', actorName: 'Bruno Vendas', resource: 'contacts', recordId: id });
  });

  it('sem `view` no recurso → 404; registro fora do alcance do perfil (de outro dono) → 404, como inexistente', async () => {
    const { app, records, store } = await buildFixture();
    const entry = records.seed('purchases', { title: 'Compra de papel', ownerId: 'user-dono' });
    await store.insert(event({ resource: 'purchases', recordId: entry }));
    expect((await get(app, 'vendedor', `/api/audit/records/purchases/${entry}`)).status).toBe(404);
    const scoped = await get(app, 'comprasProprias', `/api/audit/records/purchases/${entry}`);
    expect(scoped.status).toBe(404);
    expect(scoped.body.error?.code).toMatch(/_NOT_FOUND$/u);
    expect(JSON.stringify(scoped.body)).not.toContain('Editou');
    expect((await get(app, 'dono', `/api/audit/records/purchases/${entry}`)).status).toBe(200);
  });

  it('F3-C5: histórico do financeiro antigo → 410 RESOURCE_MOVED (o histórico do título fica no razão), sem ler o registro', async () => {
    const { app, records, store } = await buildFixture();
    const entry = records.seed('tasks', { title: 'Só para ter um registro' });
    await store.insert(event({ resource: 'finance', recordId: entry }));
    for (const resource of ['finance', 'finance-categories', 'finance-cost-centers']) {
      const response = await get(app, 'dono', `/api/audit/records/${resource}/${entry}`);
      expect(response.status, resource).toBe(410);
      expect(response.body.error).toMatchObject({ code: 'RESOURCE_MOVED' });
      expect(JSON.stringify(response.body)).not.toContain('Editou');
    }
  });

  it('registro excluído (ou de outra empresa): só quem vê o recurso inteiro; o resto recebe 404', async () => {
    const { app, store } = await buildFixture();
    const deleted = randomUUID();
    await store.insert(event({ resource: 'purchases', recordId: deleted, action: 'record.delete', summary: 'Excluiu' }));
    const owner = await get(app, 'dono', `/api/audit/records/purchases/${deleted}`);
    expect(owner.status).toBe(200);
    expect(owner.body.data.items).toHaveLength(1);
    const restricted = await get(app, 'comprasProprias', `/api/audit/records/purchases/${deleted}`);
    expect(restricted.status).toBe(404);
    expect(JSON.stringify(restricted.body)).not.toContain('Excluiu');
  });

  it('FIX-F5-O2: registro excluído de recurso por UNIDADE — membro sem unidade (não dono) numa empresa COM unidades → 404 (sem unidade não é "sem restrição"); sem unidades na empresa, ou o dono → 200', async () => {
    const { app, store, units } = await buildFixture();
    const deleted = randomUUID();
    await store.insert(event({ resource: 'purchases', recordId: deleted, action: 'record.delete', summary: 'Excluiu a compra da loja 2' }));
    units.companyHasUnits = true;
    const hidden = await get(app, 'comprasTodas', `/api/audit/records/purchases/${deleted}`);
    expect(hidden.status).toBe(404);
    expect(JSON.stringify(hidden.body)).not.toContain('Excluiu');
    const owner = await get(app, 'dono', `/api/audit/records/purchases/${deleted}`);
    expect([owner.status, owner.body.data.items.length]).toEqual([200, 1]);
    units.companyHasUnits = false;
    const noUnits = await get(app, 'comprasTodas', `/api/audit/records/purchases/${deleted}`);
    expect([noUnits.status, noUnits.body.data.items.length]).toEqual([200, 1]);
  });

  it('recurso que não é de cadastro → 400/404 e sem sessão → 401', async () => {
    const { app } = await buildFixture();
    expect([400, 404]).toContain((await get(app, 'dono', '/api/audit/records/nao-existe/abc')).status);
    expect((await app.inject({ method: 'GET', url: '/api/audit/records/contacts/abc' })).statusCode).toBe(401);
  });
});
