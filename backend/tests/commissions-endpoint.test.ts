import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { commissionsRouteAccess } from '../api/src/access-control/route-inventory/f2-comissoes.js';
import { AuditTrailService, InMemoryAuditTrailStore } from '../api/src/audit-trail/index.js';
import { CommissionsService, inMemoryCommissionStore } from '../api/src/commissions/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerCommissionsRoutes } from '../api/src/plugins/commissions.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { InMemoryCommissionStore } from '../api/src/commissions/index.js';
import type { SaleReceivableStatus } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C6: comissão automática — porta de vendas (CommissionsPort) e API, sem banco (o Postgres real
 * está em commissions.integration.test.ts). Perfis prontos da A2 numa empresa A:
 *   - vendedor (commissions: ver, só as suas) vê só as dele, inclusive no resumo e nos totais;
 *     filtrar pelo colega devolve vazio;
 *   - financeiro (ver + aprovar) vê todas e paga; vendedor e contador não pagam (403);
 *   - pagamento soma só o liberado e ainda não pago, cria UM título a pagar (direction pagar,
 *     origin comissao) e marca as entradas; mesma chave não cria segundo título; nada liberado 422;
 *   - base recebimento libera proporcional ao recebido; venda cancelada estorna (o pago vira estorno
 *     negativo que abate no próximo pagamento);
 *   - cancelar pagamento só com o título aberto; perfil vazio 403 em toda rota do fragmento;
 *   - auditoria na mesma transação: falha da trilha desfaz o pagamento (503, nada gravado).
 */
const tenant = 'tenant-c6';
const companyA = 'company-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const config = ConfigService.fromEnv(validEnv());

const LUCAS = '44444444-4444-4444-8444-444444444444';
const ANA = '55555555-5555-4555-8555-555555555555';
const ITEM_A = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const ITEM_B = '069854db-e43c-49ca-8c97-8ca3e202697d';

const actors: Record<string, { id: string; companyRole: string; tenantRole: string; preset: PresetProfileKey | 'vazio' }> = {
  dono: { id: 'user-dono', companyRole: 'company_owner', tenantRole: 'tenant_owner', preset: 'dono' },
  financeiro: { id: 'user-financeiro', companyRole: 'operator', tenantRole: 'operator', preset: 'financeiro' },
  contador: { id: 'user-contador', companyRole: 'operator', tenantRole: 'operator', preset: 'contador' },
  vendedor: { id: 'user-lucas', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vendedora: { id: 'user-ana', companyRole: 'operator', tenantRole: 'operator', preset: 'vendedor' },
  vazio: { id: 'user-vazio', companyRole: 'operator', tenantRole: 'operator', preset: 'vazio' },
};

const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

let sequence = 0;
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const key = () => `chave-c6-${String(++sequence).padStart(6, '0')}`;

/** Venda sem vendedor (opcional exato: o campo some, não fica `undefined`). */
function withoutSalesperson({ salespersonId: _salespersonId, ...rest }: SalesDocument): SalesDocument {
  return rest;
}

function sale(overrides: Partial<SalesDocument> & { lines?: Array<[string, number, number]> } = {}): SalesDocument {
  const n = ++sequence;
  const lines = overrides.lines ?? [[ITEM_A, 60000, 6000], [ITEM_B, 40000, 4000]];
  const items = lines.map(([itemId, lineTotalCents, allocatedDiscountCents], index) => ({
    id: uuid(100000 + n * 10 + index), itemId, description: `Item ${index + 1}`, quantity: '1', unitPriceCents: lineTotalCents, lineTotalCents, allocatedDiscountCents,
  }));
  const itemsCents = items.reduce((sum, item) => sum + item.lineTotalCents, 0);
  const discountCents = items.reduce((sum, item) => sum + item.allocatedDiscountCents, 0);
  const { lines: _lines, ...rest } = overrides;
  return {
    id: uuid(n),
    kind: 'venda',
    number: n,
    status: 'confirmada',
    partyId: uuid(900001),
    salespersonId: LUCAS,
    issueDate: '2026-12-02',
    items,
    discount: { type: 'valor', value: discountCents },
    freightCents: 5000,
    otherCostsCents: 0,
    totals: { itemsCents, discountCents, freightCents: 5000, otherCostsCents: 0, totalCents: itemsCents - discountCents + 5000 },
    installments: [{ number: 1, dueDate: '2026-12-02', amountCents: itemsCents - discountCents + 5000, method: 'pix' }],
    origin: 'manual',
    ownerId: 'user-dono',
    isDemo: false,
    createdAt: '2026-12-02T12:00:00.000Z',
    updatedAt: '2026-12-02T12:00:00.000Z',
    ...rest,
  };
}

type FixtureOptions = { audit?: AuditSink };

async function buildFixture(options: FixtureOptions = {}) {
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  const empty = access.addProfile(scopeA, { name: 'Sem nada', grants: [] });
  for (const actor of Object.values(actors)) {
    access.addMember(scopeA, { userId: actor.id, companyRole: actor.companyRole, tenantRole: actor.tenantRole, accessProfileId: actor.preset === 'vazio' ? empty : presets[actor.preset] });
  }
  const pricing = new InMemoryPricingRepository();
  await pricing.transaction(async (tx) => {
    await pricing.createSalesperson(tx, scopeA, { id: LUCAS, name: 'Lucas', userId: 'user-lucas', active: true }, 'user-dono');
    await pricing.createSalesperson(tx, scopeA, { id: ANA, name: 'Ana', userId: 'user-ana', active: true }, 'user-dono');
    await pricing.createCommissionRule(tx, scopeA, { salespersonId: null, scope: 'geral', percentBp: 500, base: 'faturamento', active: true }, 'user-dono');
    await pricing.createCommissionRule(tx, scopeA, { salespersonId: LUCAS, scope: 'item', itemId: ITEM_A, percentBp: 1000, base: 'faturamento', active: true }, 'user-dono');
  });
  const receivables = new Map<string, SaleReceivableStatus[]>();
  const store: InMemoryCommissionStore = inMemoryCommissionStore({ pricing });
  const port = new CommissionsService(store, { receivables: { statusForSale: async (_scope, saleId) => receivables.get(saleId) ?? [] } });
  const auditStore = new InMemoryAuditTrailStore();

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
  await registerCommissionsRoutes(app, {
    store,
    receivables: { statusForSale: async (_scope, saleId) => receivables.get(saleId) ?? [] },
    audit: options.audit ?? new AuditTrailService({ repository: auditStore, nodeEnv: 'test' }),
  });
  await app.ready();

  const confirm = (document: SalesDocument) => store.transaction(scopeA, (tx) => port.onSaleConfirmed(tx, document));
  const cancel = (saleId: string) => store.transaction(scopeA, (tx) => port.onSaleCancelled(tx, saleId));
  return { app, store, port, receivables, auditStore, confirm, cancel };
}

type Body = { data: any; error: { code: string; message: string; details?: any } | null }; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre no teste

async function call(app: FastifyInstance, actor: string | null, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, headers: actor ? { 'x-test-actor': actor } : {}, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
  return { status: response.statusCode, body: (response.body ? response.json() : {}) as Body };
}

const payout = (salespersonId: string, overrides: Record<string, unknown> = {}) => ({ salespersonId, from: '2026-12-01', to: '2026-12-31', dueDate: '2027-01-10', idempotencyKey: key(), ...overrides });

describe('F2-C6: CommissionsPort (a venda confirmada gera a comissão na mesma transação)', () => {
  it('venda confirmada gera uma entrada por linha com regra; repetir não duplica', async () => {
    const { store, confirm } = await buildFixture();
    const document = sale();
    await confirm(document);
    await confirm(document);
    const entries = store.repository.snapshot().entries;
    expect(entries.map((entry) => [entry.saleItemId, entry.percentBp, entry.amountCents, entry.status, entry.ownerId])).toEqual([
      [document.items[0]!.id, 1000, 5400, 'prevista', 'user-lucas'],
      [document.items[1]!.id, 500, 1800, 'prevista', 'user-lucas'],
    ]);
  });

  it('falha depois da porta desfaz a comissão junto com a venda (mesma transação)', async () => {
    const { store, port } = await buildFixture();
    await expect(store.transaction(scopeA, async (tx) => {
      await port.onSaleConfirmed(tx, sale());
      throw new Error('recebíveis falharam');
    })).rejects.toThrow('recebíveis falharam');
    expect(store.repository.snapshot().entries).toEqual([]);
  });

  it('venda sem vendedor, ou vendedor de outra empresa: nada', async () => {
    const { store, confirm } = await buildFixture();
    await confirm(withoutSalesperson(sale()));
    expect(store.repository.snapshot().entries).toEqual([]);
    await expect(confirm(sale({ salespersonId: uuid(777) }))).rejects.toMatchObject({ code: 'COMMISSION_SALESPERSON_NOT_FOUND' });
  });

  it('cancelar a venda: previstas viram estornadas; cancelar de novo não muda nada', async () => {
    const { store, confirm, cancel } = await buildFixture();
    const document = sale();
    await confirm(document);
    await cancel(document.id);
    await cancel(document.id);
    const { entries } = store.repository.snapshot();
    expect(entries.map((entry) => [entry.kind, entry.status])).toEqual([['comissao', 'estornada'], ['comissao', 'estornada']]);
  });
});

describe('F2-C6: só as suas para o vendedor', () => {
  it('vendedor vê só as dele (lista e resumo); filtrar pelo colega devolve vazio; financeiro vê todas', async () => {
    const { app, confirm } = await buildFixture();
    await confirm(sale());
    await confirm(sale({ salespersonId: ANA, lines: [[ITEM_A, 20000, 0]] }));

    const own = await call(app, 'vendedor', 'GET', '/api/commissions');
    expect(own.status).toBe(200);
    expect(own.body.data.total).toBe(2);
    expect(own.body.data.items.every((item: { salespersonId: string }) => item.salespersonId === LUCAS)).toBe(true);
    expect(own.body.data.items[0]).toMatchObject({ releasedCents: 5400, payableCents: 5400 });

    const colleague = await call(app, 'vendedor', 'GET', `/api/commissions?salespersonId=${ANA}`);
    expect(colleague.body.data).toMatchObject({ items: [], total: 0 });

    const summary = await call(app, 'vendedor', 'GET', '/api/commissions/summary?from=2026-12-01&to=2026-12-31');
    expect(summary.status).toBe(200);
    expect(summary.body.data.items).toEqual([
      { salespersonId: LUCAS, salespersonName: 'Lucas', entryCount: 2, expectedCents: 7200, releasedCents: 7200, paidCents: 0, payableCents: 7200 },
    ]);
    expect(summary.body.data.totals).toEqual({ expectedCents: 7200, releasedCents: 7200, paidCents: 0, payableCents: 7200 });

    const all = await call(app, 'financeiro', 'GET', '/api/commissions/summary');
    expect(all.body.data.items.map((row: { salespersonName: string; expectedCents: number }) => [row.salespersonName, row.expectedCents])).toEqual([['Ana', 1000], ['Lucas', 7200]]);
    expect((await call(app, 'contador', 'GET', '/api/commissions')).body.data.total).toBe(3);
  });

  it('filtros de período e estado; parâmetros inválidos 400', async () => {
    const { app, confirm } = await buildFixture();
    await confirm(sale());
    await confirm(sale({ issueDate: '2027-01-05' }));
    expect((await call(app, 'dono', 'GET', '/api/commissions?from=2027-01-01&to=2027-01-31')).body.data.total).toBe(2);
    expect((await call(app, 'dono', 'GET', '/api/commissions?status=paga')).body.data.total).toBe(0);
    expect((await call(app, 'dono', 'GET', '/api/commissions?from=2027-02-31')).status).toBe(400);
    expect((await call(app, 'dono', 'GET', '/api/commissions?from=2027-02-01&to=2027-01-01')).body.error?.code).toBe('COMMISSION_PERIOD_INVALID');
    expect((await call(app, 'dono', 'GET', '/api/commissions?status=qualquer')).status).toBe(400);
  });
});

describe('F2-C6: pagamento de comissão', () => {
  it('sem commissions.approve: vendedor e contador recebem 403 antes do corpo', async () => {
    const { app, store, confirm } = await buildFixture();
    await confirm(sale());
    for (const actor of ['vendedor', 'contador']) {
      const response = await call(app, actor, 'POST', '/api/commissions/payouts', payout(LUCAS));
      expect(response.status, actor).toBe(403);
      expect(response.body.error?.code).toBe('ACCESS_ACTION_DENIED');
      expect((await call(app, actor, 'POST', '/api/commissions/payouts', {})).status).toBe(403);
    }
    expect(store.payables.records()).toEqual([]);
  });

  it('paga o liberado: um título a pagar no financeiro, entradas pagas; mesma chave não cria segundo título', async () => {
    const { app, store, confirm, auditStore } = await buildFixture();
    await confirm(sale());
    const body = payout(LUCAS);
    const first = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', body);
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.data.payout).toMatchObject({ salespersonId: LUCAS, totalCents: 7200, status: 'aberto', entryCount: 2, periodFrom: '2026-12-01', periodTo: '2026-12-31', dueDate: '2027-01-10' });
    const again = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', body);
    expect(again.status).toBe(201);
    expect(again.body.data.payout.id).toBe(first.body.data.payout.id);

    const records = store.payables.records();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: first.body.data.payout.payableRecordId, status: 'aberta' });
    expect(records[0]!.data).toMatchObject({ direction: 'pagar', origin: 'comissao', amountCents: 7200, amount: 72, status: 'aberta', dueAt: '2027-01-10', payoutId: first.body.data.payout.id, salespersonId: LUCAS, customer: 'Lucas' });
    expect(store.repository.snapshot().entries.map((entry) => [entry.status, entry.paidCents])).toEqual([['paga', 5400], ['paga', 1800]]);

    expect(auditStore.rows.map((row) => [row.action, row.resource, row.recordId])).toEqual([
      ['commission.payout.create', 'commission_payouts', first.body.data.payout.id],
    ]);

    const nothing = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS));
    expect(nothing.status).toBe(422);
    expect(nothing.body.error?.code).toBe('COMMISSION_NOTHING_TO_PAY');
  });

  it('mesma chave com outro pedido: 409; vendedor inexistente 422; período invertido 422', async () => {
    const { app, confirm } = await buildFixture();
    await confirm(sale());
    const body = payout(LUCAS);
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', body)).status).toBe(201);
    const reused = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', { ...body, to: '2026-12-30' });
    expect(reused.status).toBe(409);
    expect(reused.body.error?.code).toBe('COMMISSION_IDEMPOTENCY_KEY_REUSED');
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(uuid(4242)))).body.error?.code).toBe('COMMISSION_SALESPERSON_NOT_FOUND');
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS, { from: '2026-12-31', to: '2026-12-01' }))).body.error?.code).toBe('COMMISSION_PERIOD_INVALID');
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS, { idempotencyKey: 'curta' }))).status).toBe(400);
  });

  it('base recebimento: metade recebida → metade paga; o resto sai no pagamento seguinte', async () => {
    const { app, store, receivables, confirm } = await buildFixture();
    const document = sale({ salespersonId: ANA, lines: [[ITEM_B, 100000, 0]], freightCents: 0 });
    // Ana: regra própria de recebimento, 10 %.
    await store.directory.pricing.transaction(async (tx) => {
      await store.directory.pricing.createCommissionRule(tx, scopeA, { salespersonId: ANA, scope: 'geral', percentBp: 1000, base: 'recebimento', active: true }, 'user-dono');
    });
    await confirm(document);
    receivables.set(document.id, [
      { installment: 1, receivableId: 'r1', status: 'aberta', amountCents: 50000, paidCents: 0, dueDate: '2026-12-02' },
      { installment: 2, receivableId: 'r2', status: 'aberta', amountCents: 50000, paidCents: 0, dueDate: '2027-01-02' },
    ]);
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(ANA))).body.error?.code).toBe('COMMISSION_NOTHING_TO_PAY');

    receivables.set(document.id, [
      { installment: 1, receivableId: 'r1', status: 'paga', amountCents: 50000, paidCents: 50000, dueDate: '2026-12-02' },
      { installment: 2, receivableId: 'r2', status: 'aberta', amountCents: 50000, paidCents: 0, dueDate: '2027-01-02' },
    ]);
    const listed = await call(app, 'vendedora', 'GET', '/api/commissions');
    expect(listed.body.data.items[0]).toMatchObject({ baseMode: 'recebimento', amountCents: 10000, releasedCents: 5000, payableCents: 5000 });
    const first = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(ANA));
    expect(first.body.data.payout.totalCents).toBe(5000);
    expect(store.repository.snapshot().entries[0]).toMatchObject({ status: 'prevista', paidCents: 5000 });

    receivables.set(document.id, [
      { installment: 1, receivableId: 'r1', status: 'paga', amountCents: 50000, paidCents: 50000, dueDate: '2026-12-02' },
      { installment: 2, receivableId: 'r2', status: 'paga', amountCents: 50000, paidCents: 50000, dueDate: '2027-01-02' },
    ]);
    const second = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(ANA));
    expect(second.body.data.payout.totalCents).toBe(5000);
    expect(store.repository.snapshot().entries[0]).toMatchObject({ status: 'paga', paidCents: 10000 });
  });

  it('venda cancelada depois de paga: estorno negativo abate no próximo pagamento', async () => {
    const { app, store, confirm, cancel } = await buildFixture();
    const paidSale = sale();
    await confirm(paidSale);
    expect((await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS))).status).toBe(201);
    await cancel(paidSale.id);
    const reversals = store.repository.snapshot().entries.filter((entry) => entry.kind === 'estorno');
    expect(reversals.map((entry) => [entry.amountCents, entry.status])).toEqual([[-5400, 'prevista'], [-1800, 'prevista']]);

    await confirm(sale({ lines: [[ITEM_A, 100000, 0]] }));
    const next = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS));
    expect(next.status).toBe(201);
    expect(next.body.data.payout.totalCents).toBe(10000 - 5400 - 1800);
    const summary = await call(app, 'vendedor', 'GET', '/api/commissions/summary');
    expect(summary.body.data.items[0]).toMatchObject({ payableCents: 0 });
  });

  it('cancelar pagamento: título aberto → cancela e devolve as entradas; título pago → 409', async () => {
    const { app, store, confirm } = await buildFixture();
    await confirm(sale());
    const created = (await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS))).body.data.payout;
    const vendor = await call(app, 'vendedor', 'POST', `/api/commissions/payouts/${created.id}/cancel`, {});
    expect(vendor.status).toBe(403);
    const cancelled = await call(app, 'financeiro', 'POST', `/api/commissions/payouts/${created.id}/cancel`, { reason: 'valor errado' });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.data.payout.status).toBe('cancelado');
    expect(store.payables.records()[0]).toMatchObject({ status: 'cancelada' });
    expect(store.repository.snapshot().entries.map((entry) => [entry.status, entry.paidCents])).toEqual([['prevista', 0], ['prevista', 0]]);
    expect((await call(app, 'financeiro', 'POST', `/api/commissions/payouts/${created.id}/cancel`, {})).body.error?.code).toBe('COMMISSION_PAYOUT_NOT_OPEN');

    const again = (await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS))).body.data.payout;
    store.payables.markPaid(again.payableRecordId);
    const refused = await call(app, 'financeiro', 'POST', `/api/commissions/payouts/${again.id}/cancel`, {});
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('COMMISSION_PAYOUT_ALREADY_PAID');
    expect(store.repository.snapshot().entries.map((entry) => entry.status)).toEqual(['paga', 'paga']);
    expect((await call(app, 'financeiro', 'POST', `/api/commissions/payouts/${uuid(5151)}/cancel`, {})).status).toBe(404);
  });

  it('auditoria na mesma transação: trilha fora do ar → 503 e nada gravado (nem título, nem entrada paga)', async () => {
    const failing: AuditSink = { record: async () => { throw new Error('trilha fora do ar'); } };
    const { app, store, confirm } = await buildFixture({ audit: failing });
    await confirm(sale());
    const response = await call(app, 'financeiro', 'POST', '/api/commissions/payouts', payout(LUCAS));
    expect(response.status).toBe(503);
    expect(store.payables.records()).toEqual([]);
    expect(store.repository.snapshot().payouts).toEqual([]);
    expect(store.repository.snapshot().entries.every((entry) => entry.status === 'prevista' && entry.paidCents === 0)).toBe(true);
  });
});

describe('F2-C6: inventário de acesso', () => {
  it('sem sessão: 401', async () => {
    const { app } = await buildFixture();
    expect((await call(app, null, 'GET', '/api/commissions')).status).toBe(401);
  });

  it('perfil vazio: toda rota do fragmento f2-comissoes nega com 403 ACCESS_*, mesmo com corpo vazio', async () => {
    const { app } = await buildFixture();
    const problems: string[] = [];
    for (const route of Object.keys(commissionsRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST', string];
      const url = path.replace(/:[A-Za-z]+/gu, uuid(9));
      const response = await call(app, 'vazio', method, url, method === 'GET' ? undefined : {});
      if (response.status !== 403 || !response.body.error?.code.startsWith('ACCESS_')) problems.push(`${route} → ${response.status} ${response.body.error?.code}`);
    }
    expect(problems).toEqual([]);
  });

  it('o fragmento tem decisão para exatamente as rotas registradas pelo plugin', async () => {
    const registered: string[] = [];
    const app = Fastify();
    apps.push(app);
    app.addHook('onRoute', (route) => {
      for (const method of [route.method].flat()) if (method !== 'HEAD') registered.push(`${method} ${route.url}`);
    });
    await registerCommissionsRoutes(app, { store: inMemoryCommissionStore({ pricing: new InMemoryPricingRepository() }), receivables: { statusForSale: async () => [] } });
    await app.ready();
    expect(registered.sort()).toEqual(Object.keys(commissionsRouteAccess.routes).sort());
  });
});
