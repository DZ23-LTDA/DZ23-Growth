import { beforeEach, describe, expect, it } from 'vitest';

import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { ServiceOrderBillingError } from '../api/src/service-orders/billing/index.js';
import { ServiceOrderError } from '../api/src/service-orders/index.js';
import { createFaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { FaturamentoMemoria } from './helpers/service-order-faturamento-memoria.js';

/*
 * FIX-O10C (revisão 1B-M-01): peça devolvida ao estoque DEPOIS de concluir a OS não é cobrada. O faturamento cobra a
 * quantidade LÍQUIDA consumida (consumo − devolução) e a venda (de onde a nota sai) nasce com ela.
 *
 * Valores fechados à mão:
 *   peça 2,000 × R$ 25,00 − R$ 5,00 = 4500; serviço 1,000 × R$ 150,00 = 15000 → OS = 19500.
 *   Devolve 1,000 da peça → líquida 1,000: bruto 2500; desconto proporcional 500 × 1/2 = 250 → 2250. Venda = 17250.
 *   Devolve as 2,000 → a peça sai da venda: venda = 15000.
 */
const scope = { tenantId: 'inquilino-o10c', companyId: 'empresa-o10c' };
let env: FaturamentoMemoria;
let seq = 0;
const key = (label: string) => `chave-o10c-fatura-${label}-${String(++seq).padStart(4, '0')}`;

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; status?: number }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError || error instanceof ServiceOrderBillingError || error instanceof InventoryLedgerError) return { code: error.code, status: error.statusCode };
    throw error;
  }
  return { code: 'NO_ERROR' };
}

let customer = '';
let piece = '';
let service = '';

const items = (): ServiceOrderItemInput[] => [
  { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 2000, unitPriceCents: 2500, discountCents: 500, locationId: env.location },
  { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
];

async function concludedOrder() {
  const ctx = env.ctx();
  const { order } = await env.module.orders.open(ctx, { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items: items() }, key('abrir'));
  env.linkOrder(order);
  await env.module.orders.transition(ctx, order.id, 'em_execucao');
  await env.module.orders.transition(ctx, order.id, 'aguardando_aceite');
  return (await env.module.orders.transition(ctx, order.id, 'concluida')).order;
}

const returnPiece = (orderId: string, itemId: string, qtyMilli: number) =>
  env.execution.parts.returnPart(env.ctx(), orderId, { itemId, qtyMilli, reason: 'Sobrou na caixa SINTETICO', idempotencyKey: key('devolver') }, true);

describe('FIX-O10C 1B-M-01: peça devolvida depois da conclusão não é faturada', () => {
  beforeEach(async () => {
    env = await createFaturamentoMemoria(scope);
    customer = await env.customer();
    piece = await env.catalogItem('produto', 'Rolamento', 2500);
    await env.seedStock({ productId: piece, locationId: env.location, qtyMilli: 10_000, valueCents: 10_000 });
    service = await env.catalogItem('servico', 'Hora técnica', 12_000);
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
  });

  it('devolução parcial: prévia e venda com a quantidade líquida (consumo − devolução) e desconto proporcional', async () => {
    const order = await concludedOrder();
    expect(order.totalCents).toBe(19_500);
    const pieceItem = order.items.find((item) => item.kind === 'peca')!;
    await returnPiece(order.id, pieceItem.id, 1000);

    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.lines.map((line) => [line.kind, line.quantity, line.qtyMilli, line.returnedQtyMilli, line.unitPriceCents, line.discountCents, line.totalCents])).toEqual([
      ['peca', '1', 1000, 1000, 2500, 250, 2250],
      ['servico', '1', 1000, 0, 15_000, 0, 15_000],
    ]);
    expect(preview.totalCents).toBe(17_250);
    expect(preview.serviceOrderTotalCents).toBe(19_500);
    expect(preview.installments.reduce((sum, installment) => sum + installment.amountCents, 0)).toBe(17_250);

    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    const sale = (await env.sales.get(scope, result.sale.id))!;
    // A venda (e a nota que sai dela) tem 1 un. da peça, não 2.
    expect(sale.items.map((line) => [line.itemId, line.quantity, line.unitPriceCents, line.discountCents ?? 0, line.lineTotalCents])).toEqual([
      [piece, '1', 2500, 250, 2250], [service, '1', 15_000, 0, 15_000],
    ]);
    expect(sale.totals.totalCents).toBe(17_250);
    expect(result.sale.totalCents).toBe(17_250);
    expect(result.order.status).toBe('faturada');
  });

  it('peça devolvida inteira sai da venda; OS só com serviço fatura o serviço', async () => {
    const order = await concludedOrder();
    const pieceItem = order.items.find((item) => item.kind === 'peca')!;
    await returnPiece(order.id, pieceItem.id, 2000);
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.lines.map((line) => line.kind)).toEqual(['servico']);
    expect(preview.totalCents).toBe(15_000);
    expect(preview.productFiscalOperation).toBeNull();
    const result = await env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    const sale = (await env.sales.get(scope, result.sale.id))!;
    expect(sale.items.map((line) => [line.itemId, line.quantity])).toEqual([[service, '1']]);
    expect(sale.totals.totalCents).toBe(15_000);
  });

  it('devolução depois da prévia: o faturar recusa a prévia velha (409 SERVICE_ORDER_PREVIEW_STALE) e nada é faturado', async () => {
    const order = await concludedOrder();
    const before = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(before.totalCents).toBe(19_500);
    await returnPiece(order.id, order.items.find((item) => item.kind === 'peca')!.id, 1000);
    expect(await errorOf(env.billing.bill(env.ctx('financeiro-1'), order.id, { previewHash: before.previewHash, idempotencyKey: key('faturar') })))
      .toEqual({ code: 'SERVICE_ORDER_PREVIEW_STALE', status: 409 });
    expect((await env.sales.list(scope, { kind: 'venda' })).total).toBe(0);
  });

  it('sem devolução nada muda: a venda tem a quantidade e o total da OS', async () => {
    const order = await concludedOrder();
    const preview = await env.billing.preview(env.ctx('financeiro-1'), order.id);
    expect(preview.lines.map((line) => [line.quantity, line.returnedQtyMilli, line.totalCents])).toEqual([['2', 0, 4500], ['1', 0, 15_000]]);
    expect(preview.totalCents).toBe(19_500);
    expect(preview.serviceOrderTotalCents).toBe(19_500);
  });
});
