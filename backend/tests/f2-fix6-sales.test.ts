import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/index.js';
import { InMemorySalesRepository } from '../api/src/sales/index.js';
import { SalesApiError, SalesService, inMemorySalesStore } from '../api/src/sales/sales.service.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { SalesContext, SalesDocumentCommand } from '../api/src/sales/sales.service.js';

/*
 * F2-FIX6 (auditoria DeepSeek da onda 3, vendas), sem banco:
 *   - cancelar de novo depois do sucesso devolve o documento já cancelado (idempotente, sem 409);
 *   - origem convertida/faturada cuja venda de destino foi cancelada volta a poder converter/faturar;
 *   - editar documento travado: só os campos permitidos (venda confirmada: observações; F2-FIX16 tirou o vendedor),
 *     o vendedor é conferido, o resto é 409 SALE_LOCKED claro;
 *   - status do orçamento não sai de `convertido`;
 *   - limite de crédito conferido DENTRO da transação da venda (a corrida real está no teste de integração).
 */
const scope = { tenantId: 'tenant-fix6', companyId: 'company-fix6' };
const TODAY = '2026-12-02';

async function buildFixture() {
  const partiesRepository = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const pricing = new InMemoryPricingRepository();
  const salesRepository = new InMemorySalesRepository();
  const store = inMemorySalesStore(salesRepository);
  const receivables = new RecordingReceivablesPort(scope);
  const commissions = new RecordingCommissionsPort();
  const inventory = new RecordingInventoryPort();
  const cliente = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente FIX6 Ltda' }, 'user-dono');
  const comLimite = await partiesRepository.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Limite FIX6', creditLimitCents: 30000 }, 'user-dono');
  const vendedor = await pricing.transaction((tx) => pricing.createSalesperson(tx, scope, { name: 'Vera', userId: 'user-vendedor', active: true }, 'user-dono'));
  const item = await catalog.transaction((tx) => catalog.create(tx, scope, {
    type: 'servico', format: 'simples', name: 'Consultoria', sku: 'CONS-FIX6', unit: 'H', salePriceCents: 10000,
  }, 'user-dono'));
  const service = new SalesService({ store, lookups: { parties: partiesRepository, catalog, pricing }, receivables, commissions, inventory, today: () => TODAY });
  await store.transaction(scope, (tx) => salesRepository.saveSettings(tx, scope, { maxDiscountBp: 1000, defaultInstallments: 1, defaultIntervalDays: 30 }, 'user-dono'));
  return { service, store, receivables, commissions, cliente, comLimite, vendedor, item };
}

let f: Awaited<ReturnType<typeof buildFixture>>;
let events: AuditEvent[];

function context(overrides: Partial<SalesContext> = {}): SalesContext {
  return { scope, actorId: 'user-vendedor', canApprove: false, audit: async (event) => { events.push(event); }, authorize: () => undefined, ...overrides };
}

function doc(overrides: Partial<SalesDocumentCommand> = {}): SalesDocumentCommand {
  return { partyId: f.cliente.id, items: [{ itemId: f.item.id, quantity: '2', unitPriceCents: 10000 }], ...overrides };
}

async function errorOf(promise: Promise<unknown>): Promise<SalesApiError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SalesApiError) return error;
    throw error;
  }
  throw new Error('esperava erro');
}

beforeEach(async () => {
  f = await buildFixture();
  events = [];
});

describe('F2-FIX6: cancelar é idempotente', () => {
  it('venda: cancelar de novo devolve a venda já cancelada, sem 409, sem segundo cancelamento nem segunda auditoria', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-canc', ...doc() });
    const first = await f.service.cancel(context(), sale.id, { reason: 'Cliente desistiu' });
    const again = await f.service.cancel(context(), sale.id, { reason: 'Repetição após timeout' });
    expect(again).toMatchObject({ id: sale.id, status: 'cancelada' });
    expect(again.updatedAt).toBe(first.updatedAt);
    expect(f.receivables.calls.filter((call) => call.method === 'cancelForSale')).toHaveLength(1);
    expect(f.commissions.cancelled).toEqual([sale.id]);
    expect(events.filter((event) => event.action === 'sales.sale.cancel')).toHaveLength(1);
  });

  it('pedido: cancelar de novo devolve o pedido já cancelado', async () => {
    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix6-ped-canc', ...doc() });
    await f.service.cancel(context(), order.id, { reason: 'Sem estoque' });
    expect(await f.service.cancel(context(), order.id, { reason: 'De novo' })).toMatchObject({ id: order.id, status: 'cancelado' });
    expect(events.filter((event) => event.action === 'sales.order.cancel')).toHaveLength(1);
  });

  it('orçamento continua sem cancelamento (409)', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix6-orc-canc', ...doc() });
    expect(await errorOf(f.service.cancel(context(), quote.id, { reason: 'x' }))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
  });
});

describe('F2-FIX6: origem não fica presa quando o destino é cancelado', () => {
  it('orçamento convertido cuja venda foi cancelada converte de novo (nova venda); a mesma conversão repetida devolve a nova', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix6-orc-reconv', ...doc() });
    const firstSale = await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-1' });
    await f.service.cancel(context(), firstSale.id, { reason: 'Errado' });
    const secondSale = await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-2' });
    expect(secondSale.id).not.toBe(firstSale.id);
    expect(secondSale).toMatchObject({ kind: 'venda', status: 'confirmada', sourceDocumentId: quote.id });
    expect((await f.service.get(scope, quote.id))?.status).toBe('convertido');
    expect((await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-3' })).id).toBe(secondSale.id);
    expect(f.receivables.creates()).toBe(2);
    expect(events.some((event) => event.action === 'sales.quote.reconvert')).toBe(true);
  });

  it('orçamento convertido em pedido ATIVO não vira venda direta (409); com o pedido cancelado, vira', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix6-orc-ped', ...doc() });
    const order = await f.service.convert(context(), quote.id, { to: 'pedido', idempotencyKey: 'fix6-conv-ped' });
    expect(await errorOf(f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-venda' }))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
    await f.service.cancel(context(), order.id, { reason: 'Refazer' });
    expect(await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-venda-2' })).toMatchObject({ kind: 'venda', status: 'confirmada' });
  });

  it('pedido faturado cuja venda foi cancelada fatura de novo (nova venda)', async () => {
    const order = await f.service.create(context(), { kind: 'pedido', idempotencyKey: 'fix6-ped-refat', ...doc() });
    const firstSale = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'fix6-fat-1' });
    await f.service.cancel(context(), firstSale.id, { reason: 'Errado' });
    const secondSale = await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'fix6-fat-2' });
    expect(secondSale.id).not.toBe(firstSale.id);
    expect(secondSale).toMatchObject({ kind: 'venda', status: 'confirmada', sourceDocumentId: order.id });
    expect((await f.service.get(scope, order.id))?.status).toBe('faturado');
    expect((await f.service.invoiceOrder(context(), order.id, { idempotencyKey: 'fix6-fat-3' })).id).toBe(secondSale.id);
  });
});

describe('F2-FIX6: editar documento travado', () => {
  it('venda confirmada: campo fora da lista → 409 SALE_LOCKED, mesmo junto com observação; nada muda', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-edit', ...doc() });
    const error = await errorOf(f.service.update(context(), sale.id, { notes: 'ok', items: [{ itemId: f.item.id, quantity: '9' }] }));
    expect(error).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
    expect((await f.service.get(scope, sale.id))?.notes).toBeUndefined();
  });

  it('venda confirmada: o vendedor não muda (F2-FIX16: 409 SALE_LOCKED, inexistente ou válido)', async () => {
    const sale = await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-vend', ...doc() });
    expect(await errorOf(f.service.update(context(), sale.id, { salespersonId: '00000000-0000-4000-8000-000000000099' }))).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
    expect(await errorOf(f.service.update(context(), sale.id, { salespersonId: f.vendedor.id }))).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
  });

  it('orçamento convertido não aceita nem observação: 409 SALE_LOCKED', async () => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: 'fix6-orc-lock', ...doc() });
    await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: 'fix6-conv-lock' });
    expect(await errorOf(f.service.update(context(), quote.id, { notes: 'mudar' }))).toMatchObject({ statusCode: 409, code: 'SALE_LOCKED' });
  });
});

describe('F2-FIX6: status do orçamento não sai de convertido', () => {
  it.each(['enviado', 'aprovado', 'recusado'] as const)('convertido → %s: 409 e nada muda', async (status) => {
    const quote = await f.service.create(context(), { kind: 'orcamento', idempotencyKey: `fix6-orc-st-${status}`, ...doc() });
    await f.service.convert(context(), quote.id, { to: 'venda', idempotencyKey: `fix6-conv-st-${status}` });
    expect(await errorOf(f.service.setQuoteStatus(context(), quote.id, status))).toMatchObject({ statusCode: 409, code: 'SALES_INVALID_TRANSITION' });
    expect((await f.service.get(scope, quote.id))?.status).toBe('convertido');
  });
});

describe('F2-FIX6: limite de crédito na transação da venda', () => {
  it('o valor em aberto é lido com a transação da venda (porta recebe tx)', async () => {
    const seen: unknown[] = [];
    const original = f.receivables.openAmountForParty.bind(f.receivables);
    f.receivables.openAmountForParty = async (s, partyId, tx?: unknown) => { seen.push(tx); return original(s, partyId); };
    await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-lim-1', ...doc({ partyId: f.comLimite.id }) });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeDefined();
  });

  it('a segunda venda que passa do limite é recusada (409) e nada dela fica gravado', async () => {
    await f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-lim-2', ...doc({ partyId: f.comLimite.id }) });
    const error = await errorOf(f.service.create(context(), { kind: 'venda', idempotencyKey: 'fix6-venda-lim-3', ...doc({ partyId: f.comLimite.id }) }));
    expect(error).toMatchObject({ statusCode: 409, code: 'CREDIT_LIMIT_EXCEEDED', details: { openCents: 20000, limitCents: 30000 } });
    expect(f.receivables.creates()).toBe(1);
  });
});
