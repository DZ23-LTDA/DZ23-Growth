import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { salesRouteAccess } from '../api/src/access-control/route-inventory/f2-vendas.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerSalesRoutes } from '../api/src/plugins/sales.js';
import { inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { SalePrice, SalePricePort } from '../api/src/sales/sale-price.port.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C4: API de vendas sem banco (o Postgres real está em sales-concurrency.integration.test.ts),
 * com os perfis prontos da A2 numa empresa A:
 *   - perfil decide ANTES do corpo: contador (sem vendas) 403; atendente (vendas: só ver) não cria;
 *     perfil vazio recebe 403 ACCESS_* em toda rota do fragmento f2-vendas;
 *   - vendedor "só os seus" não lê venda de colega (404 pelo registro), não a vê na lista nem no total,
 *     não converte nem cancela a dela;
 *   - 1 clique pela API: converter duas vezes devolve a mesma venda, um só createForSale; GET traz as parcelas;
 *   - alçada de desconto: vendedor 403 SALES_DISCOUNT_APPROVAL_REQUIRED; administrador grava approvedDiscountBy;
 *   - auditoria na mesma transação: falha da trilha desfaz a escrita (503, nada gravado).
 */
const tenant = 'tenant-c4';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2026-12-02';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'restrito' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  admin: { id: 'user-admin', companyRole: 'operator', tenantRole: 'operator', preset: 'administrador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vendedor2: { id: 'user-vendedor-2', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  atendente: { id: 'user-atendente', companyRole: 'operator', tenantRole: 'operator', preset: 'atendente' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  restrito: { id: 'user-restrito', companyRole: 'operator', tenantRole: 'operator', preset: 'restrito' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function buildFixture(options: { audit?: AuditSink; price?: SalePricePort<unknown> } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const restricted = access.addProfile(scopeA, { name: 'Um centro', grants: [{ resource: 'reports', actions: ['view'], ownOnly: false }, { resource: 'finance_receivables', actions: ['view'], ownOnly: false }], scopes: { bankAccountIds: 'all', costCenterIds: [uuid(7)] } });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: actor.preset === 'vazio' ? empty : actor.preset === 'restrito' ? restricted : presets[actor.preset] });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemorySalesStore();
  const receivables = new RecordingReceivablesPort(scopeA);
  const commissions = new RecordingCommissionsPort();
  const auditStore = new InMemoryAuditTrailStore();

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Bom Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-1', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const vendedora = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  await store.transaction(scopeA, (tx) => store.repository.saveSettings(tx, scopeA, { maxDiscountBp: 1000 }, 'user-dono'));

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
  await registerSalesRoutes(app, {
    receivables,
    commissions,
    inventory: new RecordingInventoryPort(),
    store,
    lookups: { parties, catalog, pricing },
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    today: () => TODAY,
    ...(options.price ? { price: options.price } : {}),
  });
  await app.ready();
  return { app, store, parties, receivables, commissions, auditStore, cliente, item, vendedora };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

/** A conta do preço com resposta fixa: aqui só interessa o que a API pede e devolve. */
const contaFixa = (price: SalePrice): SalePricePort<unknown> => ({ price: async () => price, record: async () => undefined });

let keySequence = 0;
const key = () => `chave-c4-${String(++keySequence).padStart(6, '0')}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Fixture = Awaited<ReturnType<typeof buildFixture>>;

function document(f: Fixture, overrides: Record<string, unknown> = {}) {
  return { kind: 'orcamento', idempotencyKey: key(), partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '2' }], ...overrides };
}

async function create(f: Fixture, actor: string, overrides: Record<string, unknown> = {}) {
  const response = await call(f.app, actor, 'POST', '/api/sales/documents', document(f, overrides));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; number: number; ownerId: string; status: string; kind: string; approvedDiscountBy?: string };
}

describe('R27-B6 (PEND-146): vendas cobradas sem o IPI e o ICMS-ST', () => {
  const URL_PREVIA = '/api/sales/uncollected-taxes';
  const pedido = { previewHash: 'a'.repeat(64), saleIds: [uuid(1)], dueDate: '2027-01-15' };

  it('só quem aprova nas configurações do financeiro vê a prévia e cobra; sem sessão, 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', URL_PREVIA)).status).toBe(401);
    for (const actor of ['vendedor', 'atendente']) {
      expect((await call(f.app, actor, 'GET', URL_PREVIA)).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
      expect((await call(f.app, actor, 'POST', `${URL_PREVIA}/charge`, {})).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await call(f.app, 'dono', 'GET', URL_PREVIA)).toMatchObject({ status: 200, body: { data: { items: [], totals: { sales: 0, differenceCents: 0 }, next: null } } });
  });

  it('corpo fora do formato → 400; prévia que não vale mais → 409', async () => {
    const f = await buildFixture();
    for (const errado of [{}, { ...pedido, dueDate: '15/01/2027' }, { ...pedido, saleIds: [] }, { ...pedido, amountCents: 1 }]) {
      expect(await call(f.app, 'dono', 'POST', `${URL_PREVIA}/charge`, errado), JSON.stringify(errado)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect(await call(f.app, 'dono', 'GET', `${URL_PREVIA}?after=x`)).toMatchObject({ status: 400 });
    expect(await call(f.app, 'dono', 'POST', `${URL_PREVIA}/charge`, pedido)).toMatchObject({ status: 409, body: { error: { code: 'SALES_UNCOLLECTED_TAXES_CHANGED' } } });
  });
});

describe('PEND-278: vendas sem a baixa de estoque', () => {
  const URL_LISTA = '/api/sales/pending-stock-outputs';
  const URL_COMPLETA = `${URL_LISTA}/${uuid(1)}/complete`;

  it('só quem aprova no estoque vê a lista e completa; sem sessão, 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', URL_LISTA)).status).toBe(401);
    for (const actor of ['vendedor', 'atendente']) {
      expect((await call(f.app, actor, 'GET', URL_LISTA)).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
      expect((await call(f.app, actor, 'POST', URL_COMPLETA, {})).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await call(f.app, 'dono', 'GET', URL_LISTA)).toMatchObject({ status: 200, body: { data: { items: [], next: null } } });
  });

  it('corpo fora do formato → 400; venda que saiu da lista → 409', async () => {
    const f = await buildFixture();
    const items = [{ productId: uuid(2), takeFromStock: true }];
    const certo = { previewHash: 'a'.repeat(64), items };
    for (const errado of [{}, { ...certo, previewHash: 'x' }, { previewHash: certo.previewHash }, { ...certo, items: [] }, { ...certo, items: [{ productId: uuid(2) }] }, { ...certo, saleIds: [uuid(1), uuid(2)] }]) {
      expect(await call(f.app, 'dono', 'POST', URL_COMPLETA, errado), JSON.stringify(errado)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect(await call(f.app, 'dono', 'GET', `${URL_LISTA}?after=x`)).toMatchObject({ status: 400 });
    expect(await call(f.app, 'dono', 'POST', URL_COMPLETA, certo)).toMatchObject({ status: 409, body: { error: { code: 'INVENTORY_PREVIEW_STALE' } } });
  });
});

it('PEND-278 e PEND-328: as listas de estoque são da empresa: "só os seus" não vê nem completa, e a resposta não diz se a venda existe', async () => {
  const f = await buildFixture();
  vi.spyOn(f.app.access, 'forRequest').mockResolvedValue({ profileId: 'custom', profileName: 'Personalizado', isOwner: false, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
    grants: [{ resource: 'inventory', actions: ['view', 'edit', 'approve'], ownOnly: true }, { resource: 'sales', actions: ['view', 'edit'], ownOnly: false }] });
  const body = { previewHash: 'a'.repeat(64), items: [{ productId: uuid(2), takeFromStock: true }] };
  for (const [method, url] of [['GET', '/api/sales/pending-stock-outputs'], ['POST', `/api/sales/pending-stock-outputs/${uuid(1)}/complete`],
    ['GET', '/api/sales/pending-stock-returns'], ['POST', `/api/sales/pending-stock-returns/${uuid(1)}/sales/${uuid(2)}/complete`]] as const) {
    const { status, body: answer } = await call(f.app, 'vendedor', method, url, method === 'POST' ? body : undefined);
    expect([status, answer.error?.code], `${method} ${url}`).toEqual([403, 'ACCESS_OWN_ONLY']);
  }
});

describe('PEND-328: mercadoria devolvida à espera da decisão no estoque', () => {
  const URL_LISTA = '/api/sales/pending-stock-returns';
  const URL_DECIDE = `${URL_LISTA}/${uuid(1)}/sales/${uuid(2)}/complete`;

  it('só quem aprova no estoque vê e decide; sem sessão, 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', URL_LISTA)).status).toBe(401);
    for (const actor of ['vendedor', 'atendente']) {
      expect((await call(f.app, actor, 'GET', URL_LISTA)).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
      expect((await call(f.app, actor, 'POST', URL_DECIDE, {})).body.error?.code, actor).toBe('ACCESS_ACTION_DENIED');
    }
    expect(await call(f.app, 'dono', 'GET', URL_LISTA)).toMatchObject({ status: 200, body: { data: { items: [], next: null } } });
  });

  it('pedido fora do formato → 400; devolução que saiu da lista → 409', async () => {
    const f = await buildFixture();
    const certo = { previewHash: 'a'.repeat(64), items: [{ productId: uuid(3), putBack: true }] };
    for (const errado of [{}, { ...certo, previewHash: 'x' }, { ...certo, items: [] }, { ...certo, items: [{ productId: uuid(3) }] }, { ...certo, valueCents: 1 }]) {
      expect(await call(f.app, 'dono', 'POST', URL_DECIDE, errado), JSON.stringify(errado)).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect(await call(f.app, 'dono', 'GET', `${URL_LISTA}?afterReturn=${uuid(1)}`)).toMatchObject({ status: 400 });
    expect(await call(f.app, 'dono', 'POST', URL_DECIDE, certo)).toMatchObject({ status: 409, body: { error: { code: 'INVENTORY_PREVIEW_STALE' } } });
  });
});

describe('F2-C4: acesso decidido pelo perfil antes do corpo', () => {
  it('sem sessão: 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', '/api/sales/documents')).status).toBe(401);
    expect((await call(f.app, null, 'POST', '/api/sales/documents', document(f))).status).toBe(401);
  });

  it('contador (sem vendas) recebe 403 ACCESS_ACTION_DENIED em listar, ler e criar', async () => {
    const f = await buildFixture();
    const quote = await create(f, 'dono');
    const list = await call(f.app, 'contador', 'GET', '/api/sales/documents');
    expect(list.status).toBe(403);
    expect(list.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect(list.body.error?.message).toBe('Você não tem permissão para ver vendas.');
    expect((await call(f.app, 'contador', 'GET', `/api/sales/documents/${quote.id}`)).status).toBe(403);
    expect((await call(f.app, 'contador', 'POST', '/api/sales/documents', document(f))).body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });

  it('atendente (vendas: só ver) vê todos, mas não cria nem converte', async () => {
    const f = await buildFixture();
    const quote = await create(f, 'vendedor');
    const list = await call(f.app, 'atendente', 'GET', '/api/sales/documents');
    expect(list.body.data.total).toBe(1);
    expect((await call(f.app, 'atendente', 'POST', '/api/sales/documents', document(f))).status).toBe(403);
    expect((await call(f.app, 'atendente', 'POST', `/api/sales/documents/${quote.id}/convert`, { to: 'venda', idempotencyKey: key() })).status).toBe(403);
  });

  it('perfil vazio: toda rota do fragmento f2-vendas nega com 403 ACCESS_*, mesmo com corpo vazio', async () => {
    const f = await buildFixture();
    const problems: string[] = [];
    for (const route of Object.keys(salesRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH', string];
      const url = path.replace(/:[A-Za-z]+/gu, uuid(9));
      const response = await call(f.app, 'vazio', method, url, method === 'GET' ? undefined : {});
      if (response.status !== 403 || !response.body.error?.code.startsWith('ACCESS_')) problems.push(`${route} → ${response.status} ${response.body.error?.code}`);
    }
    expect(problems).toEqual([]);
  });

  it('o fragmento f2-vendas tem decisão para exatamente as rotas registradas pelo plugin, todas por perfil (deny)', async () => {
    const registered: string[] = [];
    const app = Fastify();
    apps.push(app);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) if (method !== 'HEAD') registered.push(`${method} ${route.url}`);
    });
    await registerSalesRoutes(app, { receivables: new RecordingReceivablesPort(), commissions: new RecordingCommissionsPort(), store: inMemorySalesStore() });
    await app.ready();
    expect(registered.sort()).toEqual(Object.keys(salesRouteAccess.routes).sort());
    expect(salesRouteAccess.name).toBe('f2-vendas');
    for (const decision of Object.values(salesRouteAccess.routes)) {
      expect(decision.kind).toBe('profile');
      if (decision.kind === 'profile') expect(decision.probe).toBe('deny');
    }
  });

  it('o plugin recusa subir sem as portas de recebíveis e comissões (nunca venda sem financeiro)', async () => {
    const app = Fastify();
    apps.push(app);
    await expect(registerSalesRoutes(app, {} as Parameters<typeof registerSalesRoutes>[1])).rejects.toThrow('SALES_PORTS_REQUIRED');
  });
});

describe('F2-C4: vendedor "só os seus"', () => {
  it('não lê venda de colega (404), não a vê na lista nem no total, não converte nem cancela', async () => {
    const f = await buildFixture();
    const mine = await create(f, 'vendedor');
    expect(mine.ownerId).toBe('user-vendedor');
    const sale = await create(f, 'vendedor', { kind: 'venda' });

    const read = await call(f.app, 'vendedor2', 'GET', `/api/sales/documents/${sale.id}`);
    expect(read.status).toBe(404);
    expect(read.body.error?.code).toBe('SALES_DOCUMENT_NOT_FOUND');
    const list = await call(f.app, 'vendedor2', 'GET', '/api/sales/documents');
    expect(list.body.data).toMatchObject({ items: [], total: 0 });
    expect((await call(f.app, 'vendedor2', 'POST', `/api/sales/documents/${mine.id}/convert`, { to: 'venda', idempotencyKey: key() })).status).toBe(404);
    expect((await call(f.app, 'vendedor2', 'POST', `/api/sales/documents/${sale.id}/cancel`, { reason: 'x' })).status).toBe(404);
    expect((await call(f.app, 'vendedor2', 'PATCH', `/api/sales/documents/${mine.id}`, { notes: 'invadindo' })).status).toBe(404);
    expect(f.receivables.calls.filter((entry) => entry.method === 'cancelForSale')).toEqual([]);

    const own = await call(f.app, 'vendedor', 'GET', '/api/sales/documents?kind=venda');
    expect(own.body.data.total).toBe(1);
    expect((await call(f.app, 'dono', 'GET', '/api/sales/documents')).body.data.total).toBe(2);
  });

  it('não cria documento em nome de outro vendedor ("só os seus" vale para o dono novo)', async () => {
    const f = await buildFixture();
    const denied = await call(f.app, 'vendedor2', 'POST', '/api/sales/documents', document(f, { salespersonId: f.vendedora.id }));
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('ACCESS_OWN_ONLY');
    expect((await call(f.app, 'dono', 'GET', '/api/sales/documents')).body.data.total).toBe(0);
  });
});

describe('F2-C4: orçamento → venda em 1 clique pela API', () => {
  it('converter duas vezes devolve a mesma venda e chama createForSale uma vez; GET traz as contas a receber', async () => {
    const f = await buildFixture();
    const quote = await create(f, 'vendedor');
    const first = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${quote.id}/convert`, { to: 'venda', idempotencyKey: key() });
    const second = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${quote.id}/convert`, { to: 'venda', idempotencyKey: key() });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(second.body.data.id).toBe(first.body.data.id);
    expect(f.receivables.creates()).toBe(1);
    const read = await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${first.body.data.id}`);
    expect(read.body.data).toMatchObject({ kind: 'venda', status: 'confirmada', sourceDocumentId: quote.id });
    expect(read.body.data.receivables).toHaveLength(1);
    expect(read.body.data.receivables[0]).toMatchObject({ installment: 1, status: 'aberta', amountCents: 20000 });
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/documents/${quote.id}`)).body.data.status).toBe('convertido');
    const actions = f.auditStore.rows.map((row) => row.action);
    expect(actions).toEqual(['sales.quote.create', 'sales.quote.convert', 'sales.sale.confirm']);
  });

  it('pedido → faturar, status do orçamento, cancelar e duplicar (sem corpo)', async () => {
    const f = await buildFixture();
    const order = await create(f, 'vendedor', { kind: 'pedido' });
    const invoiced = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${order.id}/invoice`, { idempotencyKey: key() });
    expect(invoiced.body.data).toMatchObject({ kind: 'venda', status: 'confirmada' });
    const cancelled = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${invoiced.body.data.id}/cancel`, { reason: 'Cliente desistiu' });
    expect(cancelled.body.data.status).toBe('cancelada');
    const quote = await create(f, 'vendedor');
    expect((await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${quote.id}/status`, { status: 'enviado' })).body.data.status).toBe('enviado');
    const copy = await f.app.inject({ method: 'POST', url: `/api/sales/documents/${quote.id}/duplicate`, headers: { 'x-test-actor': 'vendedor' } });
    expect(copy.statusCode, copy.body).toBe(201);
    expect(copy.json().data).toMatchObject({ kind: 'orcamento', status: 'rascunho' });
  });

  it('FIX-REV-E: valor sem versão → 400; com a versão velha → 409 com quem mudou e o que vale agora no corpo da resposta', async () => {
    const f = await buildFixture();
    const quote = await create(f, 'dono');
    const url = `/api/sales/documents/${quote.id}`;
    const version = (await call(f.app, 'dono', 'GET', url)).body.data.version as string;
    const missing = await call(f.app, 'dono', 'PATCH', url, { freightCents: 100 });
    expect([missing.status, missing.body.error?.code, missing.body.error?.details]).toEqual([400, 'SALES_VERSION_REQUIRED', { fields: ['version'] }]);
    const changed = await call(f.app, 'admin', 'PATCH', url, { freightCents: 500, version });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    const stale = await call(f.app, 'dono', 'PATCH', url, { freightCents: 0, version });
    expect([stale.status, stale.body.error?.code]).toEqual([409, 'SALES_DOCUMENT_CHANGED']);
    expect(stale.body.error?.details).toMatchObject({ changedBy: 'outra_pessoa', current: { totalCents: changed.body.data.totals.totalCents } });
    expect((await call(f.app, 'dono', 'GET', url)).body.data.freightCents).toBe(500);
  });

  it('erros de domínio com status e próxima ação: corpo inválido 400, cliente que não é cliente 422, venda travada 409', async () => {
    const f = await buildFixture();
    const invalid = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', { ...document(f), campoEstranho: 1 });
    expect(invalid.status).toBe(400);
    expect(invalid.body.error?.code).toBe('VALIDATION_ERROR');
    const notCustomer = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', document(f, { partyId: uuid(77) }));
    expect(notCustomer.status).toBe(422);
    expect(notCustomer.body.error?.code).toBe('SALES_PARTY_NOT_FOUND');
    const sale = await create(f, 'vendedor', { kind: 'venda' });
    const locked = await call(f.app, 'vendedor', 'PATCH', `/api/sales/documents/${sale.id}`, { freightCents: 100 });
    expect(locked.status).toBe(409);
    expect(locked.body.error?.code).toBe('SALE_LOCKED');
    const wrongTransition = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${sale.id}/status`, { status: 'aprovado' });
    expect(wrongTransition.body.error?.code).toBe('SALES_INVALID_TRANSITION');
  });
});

describe('F2-C4: alçada de desconto pela API', () => {
  it('vendedor 403 SALES_DISCOUNT_APPROVAL_REQUIRED; administrador (sales.approve) grava approvedDiscountBy', async () => {
    const f = await buildFixture();
    const denied = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', document(f, { discount: { type: 'percentual', value: 2000 } }));
    expect(denied.status).toBe(403);
    expect(denied.body.error?.code).toBe('SALES_DISCOUNT_APPROVAL_REQUIRED');
    const approved = await create(f, 'admin', { discount: { type: 'percentual', value: 2000 } });
    expect(approved.approvedDiscountBy).toBe('user-admin');
  });

  it('a aprovação não segue para a cópia, para outro cliente nem para outro preço; quem tem a aprovação continua podendo', async () => {
    const f = await buildFixture();
    const outro = await f.parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Outro Cliente Ltda' }, 'user-dono');
    const line = (unitPriceCents: number) => ({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents }] });
    const approved = await create(f, 'admin', { salespersonId: f.vendedora.id, ...line(1000) });
    const url = `/api/sales/documents/${approved.id}`;
    const version = async () => (await call(f.app, 'vendedor', 'GET', url)).body.data.version as string;
    const refused = [
      await call(f.app, 'vendedor', 'POST', `${url}/duplicate`),
      await call(f.app, 'vendedor', 'PATCH', url, { partyId: outro.id, version: await version() }),
      await call(f.app, 'vendedor', 'PATCH', url, { ...line(900), version: await version() }),
    ];
    expect(refused.map((response) => [response.status, response.body.error?.code])).toEqual(refused.map(() => [403, 'SALES_DISCOUNT_APPROVAL_REQUIRED']));
    expect((await call(f.app, 'vendedor', 'GET', url)).body.data).toMatchObject({ partyId: f.cliente.id, approvedDiscountBy: 'user-admin' });
    expect((await call(f.app, 'admin', 'POST', `${url}/duplicate`)).status).toBe(201);
    const sale = await call(f.app, 'vendedor', 'POST', `${url}/convert`, { to: 'venda', idempotencyKey: key() });
    expect([sale.status, sale.body.data.approvedDiscountBy, sale.body.data.partyId]).toEqual([200, 'user-admin', f.cliente.id]);
  });
});

describe('F2-C4: auditoria na mesma transação', () => {
  it('falha da trilha desfaz a escrita: 503 AUDIT_WRITE_FAILED e nada gravado', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('banco da trilha fora'); } };
    const f = await buildFixture({ audit: failing });
    const response = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', document(f, { kind: 'venda' }));
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect((await f.store.repository.list(scopeA, {})).total).toBe(0);
    expect(f.commissions.confirmed).toHaveLength(1); // a porta em memória não desfaz; no Postgres a transação desfaz tudo
  });
});

/*
 * F2-FIX6 (auditoria DeepSeek da onda 3): `companyId` da query só pode ser a empresa da sessão
 * (outra → 403 sem dizer nada dos documentos dela; texto enorme → 403); `?status=` vazio lista tudo;
 * cancelar de novo devolve o documento já cancelado (200, sem 409).
 */
describe('F2-FIX6: empresa da query, filtro vazio e cancelamento repetido', () => {
  it('companyId de outra empresa → 403 sem itens; o da sessão → 200; texto enorme → 403', async () => {
    const f = await buildFixture();
    await create(f, 'vendedor');
    const other = await call(f.app, 'dono', 'GET', '/api/sales/documents?companyId=company-b');
    expect(other.status).toBe(403);
    expect(other.body.data).toBeFalsy();
    expect((await call(f.app, 'dono', 'GET', `/api/sales/documents/${uuid(1)}?companyId=company-b`)).status).toBe(403);
    const own = await call(f.app, 'dono', 'GET', `/api/sales/documents?companyId=${companyA}`);
    expect(own.status).toBe(200);
    expect(own.body.data.total).toBe(1);
    expect((await call(f.app, 'dono', 'GET', `/api/sales/documents?companyId=${'x'.repeat(300)}`)).status).toBe(403);
  });

  it('?status= vazio (ou só vírgulas) não filtra: lista tudo', async () => {
    const f = await buildFixture();
    await create(f, 'vendedor');
    await create(f, 'vendedor', { kind: 'pedido' });
    for (const query of ['status=', 'status=,', 'status=%20,%20']) {
      const response = await call(f.app, 'dono', 'GET', `/api/sales/documents?${query}`);
      expect(response.status, query).toBe(200);
      expect(response.body.data.total, query).toBe(2);
    }
  });

  it('R27: imposto por fora pela API: 409 com os valores até a pessoa conferir, 201 com o total conferido', async () => {
    const f = await buildFixture({ price: contaFixa({ taxesOnTopCents: 1_722, block: null }) });
    const corpo = document(f, { kind: 'venda' });
    const recusa = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', corpo);
    expect(recusa.status).toBe(409);
    expect(recusa.body.error).toMatchObject({ code: 'SALES_TOTAL_CHANGED', details: { agreedCents: 20_000, taxesOnTopCents: 1_722, totalCents: 21_722 } });
    const venda = await call(f.app, 'vendedor', 'POST', '/api/sales/documents', { ...corpo, expectedTotalCents: 21_722 });
    expect(venda.status, JSON.stringify(venda.body)).toBe(201);
    expect(venda.body.data.totals).toMatchObject({ itemsCents: 20_000, taxesOnTopCents: 1_722, totalCents: 21_722 });
  });

  it('R27: nota que não vai sair: converter e faturar pedem ciência pelo motivo lido, e o corpo é conferido', async () => {
    const readinessHash = 'a'.repeat(64);
    const reasons = [{ code: 'FISCAL_FEATURE_NOT_ENABLED', model: null, message: 'Motivo SINTETICO.', nextStep: 'Passo SINTETICO.' }];
    const f = await buildFixture({ price: contaFixa({ taxesOnTopCents: 0, block: { readinessHash, reasons } }) });
    for (const [kind, action, extra] of [['orcamento', 'convert', { to: 'venda' }], ['pedido', 'invoice', {}]] as const) {
      const origem = await create(f, 'vendedor', { kind });
      const url = `/api/sales/documents/${origem.id}/${action}`;
      const corpo = { ...extra, idempotencyKey: key() };
      const recusa = await call(f.app, 'vendedor', 'POST', url, corpo);
      expect(recusa.status, action).toBe(409);
      expect(recusa.body.error).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', details: { readinessHash, reasons } });
      expect((await call(f.app, 'vendedor', 'POST', url, { ...corpo, acknowledgeFiscalBlock: { readinessHash: 'qualquer' } })).status, action).toBe(400);
      expect((await call(f.app, 'vendedor', 'POST', url, { ...corpo, expectedTotalCents: 1.5 })).status, action).toBe(400);
      expect((await call(f.app, 'vendedor', 'POST', url, { ...corpo, acknowledgeFiscalBlock: { readinessHash } })).status, action).toBe(200);
    }
  });

  it('cancelar venda de novo → 200 com a venda já cancelada', async () => {
    const f = await buildFixture();
    const sale = await create(f, 'vendedor', { kind: 'venda' });
    expect((await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${sale.id}/cancel`, { reason: 'Desistiu' })).status).toBe(200);
    const again = await call(f.app, 'vendedor', 'POST', `/api/sales/documents/${sale.id}/cancel`, { reason: 'Repetição' });
    expect(again.status).toBe(200);
    expect(again.body.data).toMatchObject({ id: sale.id, status: 'cancelada' });
  });
});

describe('R27-B6 (D5): juros e multas recebidos em vendas com CBS e IBS', () => {
  const LISTA = '/api/sales/late-charges?from=2027-01-01&to=2027-01-31';

  it('o contador vê a lista; sem relatórios e contas a receber da empresa inteira, 403; sem sessão, 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', LISTA)).status).toBe(401);
    for (const actor of ['vendedor', 'atendente', 'vazio']) expect((await call(f.app, actor, 'GET', LISTA)).body.error?.code, actor).toMatch(/^ACCESS_/u);
    expect((await call(f.app, 'restrito', 'GET', LISTA)).body.error?.code).toBe('ACCESS_SCOPE_DENIED');
    for (const actor of ['dono', 'contador']) {
      expect(await call(f.app, actor, 'GET', LISTA), actor).toMatchObject({ status: 200, body: { data: { items: [], totalCents: 0, count: 0, next: null } } });
    }
  });

  it('período fora do formato, invertido ou ausente → 400', async () => {
    const f = await buildFixture();
    for (const query of ['', '?from=2027-01-01', '?from=2027-02-01&to=2027-01-01', '?from=01/01/2027&to=2027-01-31', '?from=2027-01-01&to=2027-01-31&page=x']) {
      expect(await call(f.app, 'dono', 'GET', `/api/sales/late-charges${query}`), query).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
  });
});
