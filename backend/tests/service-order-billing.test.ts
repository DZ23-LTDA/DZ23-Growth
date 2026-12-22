import { randomUUID } from 'node:crypto';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { serviceOrderBillingRouteAccess } from '../api/src/access-control/route-inventory/f5-os-faturamento.js';
import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { SALES_INVENTORY_SKIPPED_ORIGINS } from '../api/src/inventory/sales-inventory.adapter.js';
import { SalesApiError } from '../api/src/sales/sales.service.js';
import { ServiceOrderBillingError } from '../api/src/service-orders/billing/index.js';
import { ServiceOrderError } from '../api/src/service-orders/index.js';
import { SALES_ORIGINS } from '../shared/src/sales.js';
import { ACCESS_TEST_COMPANY, ACCESS_TEST_TENANT, EMPTY_ACCESS, accessTestToken, errorCode } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { createFaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';
import { serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { AuditEvent, AuditSink } from '../api/src/audit-trail/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { FaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

/*
 * F5-E4 (REQ-F5-088, 089, 090): faturar a OS pela venda — origem `ordem_servico`, conta a receber pela porta da F3 (como
 * toda venda), as peças NÃO saem de novo do estoque (a E3 já consumiu; o adaptador da B8 ignora a origem), a nota sai pelo
 * botão "Emitir nota" da venda (F4). Prévia com `previewHash` (regra 6); faturar duas vezes devolve a mesma venda; OS
 * cancelada ou sem o aceite exigido não fatura; `service_orders: aprovar` (técnico → 403 antes do corpo).
 *
 * Valores fechados à mão:
 *   peça 2,000 × R$ 25,00 − R$ 5,00 = 4500; serviço 1,000 × R$ 150,00 = 15000; mão de obra 95 min a R$ 120,00/h = 19000
 *   → total da OS = 38500 = total da venda; parcelas 3 × a cada 30 dias, a partir de 13/01/2027: 12834 + 12833 + 12833.
 */
const scope = { tenantId: 'inquilino-e4', companyId: 'empresa-e4' };
let env: FaturamentoMemoria;
let seq = 0;
const key = (label: string) => `chave-e4-fatura-${label}-${String(++seq).padStart(4, '0')}`;

type Failure = { code?: string; status?: number; details?: Record<string, unknown> };
async function errorOf(promise: Promise<unknown>): Promise<Failure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError || error instanceof ServiceOrderBillingError || error instanceof InventoryLedgerError) {
      return { code: error.code, status: error.statusCode, details: error.details };
    }
    if (error instanceof SalesApiError) return { code: error.code, status: error.statusCode, details: error.details };
    throw error;
  }
  return { code: 'NO_ERROR' };
}

let customer = '';
let piece = '';
let service = '';

async function stockedPiece(): Promise<string> {
  const id = await env.catalogItem('produto', 'Rolamento', 2500);
  await env.seedStock({ productId: id, locationId: env.location, qtyMilli: 10_000, valueCents: 10_000 });
  return id;
}

const items = (): ServiceOrderItemInput[] => [
  { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 2000, unitPriceCents: 2500, discountCents: 500, locationId: env.location },
  { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
];

/** OS aberta → em execução (reserva) → 95 min de mão de obra → aguardando aceite → concluída (consome as peças). */
async function concludedOrder(input: { items?: ServiceOrderItemInput[]; labor?: boolean; actor?: string } = {}) {
  const ctx = env.ctx();
  const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items: input.items ?? items() }, key('abrir'));
  env.linkOrder(order);
  await env.module.orders.transition(ctx, order.id, 'em_execucao');
  if (input.labor !== false) {
    await env.execution.labor.manual(ctx, order.id, {
      technicianMemberId: 'tecnico-1', serviceProductId: service, startedAt: '2026-12-14T08:00:00-03:00', endedAt: '2026-12-14T09:35:00-03:00', idempotencyKey: key('apontar'),
    });
  }
  await env.module.orders.transition(ctx, order.id, 'aguardando_aceite');
  return (await env.module.orders.transition(ctx, order.id, 'concluida')).order;
}

const terms = { installments: 3, intervalDays: 30, method: 'boleto' as const };

describe('F5-E4: faturar a OS pela venda (serviço, em memória)', () => {
  beforeEach(async () => {
    env = await createFaturamentoMemoria(scope);
    customer = await env.customer();
    piece = await stockedPiece();
    service = await env.catalogItem('servico', 'Hora técnica', 12_000);
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
  });

  it('a origem ordem_servico é de Vendas e o estoque da venda a ignora (a E3 já consumiu as peças)', () => {
    expect(SALES_ORIGINS).toContain('ordem_servico');
    expect([...SALES_INVENTORY_SKIPPED_ORIGINS]).toContain('ordem_servico');
  });

  it('prévia: peças como produto, serviço e mão de obra como serviço; total igual ao da OS; parcelas do servidor', async () => {
    const order = await concludedOrder();
    expect(order.totalCents).toBe(38_500);
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    expect(preview).toMatchObject({ orderId: order.id, number: order.number, version: order.version, totalCents: 38_500, billedSale: null });
    expect(preview.lines.map((line) => [line.kind, line.saleItemType, line.itemId, line.quantity, line.unitPriceCents, line.discountCents, line.totalCents])).toEqual([
      ['peca', 'produto', piece, '2', 2500, 500, 4500],
      ['servico', 'servico', service, '1', 15_000, 0, 15_000],
      ['mao_de_obra', 'servico', service, '1', 19_000, 0, 19_000],
    ]);
    expect(preview.installments).toEqual([
      { number: 1, dueDate: '2027-01-13', amountCents: 12_834, method: 'boleto' },
      { number: 2, dueDate: '2027-02-12', amountCents: 12_833, method: 'boleto' },
      { number: 3, dueDate: '2027-03-14', amountCents: 12_833, method: 'boleto' },
    ]);
    expect(preview.previewHash).toMatch(/^[0-9a-f]{64}$/u);
    // A mesma prévia duas vezes = o mesmo hash; outra condição de pagamento = outro hash.
    expect((await env.billing.preview(env.ctx('financeiro-1'), order.id, terms)).previewHash).toBe(preview.previewHash);
    expect((await env.billing.preview(env.ctx('financeiro-1'), order.id, { ...terms, installments: 2 })).previewHash).not.toBe(preview.previewHash);
  });

  it('faturar cria a venda de origem ordem_servico com o total da OS', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: terms });
    expect(result.replayed).toBe(false);
    expect(result.order).toMatchObject({ id: order.id, status: 'faturada', version: order.version + 1 });
    const sale = (await env.sales.get(scope, result.sale.id))!;
    expect(sale).toMatchObject({ kind: 'venda', status: 'confirmada', origin: 'ordem_servico', serviceOrderId: order.id, partyId: customer });
    expect(sale.totals.totalCents).toBe(38_500);
    expect(result.sale).toMatchObject({ id: sale.id, number: sale.number, totalCents: 38_500 });
    expect(sale.items.map((line) => [line.itemId, line.quantity, line.unitPriceCents, line.lineTotalCents])).toEqual([
      [piece, '2', 2500, 4500], [service, '1', 15_000, 15_000], [service, '1', 19_000, 19_000],
    ]);
    expect(sale.installments.map((installment) => installment.amountCents)).toEqual([12_834, 12_833, 12_833]);
    // Trilha da OS (faturada, com a venda) e da venda, na transação.
    const actions = env.audits.map((entry) => entry.event.action);
    expect(actions).toContain('service_orders.status_changed');
    expect(actions).toContain('sales.sale.confirm');
    const billed = env.audits.find((entry) => entry.event.action === 'service_orders.status_changed' && (entry.event.after as { to?: string })?.to === 'faturada')!;
    expect(billed.inTransaction).toBe(true);
    expect(billed.event.after).toMatchObject({ from: 'concluida', to: 'faturada', saleId: sale.id, saleNumber: sale.number, totalCents: 38_500 });
  });

  it('a venda faturada gera a conta a receber da F3 (uma por parcela, chave de efeito da venda)', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    const { sale } = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: terms });
    expect(env.receivables.calls).toEqual([{ method: 'createForSale', saleId: sale.id, effectKey: `sale:${sale.id}:receivables` }]);
    expect(env.receivables.countForSale(sale.id)).toBe(3);
  });

  it('as peças não saem de novo do estoque (só o consumo da E3; nenhuma saída de venda)', async () => {
    const order = await concludedOrder();
    const before = env.ledgerRepository.movements(scope).map((row) => [row.kind, row.originId, row.qtyMilli]);
    expect(before.filter(([kind]) => kind === 'service_order_consume')).toEqual([['service_order_consume', order.id, -2000]]);
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: terms });
    expect(env.ledgerRepository.movements(scope).map((row) => [row.kind, row.originId, row.qtyMilli])).toEqual(before);
    expect(env.ledgerRepository.movements(scope).some((row) => row.kind === 'sale_output')).toBe(false);
    expect(env.ledgerRepository.balanceRows(scope).find((row) => row.productId === piece)).toMatchObject({ onHandMilli: 8000, reservedMilli: 0 });
  });

  it('faturar duas vezes devolve a mesma venda (mesma chave: replayed; outra chave ou outra pessoa: a venda que já existe)', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    const input = { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: terms };
    const first = await env.billing.bill(env.ctx('financeiro-1'), order.id, input);
    const again = await env.billing.bill(env.ctx('financeiro-1'), order.id, input);
    expect(again).toMatchObject({ replayed: true, sale: { id: first.sale.id, number: first.sale.number }, order: { status: 'faturada', version: first.order.version } });
    const other = await env.billing.bill(env.ctx('dono-1'), order.id, { ...input, idempotencyKey: key('outra') });
    expect(other).toMatchObject({ replayed: true, sale: { id: first.sale.id } });
    const sales = await env.sales.list(scope, { kind: 'venda', origin: 'ordem_servico' });
    expect(sales.total).toBe(1);
    expect(env.receivables.creates()).toBe(1);
    // A prévia da OS faturada mostra a venda (link na tela).
    expect((await env.billing.preview(env.ctx('financeiro-1'), order.id)).billedSale).toMatchObject({ id: first.sale.id, number: first.sale.number });
  });

  it('mesma chave com outro corpo → 409 SERVICE_ORDER_IDEMPOTENCY_CONFLICT', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    const input = { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: terms };
    await env.billing.bill(env.ctx('financeiro-1'), order.id, input);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { ...input, paymentTerms: { ...terms, installments: 2 } })))
      .toMatchObject({ code: 'SERVICE_ORDER_IDEMPOTENCY_CONFLICT', status: 409 });
  });

  it('OS sem aceite exigido não fatura (409 SERVICE_ORDER_ACCEPTANCE_REQUIRED, nada gravado)', async () => {
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: true });
    const ctx = env.ctx();
    const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', items: items() }, key('abrir'));
    env.linkOrder(order);
    await env.module.orders.transition(ctx, order.id, 'em_execucao');
    await env.module.orders.transition(ctx, order.id, 'aguardando_aceite');
    expect(await errorOf(env.billing.preview(env.ctx('financeiro-1'), order.id))).toMatchObject({ code: 'SERVICE_ORDER_ACCEPTANCE_REQUIRED', status: 409 });
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: '0'.repeat(64), idempotencyKey: key('faturar') })))
      .toMatchObject({ code: 'SERVICE_ORDER_ACCEPTANCE_REQUIRED', status: 409 });
    expect((await env.sales.list(scope, { kind: 'venda' })).total).toBe(0);
    expect((await env.module.orders.get(ctx, order.id)).status).toBe('aguardando_aceite');
  });

  it('OS cancelada (ou ainda em execução) não fatura: 409 SERVICE_ORDER_NOT_BILLABLE com o estado', async () => {
    const ctx = env.ctx();
    const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, reportedIssue: 'SINTETICO', items: items() }, key('abrir'));
    env.linkOrder(order);
    await env.module.orders.transition(ctx, order.id, 'em_execucao');
    expect(await errorOf(env.billing.preview(env.ctx('financeiro-1'), order.id))).toMatchObject({ code: 'SERVICE_ORDER_NOT_BILLABLE', status: 409, details: { status: 'em_execucao' } });
    await env.module.orders.cancel(ctx, order.id, { reason: 'Cliente desistiu SINTETICO' });
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: '0'.repeat(64), idempotencyKey: key('faturar') })))
      .toMatchObject({ code: 'SERVICE_ORDER_NOT_BILLABLE', status: 409, details: { status: 'cancelada' } });
    expect((await env.sales.list(scope, { kind: 'venda' })).total).toBe(0);
  });

  it('OS cancelada com aceite exigido e sem aceite diz que não fatura, não pede o aceite', async () => {
    // FIX-O6 E-05: colher o aceite nunca destravaria uma OS cancelada; a próxima ação certa é "abra outra OS".
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: true });
    const ctx = env.ctx();
    const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'SINTETICO', items: items() }, key('abrir'));
    env.linkOrder(order);
    await env.module.orders.transition(ctx, order.id, 'em_execucao');
    await env.module.orders.cancel(ctx, order.id, { reason: 'Cliente desistiu SINTETICO' });
    expect(await errorOf(env.billing.preview(env.ctx('financeiro-1'), order.id)))
      .toMatchObject({ code: 'SERVICE_ORDER_NOT_BILLABLE', status: 409, details: { status: 'cancelada' } });
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: '0'.repeat(64), idempotencyKey: key('faturar') })))
      .toMatchObject({ code: 'SERVICE_ORDER_NOT_BILLABLE', status: 409, details: { status: 'cancelada' } });
    const failure = await env.billing.preview(env.ctx('financeiro-1'), order.id).catch((error: unknown) => error as Error);
    expect(failure.message).toContain('Abra outra OS');
    expect((await env.sales.list(scope, { kind: 'venda' })).total).toBe(0);
  });

  it('preview velho → 409 SERVICE_ORDER_PREVIEW_STALE (outra condição de pagamento ou hash de outra prévia); nada gravado', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id, terms);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar'), paymentTerms: { ...terms, intervalDays: 15 } })))
      .toMatchObject({ code: 'SERVICE_ORDER_PREVIEW_STALE', status: 409 });
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: 'f'.repeat(64), idempotencyKey: key('faturar'), paymentTerms: terms })))
      .toMatchObject({ code: 'SERVICE_ORDER_PREVIEW_STALE', status: 409 });
    expect((await env.sales.list(scope, { kind: 'venda' })).total).toBe(0);
    expect((await env.module.orders.get(env.ctx(), order.id)).status).toBe('concluida');
    expect(env.receivables.creates()).toBe(0);
  });

  it('serviço sem item do catálogo não fatura: 422 com o item (a nota precisa do serviço do catálogo)', async () => {
    const order = await concludedOrder({ items: [{ kind: 'servico', description: 'Serviço avulso SINTETICO', qtyMilli: 1000, unitPriceCents: 9000 }], labor: false });
    expect(await errorOf(env.billing.preview(env.ctx('financeiro-1'), order.id)))
      .toMatchObject({ code: 'SERVICE_ORDER_BILLING_ITEM_WITHOUT_PRODUCT', status: 422, details: { itemId: order.items[0]!.id } });
  });

  it('OS de outra empresa, inexistente ou fora da unidade: o MESMO 404, antes de hash e chave', async () => {
    const order = await concludedOrder();
    const missing = await errorOf(env.billing.bill(env.ctx('financeiro-1'), randomUUID(), { previewHash: 'lixo', idempotencyKey: 'curta' }));
    expect(missing).toMatchObject({ code: 'SERVICE_ORDER_NOT_FOUND', status: 404 });
    const otherCompany = serviceOrderContext({ ...scope, companyId: 'empresa-outra' }, 'dono-1');
    expect(await errorOf(env.billing.preview(otherCompany, order.id))).toMatchObject({ code: 'SERVICE_ORDER_NOT_FOUND', status: 404 });
    // Unidade: membro sem nenhuma unidade vê só OS sem unidade — esta (sem unidade) aparece; com unidade fora do alcance, não.
    expect((await env.billing.preview(env.ctx('financeiro-1', { unitIds: [] }), order.id)).orderId).toBe(order.id);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1', { ownOnly: true }), order.id, { previewHash: 'x', idempotencyKey: key('alheia') })))
      .toMatchObject({ code: 'SERVICE_ORDER_NOT_FOUND', status: 404 });
  });

  it('cliente sem o papel de cliente em Vendas: a recusa de Vendas sobe e a OS continua concluída', async () => {
    const supplier = await env.parties.create(undefined, scope, { kind: 'pj', roles: ['supplier'], name: 'Fornecedor SINTETICO' }, 'dono-1');
    env.addCustomer(supplier.id);
    customer = supplier.id;
    const order = await concludedOrder({ labor: false });
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') })))
      .toMatchObject({ code: 'SALES_PARTY_NOT_CUSTOMER', status: 422 });
    expect((await env.module.orders.get(env.ctx(), order.id)).status).toBe('concluida');
  });
});

/* ------------------------------------------------------------------------------------------------
 * Rotas
 * ---------------------------------------------------------------------------------------------- */

const ROUTE_SCOPE = { tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY };
const MEMBERS = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'tecnico-1': { role: 'operator', preset: 'tecnico' },
  'vendedor-1': { role: 'operator', preset: 'vendedor' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof MEMBERS;
const MEMBER_IDS = Object.keys(MEMBERS) as Member[];

function preset(member: Member): EffectiveAccess {
  const profile = PRESET_PROFILES[MEMBERS[member].preset];
  return {
    profileId: `preset:${member}`, profileName: profile.name, isOwner: profile.isOwner,
    grants: profile.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

const fixtures: Array<{ close: () => Promise<void> }> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (fixtures.length) await fixtures.pop()!.close();
});

async function buildRouteFixture(options: { empty?: boolean } = {}) {
  env = await createFaturamentoMemoria(ROUTE_SCOPE);
  customer = await env.customer();
  piece = await stockedPiece();
  service = await env.catalogItem('servico', 'Hora técnica', 12_000);
  for (const member of MEMBER_IDS) {
    env.backend.repository.addMember(ROUTE_SCOPE, member);
    env.appointmentsRepository.addMember(ROUTE_SCOPE, member);
  }
  await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
  const events: AuditEvent[] = [];
  const audit: AuditSink = { record: async (_request, event) => { events.push(event); } };
  const context = await buildTestApp({}, {
    // F5-J2-FIX: as regras de operação (natureza da peça) também em memória; sem regra instalada, nada muda nestes testes.
    serviceOrdersBilling: { backend: env.backend, port: env.port, clock: env.clock, audit, operationRules: env.operationRules },
    usersFallbackData: {
      users: MEMBER_IDS.map((id) => ({ id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id }, createdAt: '2026-12-13T00:00:00.000Z', updatedAt: '2026-12-13T00:00:00.000Z' })),
    },
    membershipFallbackData: {
      tenantMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, role: 'operator', status: 'active' as const })),
      companyMemberships: MEMBER_IDS.map((id) => ({ actorId: id, tenantId: ACCESS_TEST_TENANT, companyId: ACCESS_TEST_COMPANY, role: MEMBERS[id].role, status: 'active' as const })),
    },
  });
  // Desde a junção da onda 6 o app de teste registra o faturamento: o backend e a porta de vendas em memória entram pela opção.
  await context.app.ready();
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => {
    if (options.empty) return EMPTY_ACCESS;
    const id = request.actor?.id ?? '';
    if (!(id in MEMBERS)) throw new Error(`perfil de teste ausente para ${id}`);
    return preset(id as Member);
  });
  fixtures.push({ close: () => context.close() });
  const send = async (actor: Member, method: 'GET' | 'POST', url: string, payload?: unknown) => context.app.inject({
    method, url, headers: { authorization: `Bearer ${await accessTestToken(actor)}` },
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
  return { app: context.app, events, send };
}

const data = (response: { body: string }) => JSON.parse(response.body).data;
const UNKNOWN = '44444444-4444-4444-8444-444444444444';

describe('F5-E4: rotas do faturamento da OS', () => {
  it('toda rota do plugin tem decisão no fragmento f5-os-faturamento e vice-versa', async () => {
    const fixture = await buildRouteFixture();
    const mine = new Set(Object.keys(serviceOrderBillingRouteAccess.routes));
    const registered = fixture.app.routePolicyInventory.filter((route) => route.method !== 'HEAD').map((route) => `${route.method} ${route.path}`)
      .filter((route) => mine.has(route)).sort();
    expect(registered).toEqual([...mine].sort());
    expect(registered).toHaveLength(2);
  });

  it('perfil sem permissão recebe 403 antes de ler o corpo (corpo inválido, id inexistente: sempre 403)', async () => {
    const fixture = await buildRouteFixture({ empty: true });
    for (const route of Object.keys(serviceOrderBillingRouteAccess.routes)) {
      const [method, path] = route.split(' ') as ['GET' | 'POST', string];
      const response = await fixture.send('dono-1', method, path.replace(':id', UNKNOWN), method === 'GET' ? undefined : { lixo: true });
      expect(response.statusCode, route).toBe(403);
      expect(errorCode(response.body), route).toMatch(/^ACCESS_/u);
    }
  });

  it('técnico sem approve recebe 403 (mesmo sendo o técnico da OS); vendedor também', async () => {
    const fixture = await buildRouteFixture();
    const order = await concludedOrder();
    for (const member of ['tecnico-1', 'vendedor-1'] as const) {
      const preview = await fixture.send(member, 'GET', `/api/service-orders/${order.id}/billing/preview`);
      expect(preview.statusCode, member).toBe(403);
      expect(errorCode(preview.body), member).toMatch(/^ACCESS_/u);
      const bill = await fixture.send(member, 'POST', `/api/service-orders/${order.id}/billing`, { previewHash: 'x', idempotencyKey: 'y' });
      expect(bill.statusCode, member).toBe(403);
      expect(errorCode(bill.body), member).toMatch(/^ACCESS_/u);
    }
    expect((await env.sales.list(ROUTE_SCOPE, { kind: 'venda' })).total).toBe(0);
  });

  it('financeiro (aprovar) vê a prévia e fatura: 201 com a venda; repetir com a mesma chave: 200 replayed', async () => {
    const fixture = await buildRouteFixture();
    const order = await concludedOrder();
    const preview = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${order.id}/billing/preview?installments=3&intervalDays=30&method=boleto`);
    expect(preview.statusCode).toBe(200);
    expect(data(preview)).toMatchObject({ totalCents: 38_500, installments: [{ amountCents: 12_834 }, { amountCents: 12_833 }, { amountCents: 12_833 }] });
    const body = { previewHash: data(preview).previewHash, idempotencyKey: 'chave-e4-http-faturar-0001', paymentTerms: terms };
    const created = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, body);
    expect(created.statusCode).toBe(201);
    expect(data(created)).toMatchObject({ replayed: false, order: { status: 'faturada' }, sale: { totalCents: 38_500 } });
    const again = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, body);
    expect(again.statusCode).toBe(200);
    expect(data(again)).toMatchObject({ replayed: true, sale: { id: data(created).sale.id } });
    const stale = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${order.id}/billing`, { ...body, idempotencyKey: 'chave-e4-http-faturar-0002', previewHash: 'a'.repeat(64) });
    expect([stale.statusCode, errorCode(stale.body)]).toEqual([200, undefined]);
    expect(data(stale)).toMatchObject({ replayed: true, sale: { id: data(created).sale.id } });
    expect(fixture.events.map((event) => event.action)).toContain('service_orders.status_changed');
  });

  it('corpo fora do formato → 400 depois do acesso; OS inexistente → 404', async () => {
    const fixture = await buildRouteFixture();
    const invalid = await fixture.send('financeiro-1', 'POST', `/api/service-orders/${UNKNOWN}/billing`, { previewHash: 'curto', idempotencyKey: 'x' });
    expect([invalid.statusCode, errorCode(invalid.body)]).toEqual([400, 'VALIDATION_ERROR']);
    const missing = await fixture.send('financeiro-1', 'GET', `/api/service-orders/${UNKNOWN}/billing/preview`);
    expect([missing.statusCode, errorCode(missing.body)]).toEqual([404, 'SERVICE_ORDER_NOT_FOUND']);
  });
});
