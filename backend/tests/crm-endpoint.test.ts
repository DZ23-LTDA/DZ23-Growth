import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { crmRouteAccess } from '../api/src/access-control/route-inventory/f2-funil.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { inMemoryCrmStore } from '../api/src/crm/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerCrmRoutes } from '../api/src/plugins/crm.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C7: API do funil sem banco (Postgres real em crm.integration.test.ts), com os perfis prontos
 * da A2 numa empresa A e a API de vendas da C4 ligada ao mesmo armazenamento:
 *   - perfil decide ANTES do corpo: perfil vazio 403 ACCESS_* em toda rota do fragmento f2-funil;
 *     o fragmento cobre exatamente as rotas do plugin;
 *   - vendedor "só os seus": lista e total só com as dele; mover a do colega → 403 ACCESS_OWN_ONLY;
 *   - etapas e funis: gravar exige settings.edit (vendedor 403; administrador grava);
 *   - orçamento pelo funil aparece em /api/sales/documents; repetir devolve o mesmo; converter o
 *     orçamento em venda (C4) marca a oportunidade como ganha;
 *   - 422 perder sem motivo, 409 STAGE_NOT_EMPTY, contador sem vendas 403, trilha fora → 503 e nada gravado.
 */
const tenant = 'tenant-c7';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2026-12-02';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  admin: { id: 'user-admin', companyRole: 'operator', tenantRole: 'operator', preset: 'administrador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { audit?: AuditSink } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: actor.preset === 'vazio' ? empty : presets[actor.preset] });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesStore = inMemorySalesStore();
  const crmStore = inMemoryCrmStore();
  const auditStore = new InMemoryAuditTrailStore();
  const audit = options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' });
  const sales = {
    receivables: new RecordingReceivablesPort(scopeA),
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    store: salesStore,
    lookups: { parties, catalog, pricing },
    today: () => TODAY,
  };

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const vendedora = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));

  const app = Fastify();
  apps.push(app);
  const routes: string[] = [];
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) if (method !== 'HEAD' && route.url.startsWith('/api/crm')) routes.push(`${method} ${route.url}`);
  });
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    const name = request.headers['x-test-actor'];
    const actor = typeof name === 'string' ? actors[name] : undefined;
    if (!actor) return;
    request.authenticated = true;
    request.actor = { id: actor.id, role: actor.companyRole === 'company_owner' ? 'tenant_owner' : 'operator', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: actor.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole,
      companyRole: actor.companyRole,
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesRoutes(app, { ...sales, audit });
  await registerCrmRoutes(app, { sales, store: crmStore, lookups: { parties, pricing }, audit });
  await app.ready();
  return { app, routes, crmStore, auditStore, cliente, item, vendedora };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-c7-${String(++keySequence).padStart(6, '0')}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Fixture = Awaited<ReturnType<typeof buildFixture>>;

async function pipelines(f: Fixture, actor = 'dono') {
  const response = await call(f.app, actor, 'GET', '/api/crm/pipelines');
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data.items as Array<{ id: string; isDefault: boolean; stages: Array<{ id: string; name: string; kind: string }> }>;
}

async function createOpportunity(f: Fixture, actor: string, body: Record<string, unknown>) {
  const response = await call(f.app, actor, 'POST', '/api/crm/opportunities', body);
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; stageId: string; ownerId: string; status: string; quoteId?: string };
}

describe('F2-C7: perfil e inventário', () => {
  it('o fragmento f2-funil cobre exatamente as rotas registradas pelo plugin', async () => {
    const f = await buildFixture();
    expect([...f.routes].sort()).toEqual(Object.keys(crmRouteAccess.routes).sort());
  });

  it('perfil vazio recebe 403 ACCESS_* em toda rota do fragmento, antes do corpo', async () => {
    const f = await buildFixture();
    for (const route of Object.keys(crmRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH' | 'DELETE', string];
      const response = await call(f.app, 'vazio', method, path.replace(':id', uuid(9)), method === 'GET' || method === 'DELETE' ? undefined : { lixo: true });
      expect(response.status, route).toBe(403);
      expect(response.body.error?.code, route).toMatch(/^ACCESS_/u);
    }
  });

  it('sem sessão: 401; contador (sem vendas) 403 na lista', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', '/api/crm/opportunities')).status).toBe(401);
    const response = await call(f.app, 'contador', 'GET', '/api/crm/opportunities');
    expect(response.status).toBe(403);
    expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });
});

describe('F2-C7: funil e oportunidades pela API', () => {
  it('funil padrão com 5 etapas na primeira leitura', async () => {
    const f = await buildFixture();
    const [standard] = await pipelines(f);
    expect(standard!.isDefault).toBe(true);
    expect(standard!.stages.map((stage) => stage.name)).toEqual(['Novo lead', 'Qualificado', 'Proposta', 'Fechado ganho', 'Perdido']);
    expect(f.auditStore.rows.filter((row) => row.action === 'crm.pipeline.create_default')).toHaveLength(1);
  });

  it('vendedor só vê as dele (lista e total) e não move a do colega (404, como inexistente)', async () => {
    const f = await buildFixture();
    const [standard] = await pipelines(f);
    const own = await createOpportunity(f, 'vendedor', { title: 'Minha', valueCents: 1000 });
    const other = await createOpportunity(f, 'vendedor2', { title: 'Do colega', valueCents: 2000 });
    expect(own.ownerId).toBe('user-vendedor');

    const mine = await call(f.app, 'vendedor', 'GET', '/api/crm/opportunities');
    expect(mine.status).toBe(200);
    expect(mine.body.data.items.map((item: { id: string }) => item.id)).toEqual([own.id]);
    expect(mine.body.data.total).toBe(1);
    const all = await call(f.app, 'dono', 'GET', '/api/crm/opportunities');
    expect(all.body.data.total).toBe(2);

    const moved = await call(f.app, 'vendedor', 'POST', `/api/crm/opportunities/${other.id}/move`, { stageId: standard!.stages[1]!.id });
    expect(moved.status).toBe(404);
    expect(moved.body.error?.code).toMatch(/_NOT_FOUND$/u);
    const after = await call(f.app, 'dono', 'GET', `/api/crm/opportunities/${other.id}`);
    expect(after.body.data.opportunity.stageId).toBe(other.stageId);

    const ok = await call(f.app, 'vendedor', 'POST', `/api/crm/opportunities/${own.id}/move`, { stageId: standard!.stages[1]!.id, position: 0 });
    expect(ok.status).toBe(200);
    expect(ok.body.data.stageId).toBe(standard!.stages[1]!.id);
  });

  it('etapas e funis: vendedor não grava (403); administrador cria etapa; etapa com oportunidade → 409 STAGE_NOT_EMPTY', async () => {
    const f = await buildFixture();
    const [standard] = await pipelines(f);
    const denied = await call(f.app, 'vendedor', 'POST', '/api/crm/stages', { pipelineId: standard!.id, name: 'Negociação', kind: 'aberta', probabilityBp: 7000 });
    expect(denied.status).toBe(403);
    const created = await call(f.app, 'admin', 'POST', '/api/crm/stages', { pipelineId: standard!.id, name: 'Negociação', kind: 'aberta', probabilityBp: 7000 });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await createOpportunity(f, 'dono', { title: 'Na etapa', stageId: created.body.data.id });
    const blocked = await call(f.app, 'admin', 'DELETE', `/api/crm/stages/${created.body.data.id}`);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error?.code).toBe('STAGE_NOT_EMPTY');
  });

  it('perder sem motivo: 422; com motivo: perdida', async () => {
    const f = await buildFixture();
    const created = await createOpportunity(f, 'dono', { title: 'Vai perder' });
    const missing = await call(f.app, 'dono', 'POST', `/api/crm/opportunities/${created.id}/lose`, {});
    expect(missing.status).toBe(422);
    expect(missing.body.error?.code).toBe('OPPORTUNITY_LOST_REASON_REQUIRED');
    const lost = await call(f.app, 'dono', 'POST', `/api/crm/opportunities/${created.id}/lose`, { reason: 'Preço alto' });
    expect(lost.status).toBe(200);
    expect(lost.body.data.status).toBe('perdida');
  });

  it('orçamento pelo funil: aparece nas vendas, repetir devolve o mesmo; converter em venda marca a oportunidade como ganha', async () => {
    const f = await buildFixture();
    const created = await createOpportunity(f, 'vendedor', { title: 'Projeto', partyId: f.cliente.id, salespersonId: f.vendedora.id, valueCents: 20000 });
    const noParty = await createOpportunity(f, 'vendedor', { title: 'Sem cliente', contactName: 'Ana' });
    const refused = await call(f.app, 'vendedor', 'POST', `/api/crm/opportunities/${noParty.id}/quote`, { idempotencyKey: key(), items: [{ itemId: f.item.id, quantity: '2' }] });
    expect(refused.status).toBe(422);
    expect(refused.body.error?.code).toBe('OPPORTUNITY_PARTY_REQUIRED');

    const quoted = await call(f.app, 'vendedor', 'POST', `/api/crm/opportunities/${created.id}/quote`, { idempotencyKey: key(), items: [{ itemId: f.item.id, quantity: '2' }] });
    expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
    const quote = quoted.body.data.quote as { id: string; kind: string; origin: string; opportunityId: string; ownerId: string };
    expect(quote).toMatchObject({ kind: 'orcamento', origin: 'funil', opportunityId: created.id, ownerId: 'user-vendedor' });
    const again = await call(f.app, 'vendedor', 'POST', `/api/crm/opportunities/${created.id}/quote`, { idempotencyKey: key(), items: [{ itemId: f.item.id, quantity: '2' }] });
    expect(again.body.data.quote.id).toBe(quote.id);
    const listed = await call(f.app, 'vendedor', 'GET', '/api/sales/documents?kind=orcamento');
    expect(listed.body.data.items.map((doc: { id: string }) => doc.id)).toEqual([quote.id]);

    const converted = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${quote.id}/convert`, { to: 'venda', idempotencyKey: key() });
    expect(converted.status, JSON.stringify(converted.body)).toBe(200);
    const after = await call(f.app, 'vendedor', 'GET', `/api/crm/opportunities/${created.id}`);
    expect(after.body.data.opportunity.status).toBe('ganha');
  });

  it('trilha fora do ar: 503 e nada gravado', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('trilha fora'); } };
    const f = await buildFixture({ audit: failing });
    const response = await call(f.app, 'dono', 'POST', '/api/crm/opportunities', { title: 'Não grava' });
    expect(response.status).toBe(503);
    const list = await f.crmStore.repository.listOpportunities(scopeA, {});
    expect(list.total).toBe(0);
  });
});
