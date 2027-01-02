import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { contractsRouteAccess } from '../api/src/access-control/route-inventory/f2-contratos.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { registerRecurringContractsAdjustmentsRoutes } from '../api/src/plugins/recurring-contracts-adjustments.js';
import { registerRecurringContractsRoutes } from '../api/src/plugins/recurring-contracts.js';
import { repriceContract } from '../api/src/recurring-contracts/adjustment.service.js';
import { inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { ContractIndexProjection } from '../api/src/recurring-contracts/contracts.service.js';
import '../api/src/plugins/auth.js';

/*
 * F2-D3: API de contratos recorrentes sem banco (o Postgres real, inclusive o gatilho de transição
 * de estado, está em recurring-contracts-endpoint.integration.test.ts), perfis prontos da A2:
 *   - acesso em `contracts` decidido ANTES do corpo: vendedor (sem contratos) 403; somente leitura
 *     vê e não cria; perfil vazio recebe 403 ACCESS_* em toda rota do fragmento f2-contratos;
 *     "só os seus": lista filtrada pelo dono e contrato de outro dono responde 404;
 *   - nasce rascunho, número da sequência "contrato", idempotente por chave;
 *   - ativar sem itens 422, sem dia de vencimento 422; ativar de novo 409; encerrado é final (409);
 *   - `end` antes do início 422; prévia `n_vezes: 3` mostra 3; reajuste IPCA no 13º mês `projected`
 *     com o acumulado dos últimos 12 meses conhecidos ou "sem índice ainda";
 *   - mudar valor de contrato ativo não altera a competência já gerada (a cobrança fica como estava)
 *     e grava evento com a competência a partir da qual vale; campos de calendário travados (409);
 *   - auditoria contract.* na mesma transação: falha da trilha desfaz a escrita (503).
 */
const tenant = 'tenant-d3';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());
const TODAY = '2027-01-05';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' | 'proprios' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  admin: { id: 'user-admin', companyRole: 'operator', tenantRole: 'operator', preset: 'administrador' },
  vendedor: { id: 'user-vendedor', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  leitor: { id: 'user-leitor', companyRole: 'operator', tenantRole: 'operator', preset: 'somente_leitura' },
  proprios: { id: 'user-proprios', companyRole: 'operator', tenantRole: 'operator', preset: 'proprios' },
  proprios2: { id: 'user-proprios-2', companyRole: 'operator', tenantRole: 'operator', preset: 'proprios' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

/** Projeção de índice de teste: IPCA com acumulado conhecido; INPC sem índice ainda. */
const projection: ContractIndexProjection = {
  latestAccumulated12m: async (_scope, index) => (index === 'ipca'
    ? { percent: '4.832100', months: ['2025-12', '2026-11'] }
    : null),
};

async function buildFixture(options: { audit?: AuditSink; maxDiscountBp?: number } = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  const own = access.addProfile(scopeA, { name: 'Contratos: só os seus', grants: [{ resource: 'contracts', actions: ['view', 'create', 'edit'], ownOnly: true }] });
  for (const actor of Object.values(actors)) {
    const profile = actor.preset === 'vazio' ? empty : actor.preset === 'proprios' ? own : presets[actor.preset];
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: profile });
  }
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const store = inMemoryContractsStore(undefined, options.maxDiscountBp);
  const auditStore = new InMemoryAuditTrailStore();

  const cliente = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Cliente Mensal Ltda' }, 'user-dono');
  const fornecedor = await parties.create(undefined, scopeA, { kind: 'pj', roles: ['supplier'], name: 'Só Fornecedor Ltda' }, 'user-dono');
  const item = await catalog.transaction((tx) => catalog.create(tx, scopeA, {
    type: 'servico', format: 'simples', name: 'Mensalidade do sistema', sku: 'MENS-1', unit: 'UN', salePriceCents: 41_342,
  }, 'user-dono'));
  const vendedora = await pricing.transaction((tx) => pricing.createSalesperson(tx, scopeA, { name: 'Vera', userId: 'user-proprios', active: true }, 'user-dono'));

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
  await registerRecurringContractsRoutes(app, {
    store,
    lookups: { parties, catalog, pricing },
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
    indexProjection: projection,
    today: () => TODAY,
    now: () => new Date('2027-01-05T13:00:00.000Z'),
  });
  await registerRecurringContractsAdjustmentsRoutes(app, { store, audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }) });
  await app.ready();
  return { app, store, auditStore, cliente, fornecedor, item, vendedora, pricing, parties };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

let keySequence = 0;
const key = () => `chave-d3-${String(++keySequence).padStart(6, '0')}`;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

type Fixture = Awaited<ReturnType<typeof buildFixture>>;

function contract(f: Fixture, overrides: Record<string, unknown> = {}) {
  return {
    idempotencyKey: key(),
    partyId: f.cliente.id,
    items: [{ itemId: f.item.id, quantity: '1' }],
    billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto' },
    ...overrides,
  };
}

async function create(f: Fixture, actor: string, overrides: Record<string, unknown> = {}) {
  const response = await call(f.app, actor, 'POST', '/api/sales/contracts', contract(f, overrides));
  expect(response.status, JSON.stringify(response.body)).toBe(201);
  return response.body.data as { id: string; number: number; ownerId: string; status: string; amountCents: number };
}

async function activate(f: Fixture, id: string, actor = 'dono') {
  const response = await call(f.app, actor, 'POST', `/api/sales/contracts/${id}/activate`, {});
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body.data as { status: string; nextBillingDate?: string };
}

describe('F2-D3: acesso em contracts decidido pelo perfil antes do corpo', () => {
  it('sem sessão: 401', async () => {
    const f = await buildFixture();
    expect((await call(f.app, null, 'GET', '/api/sales/contracts')).status).toBe(401);
    expect((await call(f.app, null, 'POST', '/api/sales/contracts', contract(f))).status).toBe(401);
  });

  it('vendedor (sem contratos) recebe 403 ACCESS_ACTION_DENIED em listar, ler, criar e na prévia', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    const list = await call(f.app, 'vendedor', 'GET', '/api/sales/contracts');
    expect(list.status).toBe(403);
    expect(list.body.error?.code).toBe('ACCESS_ACTION_DENIED');
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/contracts/${created.id}`)).status).toBe(403);
    expect((await call(f.app, 'vendedor', 'GET', `/api/sales/contracts/${created.id}/preview`)).status).toBe(403);
    expect((await call(f.app, 'vendedor', 'POST', '/api/sales/contracts', contract(f))).body.error?.code).toBe('ACCESS_ACTION_DENIED');
  });

  it('somente leitura vê contratos, mas não cria, não edita nem ativa', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    const list = await call(f.app, 'leitor', 'GET', '/api/sales/contracts');
    expect(list.status).toBe(200);
    expect(list.body.data.items).toHaveLength(1);
    expect((await call(f.app, 'leitor', 'POST', '/api/sales/contracts', contract(f))).status).toBe(403);
    expect((await call(f.app, 'leitor', 'PATCH', `/api/sales/contracts/${created.id}`, { notes: 'x' })).status).toBe(403);
    expect((await call(f.app, 'leitor', 'POST', `/api/sales/contracts/${created.id}/activate`, {})).status).toBe(403);
  });

  it('a lista sai em páginas, do maior número para o menor, e diz se há mais', async () => {
    const f = await buildFixture();
    const ids = [(await create(f, 'dono')).id, (await create(f, 'dono')).id, (await create(f, 'dono')).id].reverse();
    const pagina = async (page: number) => (await f.app.inject({ method: 'GET', url: `/api/sales/contracts?page=${page}&pageSize=2`, headers: { 'x-test-actor': 'dono' } })).json() as { data: { items: Array<{ id: string }> }; meta: unknown };
    const [primeira, segunda] = [await pagina(1), await pagina(2)];
    expect([...primeira.data.items, ...segunda.data.items].map(({ id }) => id)).toEqual(ids);
    expect([primeira.meta, segunda.meta]).toEqual([{ page: 1, pageSize: 2, hasMore: true }, { page: 2, pageSize: 2, hasMore: false }]);
    expect((await call(f.app, 'dono', 'GET', '/api/sales/contracts?pageSize=201')).status).toBe(400);
  });

  it('perfil vazio: toda rota do fragmento f2-contratos nega com 403 ACCESS_*, mesmo com corpo vazio', async () => {
    const f = await buildFixture();
    const problems: string[] = [];
    for (const route of Object.keys(contractsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST' | 'PATCH', string];
      const url = path.replace(/:[A-Za-z]+/gu, uuid(9));
      const response = await call(f.app, 'vazio', method, url, method === 'GET' ? undefined : {});
      if (response.status !== 403 || !response.body.error?.code.startsWith('ACCESS_')) problems.push(`${route} → ${response.status} ${response.body.error?.code}`);
    }
    expect(problems).toEqual([]);
    expect(Object.keys(contractsRouteAccess.routes).sort()).toEqual([
      'GET /api/sales/contracts',
      'GET /api/sales/contracts/:id',
      'GET /api/sales/contracts/:id/preview',
      'PATCH /api/sales/contracts/:id',
      'POST /api/sales/contracts',
      'POST /api/sales/contracts/:id/activate',
      'POST /api/sales/contracts/:id/end',
      'POST /api/sales/contracts/:id/resume',
      'POST /api/sales/contracts/:id/suspend',
    ]);
  });

  it('"só os seus": lista só os contratos do dono; o de colega responde 404 (ler, editar, ativar)', async () => {
    const f = await buildFixture();
    const mine = await create(f, 'proprios');
    const other = await create(f, 'proprios2');
    expect(mine.ownerId).toBe('user-proprios');
    const list = await call(f.app, 'proprios', 'GET', '/api/sales/contracts');
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toEqual([mine.id]);
    expect((await call(f.app, 'proprios', 'GET', `/api/sales/contracts/${other.id}`)).status).toBe(404);
    expect((await call(f.app, 'proprios', 'PATCH', `/api/sales/contracts/${other.id}`, { notes: 'x' })).status).toBe(404);
    expect((await call(f.app, 'proprios', 'POST', `/api/sales/contracts/${other.id}/activate`, {})).status).toBe(404);
    expect((await call(f.app, 'proprios', 'GET', `/api/sales/contracts/${other.id}/preview`)).status).toBe(404);
  });

  it('dono do contrato é o usuário do vendedor escolhido (senão quem criou)', async () => {
    const f = await buildFixture();
    const created = await create(f, 'admin', { salespersonId: f.vendedora.id });
    expect(created.ownerId).toBe('user-proprios');
    expect((await call(f.app, 'proprios', 'GET', `/api/sales/contracts/${created.id}`)).status).toBe(200);
  });
});

describe('F2-D3: criar, ativar, suspender, retomar e encerrar', () => {
  it('nasce rascunho com o número da sequência "contrato"; a mesma chave devolve o mesmo contrato', async () => {
    const f = await buildFixture();
    const body = contract(f);
    const first = await call(f.app, 'dono', 'POST', '/api/sales/contracts', body);
    expect(first.status).toBe(201);
    expect(first.body.data).toEqual(expect.objectContaining({ status: 'rascunho', number: 1, amountCents: 41_342, ownerId: 'user-dono' }));
    expect(first.body.data.items[0]).toEqual(expect.objectContaining({ description: 'Mensalidade do sistema', unitPriceCents: 41_342 }));
    const again = await call(f.app, 'dono', 'POST', '/api/sales/contracts', body);
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect((await create(f, 'dono')).number).toBe(2);
    expect(await f.store.repository.list(scopeA)).toHaveLength(2);
    const actions = f.auditStore.rows.map((row) => row.action);
    expect(actions.filter((action) => action === 'contract.create')).toHaveLength(2);
  });

  it('pessoa que não é cliente → 422; item inexistente → 422; corpo sem chave → 400', async () => {
    const f = await buildFixture();
    expect((await call(f.app, 'dono', 'POST', '/api/sales/contracts', contract(f, { partyId: f.fornecedor.id }))).body.error?.code).toBe('CONTRACT_PARTY_NOT_CUSTOMER');
    expect((await call(f.app, 'dono', 'POST', '/api/sales/contracts', contract(f, { items: [{ itemId: uuid(77), quantity: '1' }] }))).body.error?.code).toBe('CONTRACT_ITEM_NOT_FOUND');
    const { idempotencyKey: _key, ...noKey } = contract(f);
    expect((await call(f.app, 'dono', 'POST', '/api/sales/contracts', noKey)).status).toBe(400);
  });

  it('ativar sem itens → 422 CONTRACT_ITEMS_REQUIRED; sem dia de vencimento → 422 CONTRACT_DAY_REQUIRED', async () => {
    const f = await buildFixture();
    const noItems = await create(f, 'dono', { items: [] });
    const response = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${noItems.id}/activate`, {});
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('CONTRACT_ITEMS_REQUIRED');
    const noDay = await create(f, 'dono', { billing: { frequency: 'mensal', startDate: '2027-01-10', end: { mode: 'sem_fim' } } });
    const withoutDay = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${noDay.id}/activate`, {});
    expect(withoutDay.status).toBe(422);
    expect(withoutDay.body.error?.code).toBe('CONTRACT_DAY_REQUIRED');
    expect((await f.store.repository.get(scopeA, noDay.id))?.status).toBe('rascunho');
  });

  it('ativa com a primeira data de cobrança; ativar de novo → 409 CONTRACT_TRANSITION_INVALID', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    const active = await activate(f, created.id);
    expect(active).toEqual(expect.objectContaining({ status: 'ativo', nextBillingDate: '2027-01-10', activatedAt: '2027-01-05T13:00:00.000Z' }));
    const twice = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/activate`, {});
    expect(twice.status).toBe(409);
    expect(twice.body.error?.code).toBe('CONTRACT_TRANSITION_INVALID');
  });

  it('suspende e retoma (sem cobrar o período suspenso); encerrado é final', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono', { billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-01-01', end: { mode: 'sem_fim' } } });
    await activate(f, created.id);
    const suspended = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/suspend`, {});
    expect(suspended.body.data).toEqual(expect.objectContaining({ status: 'suspenso', suspendedAt: '2027-01-05T13:00:00.000Z' }));
    expect((await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/suspend`, {})).status).toBe(409);
    const resumed = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/resume`, {});
    expect(resumed.status).toBe(200);
    expect(resumed.body.data.status).toBe('ativo');
    expect(resumed.body.data.suspendedAt).toBeUndefined();
    expect(resumed.body.data.nextBillingDate).toBe('2027-01-10');
    const ended = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '2027-01-05' });
    expect(ended.body.data).toEqual(expect.objectContaining({ status: 'encerrado', endedOn: '2027-01-05' }));
    expect(ended.body.data.nextBillingDate).toBeUndefined();
    for (const action of ['activate', 'resume', 'suspend']) {
      const response = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/${action}`, {});
      expect(response.status, action).toBe(409);
      expect(response.body.error?.code).toBe('CONTRACT_TRANSITION_INVALID');
    }
    expect((await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, { notes: 'depois do fim' })).body.error?.code).toBe('CONTRACT_ENDED');
    const actions = f.auditStore.rows.map((row) => row.action);
    expect(actions).toEqual(expect.arrayContaining(['contract.create', 'contract.activate', 'contract.suspend', 'contract.resume', 'contract.end']));
  });

  it('encerrar com data antes do início → 422 CONTRACT_END_BEFORE_START; rascunho não se encerra (409)', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    expect((await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '2027-01-05' })).status).toBe(409);
    await activate(f, created.id);
    const before = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '2027-01-09' });
    expect(before.status).toBe(422);
    expect(before.body.error?.code).toBe('CONTRACT_END_BEFORE_START');
    expect((await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '31/12/2027' })).status).toBe(400);
  });

  it('encerrar numa data futura vira fim "até a data" e o contrato segue ativo até lá', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    await activate(f, created.id);
    const scheduled = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '2027-03-15' });
    expect(scheduled.status).toBe(200);
    expect(scheduled.body.data).toEqual(expect.objectContaining({ status: 'ativo' }));
    expect(scheduled.body.data.billing.end).toEqual({ mode: 'ate_data', date: '2027-03-15' });
    const preview = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}/preview?count=12`);
    expect(preview.body.data.items.map((entry: { dueDate: string }) => entry.dueDate)).toEqual(['2027-01-10', '2027-02-10', '2027-03-10']);
  });

  it('encerrar antes de uma cobrança já gerada → 422 CONTRACT_END_BEFORE_BILLED', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    await activate(f, created.id);
    await f.store.repository.transaction((tx) => f.store.repository.insertBillingOnce(tx, scopeA, {
      contractId: created.id, competence: '2027-02', dueDate: '2027-02-10', amountCents: 41_342,
    }, 'user-dono'));
    const response = await call(f.app, 'dono', 'POST', `/api/sales/contracts/${created.id}/end`, { date: '2027-01-31' });
    expect(response.status).toBe(422);
    expect(response.body.error?.code).toBe('CONTRACT_END_BEFORE_BILLED');
  });
});

describe('F2-D3: prévia das próximas cobranças', () => {
  it('contrato n_vezes: 3 mostra só 3 cobranças, com data, competência e valor', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono', {
      billing: { frequency: 'mensal', dayOfMonth: 31, startDate: '2027-01-31', end: { mode: 'n_vezes', count: 3 } },
      discount: { type: 'valor', value: 1_342 },
    });
    const preview = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}/preview?count=12`);
    expect(preview.status).toBe(200);
    expect(preview.body.data.items).toEqual([
      { dueDate: '2027-01-31', competence: '2027-01', amountCents: 40_000, projected: false },
      { dueDate: '2027-02-28', competence: '2027-02', amountCents: 40_000, projected: false },
      { dueDate: '2027-03-31', competence: '2027-03', amountCents: 40_000, projected: false },
    ]);
  });

  it('reajuste IPCA no mês 1 aparece no 13º mês, marcado projected, com o acumulado dos últimos 12 meses conhecidos', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono', {
      items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 100_000 }],
      adjustment: { mode: 'indice', index: 'ipca', month: 1 },
    });
    const preview = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}/preview?count=13`);
    const entries = preview.body.data.items as Array<{ competence: string; amountCents: number; projected: boolean; adjustment?: Record<string, unknown> }>;
    expect(entries).toHaveLength(13);
    expect(entries.slice(0, 12).every((entry) => entry.amountCents === 100_000 && entry.projected === false)).toBe(true);
    expect(entries[12]).toEqual({
      dueDate: '2028-01-10',
      competence: '2028-01',
      amountCents: 104_832,
      projected: true,
      adjustment: { mode: 'indice', index: 'ipca', percent: '4.832100', basedOn: { from: '2025-12', to: '2026-11' } },
    });
  });

  it('índice sem os 12 meses conhecidos → "sem índice ainda" e valor atual; percentual fixo projeta com o percentual', async () => {
    const f = await buildFixture();
    const inpc = await create(f, 'dono', { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 100_000 }], adjustment: { mode: 'indice', index: 'inpc', month: 1 } });
    const preview = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${inpc.id}/preview?count=13`);
    expect(preview.body.data.items[12]).toEqual(expect.objectContaining({
      competence: '2028-01', amountCents: 100_000, projected: true,
      adjustment: expect.objectContaining({ mode: 'indice', index: 'inpc', percent: null, note: 'sem índice ainda' }),
    }));
    const fixed = await create(f, 'dono', { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 100_000 }], adjustment: { mode: 'percentual_fixo', percentBp: 525, month: 1 } });
    const fixedPreview = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${fixed.id}/preview?count=25`);
    expect(fixedPreview.body.data.items[12]).toEqual(expect.objectContaining({ competence: '2028-01', amountCents: 105_250, projected: true }));
    expect(fixedPreview.body.data.items[24]).toEqual(expect.objectContaining({ competence: '2029-01', amountCents: 110_776, projected: true }));
  });

  it('contagem fora de 1 a 60 → 400; rascunho sem dia de vencimento → 422', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    expect((await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}/preview?count=0`)).status).toBe(400);
    expect((await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}/preview?count=61`)).status).toBe(400);
    const noDay = await create(f, 'dono', { billing: { frequency: 'mensal', startDate: '2027-01-10', end: { mode: 'sem_fim' } } });
    expect((await call(f.app, 'dono', 'GET', `/api/sales/contracts/${noDay.id}/preview`)).body.error?.code).toBe('CONTRACT_DAY_REQUIRED');
  });

  it('GET /:id traz as cobranças geradas e a próxima (data, competência e valor)', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    await activate(f, created.id);
    const detail = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.billings).toEqual([]);
    expect(detail.body.data.next).toEqual({ dueDate: '2027-01-10', competence: '2027-01', amountCents: 41_342, projected: false });
  });
});

describe('F2-D3: alterar contrato', () => {
  it('rascunho: muda tudo, inclusive calendário e pessoa; PATCH vazio → 400', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    const changed = await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, {
      billing: { frequency: 'trimestral', dayOfMonth: 5, startDate: '2027-02-01', end: { mode: 'n_vezes', count: 4 } },
      notes: 'Contrato trimestral',
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.billing).toEqual(expect.objectContaining({ frequency: 'trimestral', dayOfMonth: 5, startDate: '2027-02-01', end: { mode: 'n_vezes', count: 4 }, paymentMethod: 'boleto' }));
    expect((await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, {})).status).toBe(400);
  });

  it('ativo: mudar o valor não altera a competência já gerada; o evento diz de qual competência vale', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    await activate(f, created.id);
    const billing = await f.store.repository.transaction((tx) => f.store.repository.insertBillingOnce(tx, scopeA, {
      contractId: created.id, competence: '2027-01', dueDate: '2027-01-10', amountCents: 41_342,
    }, 'user-dono'));
    await f.store.repository.transaction((tx) => f.store.repository.update(tx, scopeA, created.id, { billingsGenerated: 1, nextBillingDate: '2027-02-10' }, 'user-dono'));

    const changed = await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, {
      items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 50_000 }],
      version: (await f.store.repository.get(scopeA, created.id))!.version,
    });
    expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    expect(changed.body.data.amountCents).toBe(50_000);

    const billings = await f.store.repository.listBillings(scopeA, created.id);
    expect(billings).toEqual([expect.objectContaining({ id: billing!.id, competence: '2027-01', amountCents: 41_342 })]);
    const detail = await call(f.app, 'dono', 'GET', `/api/sales/contracts/${created.id}`);
    expect(detail.body.data.billings.map((entry: { amountCents: number }) => entry.amountCents)).toEqual([41_342]);
    expect(detail.body.data.next).toEqual({ dueDate: '2027-02-10', competence: '2027-02', amountCents: 50_000, projected: false });

    const update = f.auditStore.rows.find((row) => row.action === 'contract.update');
    expect(update?.changes?.amountCents).toEqual([41_342, 50_000]);
    expect(update?.changes?.effectiveFromCompetence).toEqual([null, '2027-02']);
  });

  it('ativo: pessoa e calendário travados → 409 CONTRACT_FIELD_LOCKED (com os campos)', async () => {
    const f = await buildFixture();
    const created = await create(f, 'dono');
    await activate(f, created.id);
    const response = await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, {
      billing: { dayOfMonth: 20 },
    });
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('CONTRACT_FIELD_LOCKED');
    expect(response.body.error?.details?.fields).toEqual(['billing.dayOfMonth']);
    const allowed = await call(f.app, 'dono', 'PATCH', `/api/sales/contracts/${created.id}`, { billing: { paymentMethod: 'pix', generateDaysBefore: 5 }, notes: 'ok' });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    expect(allowed.body.data.billing).toEqual(expect.objectContaining({ paymentMethod: 'pix', generateDaysBefore: 5, dayOfMonth: 10 }));
  });

  it('lista filtra por status, pessoa e texto', async () => {
    const f = await buildFixture();
    const a = await create(f, 'dono', { notes: 'Plano academia' });
    await create(f, 'dono');
    await activate(f, a.id);
    expect((await call(f.app, 'dono', 'GET', '/api/sales/contracts?status=ativo')).body.data.items.map((item: { id: string }) => item.id)).toEqual([a.id]);
    expect((await call(f.app, 'dono', 'GET', '/api/sales/contracts?q=academia')).body.data.items.map((item: { id: string }) => item.id)).toEqual([a.id]);
    expect((await call(f.app, 'dono', 'GET', `/api/sales/contracts?partyId=${f.cliente.id}`)).body.data.items).toHaveLength(2);
    expect((await call(f.app, 'dono', 'GET', '/api/sales/contracts?status=quebrado')).status).toBe(400);
  });
});

describe('F2-D3: auditoria na mesma transação', () => {
  it('falha da trilha desfaz a escrita: 503 AUDIT_WRITE_FAILED e nada gravado', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('banco da trilha fora'); } };
    const f = await buildFixture({ audit: failing });
    const response = await call(f.app, 'dono', 'POST', '/api/sales/contracts', contract(f));
    expect(response.status).toBe(503);
    expect(response.body.error?.code).toBe('AUDIT_WRITE_FAILED');
    expect(await f.store.repository.list(scopeA)).toHaveLength(0);
  });
});

describe('desconto do contrato: o servidor mede contra o preço da empresa e o limite das vendas', () => {
  const LIMIT = { maxDiscountBp: 1_000 };
  const versionOf = async (f: Fixture, id: string) => (await f.store.repository.get(scopeA, id))!.version;

  it('preço digitado, desconto da linha e desconto do contrato acima do limite: só quem aprova grava, e fica na trilha', async () => {
    const f = await buildFixture(LIMIT);
    const line = { itemId: f.item.id, quantity: '1' };
    const attempts = [
      { items: [{ ...line, unitPriceCents: 1 }] },
      { items: [{ ...line, discountCents: 41_341 }] },
      { items: [line], discount: { type: 'valor', value: 41_341 } },
      { items: [line], discount: { type: 'percentual', value: 1_001 } },
      // Cada desconto sozinho cabe no limite; a soma passa.
      { items: [{ ...line, unitPriceCents: 38_000 }], discount: { type: 'percentual', value: 900 } },
      // O item caro no meio não esconde a linha quase de graça.
      { items: [{ ...line, unitPriceCents: 1 }, { ...line, unitPriceCents: 9_000_000 }] },
    ];
    for (const body of attempts) {
      const refused = await call(f.app, 'proprios', 'POST', '/api/sales/contracts', contract(f, body));
      expect(refused, JSON.stringify(body)).toMatchObject({ status: 403, body: { error: { code: 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED', details: { maxDiscountBp: 1_000 } } } });
    }
    expect(await f.store.repository.list(scopeA)).toEqual([]);

    await create(f, 'proprios', { items: [{ ...line, unitPriceCents: 38_000 }] });
    await create(f, 'dono', attempts[0]);
    expect(f.auditStore.rows.filter((row) => row.action === 'contract.create').map((row) => row.changes?.approvedDiscountBy)).toEqual([undefined, [null, 'user-dono']]);
  });

  it('a edição passa pela mesma medida; o preço que já valia no contrato não conta como desconto novo', async () => {
    const f = await buildFixture(LIMIT);
    const line = { itemId: f.item.id, quantity: '1' };
    const mine = await create(f, 'proprios');
    for (const body of [{ items: [{ ...line, unitPriceCents: 1 }] }, { discount: { type: 'percentual', value: 9_999 } }]) {
      const refused = await call(f.app, 'proprios', 'PATCH', `/api/sales/contracts/${mine.id}`, { ...body, version: await versionOf(f, mine.id) });
      expect(refused).toMatchObject({ status: 403, body: { error: { code: 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED' } } });
    }
    expect((await f.store.repository.get(scopeA, mine.id))!.items[0]!.unitPriceCents).toBe(41_342);

    await f.store.transaction(scopeA, (tx) => f.store.repository.update(tx, scopeA, mine.id, { items: [{ ...line, description: 'Preço antigo', unitPriceCents: 20_000 }] }, 'user-dono'));
    const more = await call(f.app, 'proprios', 'PATCH', `/api/sales/contracts/${mine.id}`, { items: [{ ...line, quantity: '2', unitPriceCents: 20_000 }], version: await versionOf(f, mine.id) });
    expect(more).toMatchObject({ status: 200, body: { data: { amountCents: 40_000 } } });
  });

  it('o preço da tabela do cliente é a referência dele', async () => {
    const f = await buildFixture(LIMIT);
    const half = { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 20_671 }] };
    expect((await call(f.app, 'proprios', 'POST', '/api/sales/contracts', contract(f, half))).status).toBe(403);
    const list = await f.pricing.transaction((tx) => f.pricing.createPriceList(tx, scopeA, { name: 'Parceiros', kind: 'percentual', adjustmentBp: -5_000, appliesTo: 'todos', active: true }, 'user-dono'));
    await f.parties.update(undefined, scopeA, f.cliente.id, { defaultPriceListId: list.id }, 'user-dono');
    const created = await create(f, 'proprios', half);
    expect(created.amountCents).toBe(20_671);
  });

  it('percentual negativo no reajuste é desconto e respeita o limite', async () => {
    const f = await buildFixture(LIMIT);
    const mine = await create(f, 'proprios');
    await activate(f, mine.id, 'proprios');
    const record = (await f.store.transaction(scopeA, (tx) => f.store.repository.insertAdjustmentOnce(tx, scopeA, {
      contractId: mine.id, competence: '2028-01', mode: 'percentual_fixo', accumulatedPercent: '5.00', beforeCents: 41_342, afterCents: 43_409, status: 'proposto',
    } as never, 'user-dono')))!;
    const edit = async (actor: string, percentBp: number) => {
      const [current] = await f.store.repository.listAdjustments(scopeA, mine.id);
      return call(f.app, actor, 'POST', `/api/sales/contracts/${mine.id}/adjustments/${record.id}/edit`, { percentBp, version: await versionOf(f, mine.id), adjustmentVersion: current!.version });
    };
    expect(await edit('proprios', -9_999)).toMatchObject({ status: 403, body: { error: { code: 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED' } } });
    expect(await edit('proprios2', -9_999)).toMatchObject({ status: 404 });
    expect((await edit('proprios', -1_000)).status).toBe(200);
    expect((await edit('dono', -5_000)).status).toBe(200);
  });

  describe('o limite soma desde o preço de origem, em quantas edições forem', () => {
    const edit = async (f: Fixture, id: string, body: object, actor = 'proprios') => call(f.app, actor, 'PATCH', `/api/sales/contracts/${id}`, { ...body, version: await versionOf(f, id) });
    const refused = { status: 403, body: { error: { code: 'CONTRACT_DISCOUNT_APPROVAL_REQUIRED' } } };
    const amountOf = async (f: Fixture, id: string) => (await f.store.repository.get(scopeA, id))!.items[0]!;

    it('vinte edições de até 10% não levam o preço abaixo de 10% da tabela, e ninguém precisou aprovar o que coube', async () => {
      const f = await buildFixture(LIMIT);
      const line = (unitPriceCents: number) => ({ items: [{ itemId: f.item.id, quantity: '1', unitPriceCents }] });
      const mine = await create(f, 'proprios', line(39_000));
      let price = 39_000;
      for (let step = 0; step < 20; step += 1) {
        const next = Math.ceil(price * 0.9) + 1;
        if ((await edit(f, mine.id, line(next))).status === 200) price = next;
      }
      expect(price).toBe(39_000);
      expect((await edit(f, mine.id, line(37_208))).status).toBe(200);
      expect(await edit(f, mine.id, line(37_207))).toMatchObject(refused);
      expect((await amountOf(f, mine.id)).unitPriceCents).toBe(37_208);
      expect(f.auditStore.rows.filter((row) => row.changes?.approvedDiscountBy)).toEqual([]);
    });

    it('preço, desconto da linha, desconto do total e reajuste negativo somam, em qualquer ordem', async () => {
      const f = await buildFixture(LIMIT);
      const line = { itemId: f.item.id, quantity: '1' };
      const moves = {
        preco: { items: [{ ...line, unitPriceCents: 38_000 }] },
        linha: { items: [{ ...line, discountCents: 3_342 }] },
        total: { discount: { type: 'percentual', value: 900 } },
      };
      for (const [first, second] of [['preco', 'total'], ['linha', 'total'], ['total', 'preco'], ['total', 'linha']] as const) {
        const mine = await create(f, 'proprios');
        expect((await edit(f, mine.id, moves[first])).status, first).toBe(200);
        expect(await edit(f, mine.id, moves[second]), `${first} e ${second}`).toMatchObject(refused);
      }
      const mine = await create(f, 'proprios', moves.preco);
      await activate(f, mine.id, 'proprios');
      const record = (await f.store.transaction(scopeA, (tx) => f.store.repository.insertAdjustmentOnce(tx, scopeA, {
        contractId: mine.id, competence: '2028-01', mode: 'percentual_fixo', accumulatedPercent: '5.00', beforeCents: 38_000, afterCents: 39_900, status: 'proposto',
      } as never, 'user-dono')))!;
      const adjust = async (percentBp: number) => {
        const [current] = await f.store.repository.listAdjustments(scopeA, mine.id);
        return call(f.app, 'proprios', 'POST', `/api/sales/contracts/${mine.id}/adjustments/${record.id}/edit`, { percentBp, version: await versionOf(f, mine.id), adjustmentVersion: current!.version });
      };
      expect(await adjust(-900)).toMatchObject(refused);
      expect((await adjust(-100)).status).toBe(200);
    });

    it('a tabela que caiu, a linha repetida e a tirada e posta de volta não trocam a origem por uma menor', async () => {
      const f = await buildFixture(LIMIT);
      const line = (unitPriceCents: number) => ({ itemId: f.item.id, quantity: '1', unitPriceCents });
      const mine = await create(f, 'proprios', { items: [line(37_300)] });
      for (const items of [[line(37_300), line(33_600)], [line(33_600), line(37_300)], [{ ...line(33_600), quantity: '5' }]]) {
        expect(await edit(f, mine.id, { items }), JSON.stringify(items)).toMatchObject(refused);
      }
      expect((await edit(f, mine.id, { items: [] })).status).toBe(200);
      expect(await edit(f, mine.id, { items: [line(33_600)] })).toMatchObject(refused);
    });

    it('o preço aprovado vira a origem: o vendedor muda a quantidade, e o desconto seguinte conta a partir dele', async () => {
      const f = await buildFixture(LIMIT);
      const line = (unitPriceCents: number, quantity = '1') => ({ items: [{ itemId: f.item.id, quantity, unitPriceCents }] });
      const mine = await create(f, 'proprios');
      expect((await edit(f, mine.id, { ...line(25_000), discount: { type: 'percentual', value: 2_000 } }, 'dono')).status).toBe(200);
      expect(f.auditStore.rows.at(-1)!.changes?.approvedDiscountBy).toEqual([null, 'user-dono']);
      expect(await amountOf(f, mine.id)).toMatchObject({ unitPriceCents: 25_000, originUnitCents: 20_000 });
      expect((await edit(f, mine.id, line(25_000, '2.5'))).status).toBe(200);
      expect((await edit(f, mine.id, line(23_000))).status).toBe(200);
      expect(await edit(f, mine.id, line(22_000))).toMatchObject(refused);
      // Só o desconto do total, aprovado por quem pode, também vira a origem.
      const other = await create(f, 'proprios');
      expect((await edit(f, other.id, { discount: { type: 'percentual', value: 5_000 } }, 'dono')).status).toBe(200);
      expect((await amountOf(f, other.id)).originUnitCents).toBe(20_671);
    });

    it('trocar o cliente mede as linhas pela tabela do novo', async () => {
      const f = await buildFixture(LIMIT);
      const list = await f.pricing.transaction((tx) => f.pricing.createPriceList(tx, scopeA, { name: 'Parceiros', kind: 'percentual', adjustmentBp: -5_000, appliesTo: 'todos', active: true }, 'user-dono'));
      await f.parties.update(undefined, scopeA, f.cliente.id, { defaultPriceListId: list.id }, 'user-dono');
      const other = await f.parties.create(undefined, scopeA, { kind: 'pj', roles: ['customer'], name: 'Outro cliente' }, 'user-dono');
      const mine = await create(f, 'proprios', { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 20_671 }] });
      expect(await edit(f, mine.id, { partyId: other.id })).toMatchObject(refused);
      expect((await edit(f, mine.id, { partyId: other.id }, 'dono')).status).toBe(200);
    });

    it('a alta do reajuste sobe a origem junto; o campo não é aceito de quem envia', async () => {
      const f = await buildFixture(LIMIT);
      const mine = await create(f, 'proprios');
      const before = (await f.store.repository.get(scopeA, mine.id))!;
      expect(repriceContract(before, '10.00').items[0]).toMatchObject({ unitPriceCents: 45_476, originUnitCents: 45_476 });
      expect(repriceContract(before, '-10.00').items[0]).toMatchObject({ unitPriceCents: 37_208, originUnitCents: 41_342 });
      expect((await edit(f, mine.id, { items: [{ itemId: f.item.id, quantity: '1', unitPriceCents: 40_000, originUnitCents: 1 }] })).status).toBe(400);
      expect((await amountOf(f, mine.id)).originUnitCents).toBe(41_342);
    });
  });
});
