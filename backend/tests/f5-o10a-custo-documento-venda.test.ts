import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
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
import type { AccessGrant, PresetProfileKey } from '../api/src/access-control/access.types.js';
import '../api/src/plugins/auth.js';

/*
 * FIX-O10A (M-02 da revisão independente da F5-J3): o documento de venda (orçamento, pedido, venda; também a venda espelho
 * do PDV e a venda faturada da OS, que são documentos de venda) leva em cada item o custo CADASTRADO do catálogo
 * (`items[].costCents`, copiado na hora da venda). É o mesmo custo que a F5-J2D cortou das rotas do catálogo
 * (`canViewCatalogCost`: dono, R-F5-08 sem o financeiro "só os seus" — R-F5-20 — ou `products.edit`). Quem não vê custo
 * (vendedor pronto: vendas "só os seus", produtos só ver) não recebe a chave em NENHUMA resposta de Vendas nem no orçamento
 * criado pelo funil; quem vê (dono, administrador, quem edita produtos) continua recebendo. O valor gravado não muda
 * (o servidor tira só da resposta). Dados SINTETICOS.
 */
const tenant = 'tenant-o10a';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2026-12-20';
const COST = 3150;

type Actor = { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'editor-produtos' };
const actors: Record<string, Actor> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  admin: { id: 'user-admin', companyRole: 'operator', tenantRole: 'operator', preset: 'administrador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  editor: { id: 'user-editor', companyRole: 'operator', tenantRole: 'operator', preset: 'editor-produtos' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture() {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  // Perfil próprio: vende (todos) e edita produtos, sem nenhuma concessão da R-F5-08 — vê o custo do catálogo (J2D).
  const editorGrants: AccessGrant[] = [
    { resource: 'sales', actions: ['view', 'create', 'edit'], ownOnly: false },
    { resource: 'products', actions: ['view', 'edit'], ownOnly: false },
  ];
  const editorProfile = access.addProfile(scopeA, { name: 'Vendas e produtos', grants: editorGrants });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, {
      userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole,
      accessProfileId: actor.preset === 'editor-produtos' ? editorProfile : presets[actor.preset],
    });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesStore = inMemorySalesStore();
  const auditStore = new InMemoryAuditTrailStore();
  const audit = new AuditTrailService({ repository: auditStore, nodeEnv: 'test' });
  const sales = {
    receivables: new RecordingReceivablesPort(scopeA),
    commissions: new RecordingCommissionsPort(),
    inventory: new RecordingInventoryPort(),
    store: salesStore,
    lookups: { parties, catalog, pricing },
    today: () => TODAY,
  };
  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria SINTETICO', sku: 'CONS-O10A', unit: 'H', salePriceCents: 10000, costPriceCents: COST,
  }, 'user-dono'));
  await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));

  const app = Fastify();
  apps.push(app);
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
      actorId: actor.id, tenantId: tenant, companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: actor.id, role: actor.tenantRole, status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: actor.id, role: actor.companyRole, status: 'active' },
      tenantRole: actor.tenantRole, companyRole: actor.companyRole, status: 'active', allowedCompanyIds: [companyA], allowedBusinessUnitIds: [],
      roles: [actor.tenantRole, actor.companyRole],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  await registerSalesRoutes(app, { ...sales, audit });
  await registerCrmRoutes(app, { sales, store: inMemoryCrmStore(), lookups: { parties, pricing }, audit });
  await app.ready();
  return { app, salesStore, cliente, item };
}

type Body = { data: any; error: { code: string; message: string } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste
type Fixture = Awaited<ReturnType<typeof buildFixture>>;

async function call(app: FastifyInstance, actor: string, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: { 'x-test-actor': actor }, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-o10a-${String(++keySequence).padStart(6, '0')}`;

/** Todas as chaves `costCents` de qualquer item de qualquer documento dentro da resposta. */
function costsIn(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(costsIn);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([field, inner]) => (field === 'costCents' ? [inner] : costsIn(inner)));
}

async function quoteBy(f: Fixture, actor: string) {
  const response = await call(f.app, actor, 'POST', '/api/sales/documents', {
    kind: 'orcamento', idempotencyKey: key(), partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '2' }],
  });
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response;
}

/** Percorre as respostas de Vendas que devolvem documento (criar, ler, listar, alterar, status, duplicar, converter). */
async function salesResponses(f: Fixture, actor: string) {
  const created = await quoteBy(f, actor);
  const id = created.body.data.id as string;
  const read = await call(f.app, actor, 'GET', `/api/sales/documents/${id}`);
  const listed = await call(f.app, actor, 'GET', '/api/sales/documents');
  const updated = await call(f.app, actor, 'PATCH', `/api/sales/documents/${id}`, { notes: 'Observação SINTETICO' });
  const sent = await call(f.app, actor, 'POST', `/api/sales/documents/${id}/status`, { status: 'enviado' });
  const duplicated = await call(f.app, actor, 'POST', `/api/sales/documents/${id}/duplicate`, { idempotencyKey: key() });
  const order = await call(f.app, actor, 'POST', `/api/sales/documents/${id}/convert`, { to: 'pedido', idempotencyKey: key() });
  const responses = { created, read, listed, updated, sent, duplicated, order };
  for (const [name, response] of Object.entries(responses)) expect(response.status, `${name}: ${JSON.stringify(response.body)}`).toBeLessThan(300);
  return { id, orderId: order.body.data.id as string, responses };
}

describe('FIX-O10A (M-02): custo do catálogo no documento de venda só para quem vê custo', () => {
  it('vendedor não recebe costCents nos itens do documento de venda (R-F5-08/J2D) em nenhuma resposta de Vendas', async () => {
    const f = await buildFixture();
    const { responses } = await salesResponses(f, 'vendedor');
    for (const [name, response] of Object.entries(responses)) {
      expect(response.body.data.items ?? response.body.data, name).toBeDefined();
      expect(costsIn(response.body.data), `${name} não pode trazer costCents`).toEqual([]);
    }
    // A linha continua inteira (preço, quantidade, total) — só a chave do custo sai.
    expect(responses.read.body.data.items[0]).toMatchObject({ itemId: f.item.id, quantity: '2', unitPriceCents: 10000, lineTotalCents: 20000 });
  });

  it('o custo continua gravado no documento (o corte é só da resposta): o dono lê o documento do vendedor com costCents', async () => {
    const f = await buildFixture();
    const { id, orderId } = await salesResponses(f, 'vendedor');
    for (const documentId of [id, orderId]) {
      const read = await call(f.app, 'dono', 'GET', `/api/sales/documents/${documentId}`);
      expect(read.status).toBe(200);
      expect(read.body.data.items[0].costCents).toBe(COST);
    }
    const stored = await f.salesStore.repository.get(scopeA, id);
    expect(stored?.items[0]?.costCents).toBe(COST);
  });

  it('dono, administrador e quem edita produtos recebem costCents em todas as respostas de Vendas que trazem itens', async () => {
    for (const actor of ['dono', 'admin', 'editor']) {
      const f = await buildFixture();
      const { responses } = await salesResponses(f, actor);
      // A lista devolve o resumo do documento (sem itens): não há custo a cortar nem a mostrar.
      const { listed: _listed, ...withItems } = responses;
      for (const [name, response] of Object.entries(withItems)) {
        const costs = costsIn(response.body.data);
        expect(costs.length, `${actor}/${name}`).toBeGreaterThan(0);
        expect(new Set(costs), `${actor}/${name}`).toEqual(new Set([COST]));
      }
    }
  });

  it('orçamento criado pelo funil (POST /api/crm/opportunities/:id/quote): vendedor sem costCents; dono com', async () => {
    const f = await buildFixture();
    for (const [actor, expected] of [['vendedor', []], ['dono', [COST]]] as const) {
      const opportunity = await call(f.app, actor, 'POST', '/api/crm/opportunities', { title: `Oportunidade SINTETICO ${actor}`, partyId: f.cliente.id });
      expect(opportunity.status, JSON.stringify(opportunity.body)).toBe(201);
      const quoted = await call(f.app, actor, 'POST', `/api/crm/opportunities/${opportunity.body.data.id}/quote`, {
        idempotencyKey: key(), items: [{ itemId: f.item.id, quantity: '1' }],
      });
      expect(quoted.status, JSON.stringify(quoted.body)).toBe(200);
      expect(quoted.body.data.quote.items).toHaveLength(1);
      expect(costsIn(quoted.body.data), actor).toEqual(expected);
    }
  });
});
