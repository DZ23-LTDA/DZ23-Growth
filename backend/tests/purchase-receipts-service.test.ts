import { describe, expect, it, vi } from 'vitest';

import { AccessDeniedError } from '../api/src/access-control/require-access.js';
import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { PURCHASE_RECEIPT_ERRORS, PurchaseReceiptError } from '../api/src/purchases/receipts/receipt.errors.js';
import { BUYER_APPROVER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { RP, STOCKKEEPER, lineFrom, newKey, receiptFixture } from './helpers/purchase-receipt-fixtures.js';

import type { PurchaseOrderInput } from '../api/src/purchases/purchases.types.js';
import type { ConfirmedReceipt, ReceiptPayablePort } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * F5-C2 — serviço do recebimento (conferência e entrada no estoque com custo) sobre o razão e as compras em memória
 * (mesmas regras de escrita). A prova no Postgres real (travas T1→T6, duas conexões, índices únicos, gatilhos) está em
 * f5-recebimentos.integration.test.ts. Dados SINTETICOS.
 */
const PORTUGUESE_FORBIDDEN = /\b(the|is|was|not|already|required|invalid)\b/iu;

/** Pedido: 10,000 UN de Parafuso a R$ 12,00 + frete de R$ 10,00 no cabeçalho. */
const order10 = (over: Partial<PurchaseOrderInput> = {}): PurchaseOrderInput => ({
  supplierPartyId: P.supplierA, locationId: P.location, freightCents: 1000,
  lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }], ...over,
});

async function errorOf(work: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown>; message: string } | null> {
  return work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; details?: Record<string, unknown>; message: string });
}

describe('F5-C2: recebimento total e parcial com custo rateado (ADR-0007 §2.3, §2.9)', () => {
  it('recebimento total entra no estoque com o custo rateado e o pedido fica recebido', async () => {
    const f = receiptFixture();
    await f.stockIn(P.productA, 10_000, 10_000); // saldo 10,000 a R$ 10,00 (R$ 100,00)
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    // O frete do pedido vem sugerido no cabeçalho do recebimento (primeiro recebimento do pedido).
    expect(receipt).toMatchObject({ status: 'rascunho', header: { freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 0 }, version: 1 });
    const conferred = await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], receipt.version);
    // 10,000 × R$ 12,00 = 12000 + frete 1000 = 13000 (nenhum centavo some).
    expect(conferred).toMatchObject({ status: 'em_conferencia', goodsCents: 12_000, totalCostCents: 13_000, divergences: [] });
    expect(conferred.lines[0]).toMatchObject({ stockQtyMilli: 10_000, productCents: 12_000, costCents: 13_000 });
    const preview = await f.receipts.preview(who, receipt.id);
    // Custo médio estimado: (10000 + 13000) / 20,000 = R$ 11,50.
    expect(preview.stockEffects).toEqual([{ lineId: conferred.lines[0]!.id, productId: P.productA, qtyMilli: 10_000, valueCents: 13_000, estimatedAverageCost: '11.5000' }]);
    const result = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(result).toMatchObject({ replayed: false, orderStatus: 'recebido', receipt: { status: 'confirmado', confirmedBy: 'estoquista-1' } });
    expect(result.movements).toEqual([expect.objectContaining({ productId: P.productA, qtyMilli: 10_000, valueCents: 13_000, companyQtyMilli: 20_000, companyValueCents: 23_000, averageUnitCost: '11.5000' })]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 20_000, valueCents: 23_000 });
    const movement = f.ledgerRepository.movements(PURCHASE_SCOPE).at(-1)!;
    expect(movement).toMatchObject({ kind: 'purchase_receipt', valueCents: 13_000, effectKey: `purchase-receipt:${receipt.id}:${conferred.lines[0]!.id}`, locationId: P.location });
    expect(result.receipt.lines[0]!.stockMovementId).toBe(movement.id);
    const after = await f.orders.get(f.ctx('comprador-1'), order.id);
    expect(after).toMatchObject({ status: 'recebido', version: order.version + 1 });
    expect(after.lines[0]!.receivedQtyMilli).toBe(10_000);
    expect(f.backend.purchases.orders.eventsOf(order.id).map((event) => [event.kind, event.toStatus])).toContainEqual(['recebimento', 'recebido']);
    expect(f.events.map((event) => event.action)).toEqual(expect.arrayContaining(['purchases.receipt.create', 'purchases.receipt.lines', 'purchases.receipt.confirm']));
  });

  it('recebimento parcial deixa o pedido parcialmente_recebido com o saldo em aberto', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10({ freightCents: 0 }));
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const first = (await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    const conferred = await f.receipts.setLines(who, first.id, [lineFrom(order.lines[0]!, 4_000)], 1);
    // A menos é informativa: registrada, sem aceite.
    expect(conferred.divergences).toEqual([expect.objectContaining({ kind: 'quantidade_a_menos', expected: '10.000', received: '4.000', blocking: false })]);
    const preview = await f.receipts.preview(who, first.id);
    expect(preview.pendingDivergenceIds).toEqual([]);
    const result = await f.receipts.confirm(who, first.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(result.orderStatus).toBe('parcialmente_recebido');
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(4_000);
    // O saldo em aberto (6,000) entra num segundo recebimento e o pedido fica recebido.
    const second = (await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    const rest = await f.receipts.setLines(who, second.id, [lineFrom(order.lines[0]!, 6_000)], 1);
    expect(rest.divergences).toEqual([]);
    const preview2 = await f.receipts.preview(who, second.id);
    const done = await f.receipts.confirm(who, second.id, { previewHash: preview2.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(done.orderStatus).toBe('recebido');
    const after = await f.orders.get(f.ctx('comprador-1'), order.id);
    expect([after.status, after.lines[0]!.receivedQtyMilli]).toEqual(['recebido', 10_000]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 10_000, valueCents: 12_000 });
  });

  it('o frete sugerido no segundo recebimento é só o que os confirmados ainda não levaram', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10({ freightCents: 1000, insuranceCents: 300, discountCents: 200 }));
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const first = (await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    await f.receipts.setLines(who, first.id, [lineFrom(order.lines[0]!, 4_000)], 1, { freightCents: 600, insuranceCents: 300, otherCents: 0, discountCents: 200 });
    const preview = await f.receipts.preview(who, first.id);
    await f.receipts.confirm(who, first.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    const second = (await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    expect(second.header).toEqual({ freightCents: 400, insuranceCents: 0, otherCents: 0, discountCents: 0 });
  });

  it('a soma dos custos rateados é exata: frete, seguro, outras e desconto do cabeçalho entre três linhas', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({
      supplierPartyId: P.supplierA, locationId: P.location,
      lines: [
        { productId: P.productA, qtyMilli: 3_000, unitPriceCents: 333 }, // 999
        { productId: P.productB, qtyMilli: 1_500, unitPriceCents: 3333 }, // 4999,5 → 5000 (par)
        { productId: P.productC, qtyMilli: 1_000, unitPriceCents: 1, discountCents: 0 }, // 1
      ],
    });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const header = { freightCents: 1000, insuranceCents: 1, otherCents: 7, discountCents: 500 };
    const conferred = await f.receipts.setLines(who, receipt.id, order.lines.map((line) => lineFrom(line, line.qtyMilli, line.lineNo === 1 ? { ipiCents: 50, icmsStCents: 25, discountCents: 9 } : {})), 1, header);
    const productTotal = 999 + 5000 + 1;
    expect(conferred.goodsCents).toBe(productTotal);
    // custo = produto − desconto da linha + IPI + ST + (frete + seguro + outras − desconto do cabeçalho), sem perder centavo.
    expect(conferred.totalCostCents).toBe(productTotal - 9 + 50 + 25 + 1000 + 1 + 7 - 500);
    expect(conferred.lines.reduce((sum, line) => sum + line.costCents, 0)).toBe(conferred.totalCostCents);
    const preview = await f.receipts.preview(who, receipt.id);
    await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    const entered = f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_receipt').reduce((sum, row) => sum + row.valueCents, 0);
    expect(entered).toBe(conferred.totalCostCents);
  });

  it('CX com 12: 2 caixas entram como 24,000 UN e o custo unitário divide por 12', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({
      supplierPartyId: P.supplierA, locationId: P.location,
      lines: [{ productId: P.productC, qtyMilli: 2_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 }],
    });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const conferred = await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 2_000)], 1);
    expect(conferred.lines[0]).toMatchObject({ qtyMilli: 2_000, purchaseUnit: 'CX', stockQtyMilli: 24_000, productCents: 12_000, costCents: 12_000 });
    const preview = await f.receipts.preview(who, receipt.id);
    expect(preview.stockEffects[0]).toMatchObject({ qtyMilli: 24_000, valueCents: 12_000, estimatedAverageCost: '5.0000' });
    const result = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(result.movements[0]).toMatchObject({ qtyMilli: 24_000, valueCents: 12_000, averageUnitCost: '5.0000' });
    // O pedido recebe na unidade de compra (2,000 CX).
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(2_000);
  });
});

describe('F5-C2: conferência e divergências (purchases.approve aceita)', () => {
  it('quantidade a mais sem aceite → 409 PURCHASE_DIVERGENCE_NOT_ACCEPTED com a lista; nada entra', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10({ freightCents: 0 }));
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const conferred = await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 12_000)], 1);
    const excess = conferred.divergences.find((item) => item.kind === 'quantidade_a_mais')!;
    expect(excess).toMatchObject({ expected: '10.000', received: '12.000', blocking: true, acceptedAt: null });
    const preview = await f.receipts.preview(who, receipt.id);
    expect(preview.pendingDivergenceIds).toEqual([excess.id]);
    expect(preview.canAcceptDivergences).toBe(false);
    const refused = await errorOf(f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] }));
    expect(refused).toMatchObject({ code: 'PURCHASE_DIVERGENCE_NOT_ACCEPTED', statusCode: 409 });
    expect(refused!.details).toMatchObject({ divergences: [expect.objectContaining({ id: excess.id, kind: 'quantidade_a_mais' })] });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(0);
  });

  it('estoquista confirma sem divergência; com divergência precisa de quem aprova (403 ao aceitar; quem aprova aceita e fica registrado)', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10({ freightCents: 0 }));
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(keeper, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    // Preço diferente do pedido (R$ 12,50 em vez de R$ 12,00) e quantidade a mais.
    const conferred = await f.receipts.setLines(keeper, receipt.id, [lineFrom(order.lines[0]!, 11_000, { unitPriceCents: 1250 })], 1);
    expect(conferred.divergences.map((item) => [item.kind, item.expected, item.received, item.blocking]).sort()).toEqual([
      ['preco_diferente', '1200', '1250', true], ['quantidade_a_mais', '10.000', '11.000', true],
    ]);
    const ids = conferred.divergences.map((item) => item.id);
    const preview = await f.receipts.preview(keeper, receipt.id);
    const denied = await errorOf(f.receipts.confirm(keeper, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: ids }));
    expect(denied).toBeInstanceOf(AccessDeniedError);
    expect(denied).toMatchObject({ code: 'ACCESS_ACTION_DENIED' });
    // Quem aprova aceita só uma: a outra continua pendente → 409 com a que falta.
    const approver = f.ctx('aprovador-1', BUYER_APPROVER);
    const partial = await errorOf(f.receipts.confirm(approver, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [ids[0]!] }));
    expect(partial).toMatchObject({ code: 'PURCHASE_DIVERGENCE_NOT_ACCEPTED' });
    expect((partial!.details as { divergences: Array<{ id: string }> }).divergences.map((item) => item.id)).toEqual([ids[1]]);
    const done = await f.receipts.confirm(approver, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: ids });
    expect(done.receipt.divergences.every((item) => item.acceptedBy === 'aprovador-1' && item.acceptedAt !== null)).toBe(true);
    // 11,000 × R$ 12,50 = 13750 entra; o pedido passou do pedido com aceite (11,000 de 10,000) e fica recebido.
    expect(done.movements[0]).toMatchObject({ qtyMilli: 11_000, valueCents: 13_750 });
    expect(done.orderStatus).toBe('recebido');
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(11_000);
    expect(f.events.map((event) => event.action)).toContain('purchases.receipt.divergence.accept');
    // A conferência fica registrada depois do confirm.
    expect((await f.receipts.get(keeper, receipt.id)).divergences).toHaveLength(2);
  });

  it('aceite de divergência informativa ou de outra conferência → 422', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10({ freightCents: 0 }));
    const who = f.ctx('aprovador-1', BUYER_APPROVER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const conferred = await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 5_000)], 1);
    const preview = await f.receipts.preview(who, receipt.id);
    const informative = conferred.divergences[0]!.id;
    for (const ids of [[informative], ['00000000-0000-4000-8000-0000000000aa']]) {
      expect(await errorOf(f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: ids })))
        .toMatchObject({ code: 'PURCHASE_RECEIPT_DIVERGENCE_INVALID', statusCode: 422 });
    }
  });

  it('recebimento sem pedido: todo item é "não pedido" e precisa de aceite', async () => {
    const f = receiptFixture();
    const who = f.ctx('aprovador-1', BUYER_APPROVER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    expect(receipt.header).toEqual({ freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 });
    const conferred = await f.receipts.setLines(who, receipt.id, [{
      orderLineId: null, productId: P.productB, qtyMilli: 2_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0, ipiCents: 0, icmsStCents: 0,
    }], 1);
    expect(conferred.divergences).toEqual([expect.objectContaining({ kind: 'item_nao_pedido', expected: '0.000', received: '2.000', blocking: true })]);
    const preview = await f.receipts.preview(who, receipt.id);
    const result = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(result).toMatchObject({ orderStatus: null, movements: [expect.objectContaining({ qtyMilli: 2_000, valueCents: 1_000 })] });
  });

  it('item do pedido com outro produto, outra unidade ou de outro pedido → 422 PURCHASE_RECEIPT_LINE_INVALID', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const other = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    for (const line of [
      lineFrom(order.lines[0]!, 1_000, { productId: P.productB }),
      lineFrom(order.lines[0]!, 1_000, { purchaseUnit: 'CX' }),
      lineFrom(order.lines[0]!, 1_000, { conversionFactor4: 20_000 }),
      lineFrom(other.lines[0]!, 1_000),
    ]) {
      expect(await errorOf(f.receipts.setLines(who, receipt.id, [line], 1))).toMatchObject({ code: 'PURCHASE_RECEIPT_LINE_INVALID', statusCode: 422 });
    }
  });
});

describe('F5-C2: idempotência, prévia e concorrência (em memória)', () => {
  it('recebimento confirmado duas vezes entra uma vez (mesma chave = replayed; outra chave = 409; mesma chave e outro corpo = 409)', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const preview = await f.receipts.preview(who, receipt.id);
    const key = newKey('conf');
    const input = { previewHash: preview.previewHash, idempotencyKey: key, acceptedDivergenceIds: [] };
    const [first, second] = await Promise.all([f.receipts.confirm(who, receipt.id, input), f.receipts.confirm(who, receipt.id, input)]);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    expect(second.receipt.id).toBe(first.receipt.id);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE).filter((row) => row.kind === 'purchase_receipt')).toHaveLength(1);
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(10_000);
    expect(await errorOf(f.receipts.confirm(who, receipt.id, { ...input, idempotencyKey: newKey('outra') }))).toMatchObject({ code: 'PURCHASE_RECEIPT_STATUS_INVALID' });
    expect(await errorOf(f.receipts.confirm(who, receipt.id, { ...input, previewHash: 'f'.repeat(64) }))).toMatchObject({ code: 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT' });
  });

  it('início idempotente: mesma chave e corpo → o mesmo recebimento; outro corpo → 409', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const key = newKey('rec');
    const first = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, key);
    const again = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, key);
    expect([again.replayed, again.receipt.id]).toEqual([true, first.receipt.id]);
    expect(await errorOf(f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.unitLocation }, key)))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    // A chave é de quem envia: outra pessoa com a mesma chave cria outro.
    const other = await f.receipts.start(f.ctx('estoquista-2', STOCKKEEPER), { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, key);
    expect(other.receipt.id).not.toBe(first.receipt.id);
  });

  it('preview velho → 409 PURCHASE_RECEIPT_PREVIEW_STALE; versão velha no setLines → 409', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const old = await f.receipts.preview(who, receipt.id);
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 9_000)], 2);
    expect(await errorOf(f.receipts.confirm(who, receipt.id, { previewHash: old.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_PREVIEW_STALE', statusCode: 409 });
    expect(await errorOf(f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 8_000)], 2))).toMatchObject({ code: 'PURCHASE_RECEIPT_CONCURRENT_UPDATE' });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
  });

  it('venda no meio não invalida a prévia; o custo médio é estimado e a confirmação devolve o real', async () => {
    const f = receiptFixture();
    await f.stockIn(P.productA, 10_000, 10_000);
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const preview = await f.receipts.preview(who, receipt.id);
    expect(preview.stockEffects[0]!.estimatedAverageCost).toBe('11.5000');
    await f.sale(P.productA, 5_000); // sai 5,000 a R$ 10,00 → fica 5,000 / 5000
    const again = await f.receipts.preview(who, receipt.id);
    expect(again.previewHash).toBe(preview.previewHash);
    expect(again.stockEffects[0]!.estimatedAverageCost).toBe('12.0000');
    const result = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    // Real: (5000 + 13000) / 15,000 = R$ 12,00.
    expect(result.movements[0]).toMatchObject({ companyQtyMilli: 15_000, companyValueCents: 18_000, averageUnitCost: '12.0000' });
  });

  it('dois recebimentos do mesmo pedido em ordem inversa: um entra, o outro passaria do pedido → 409 PURCHASE_RECEIPT_ORDER_CHANGED', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({
      supplierPartyId: P.supplierA, locationId: P.location,
      lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 100 }, { productId: P.productB, qtyMilli: 10_000, unitPriceCents: 100 }],
    });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const [a, b] = await Promise.all([1, 2].map(async () => (await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt));
    await f.receipts.setLines(who, a!.id, [lineFrom(order.lines[0]!, 6_000), lineFrom(order.lines[1]!, 6_000)], 1);
    await f.receipts.setLines(who, b!.id, [lineFrom(order.lines[1]!, 6_000), lineFrom(order.lines[0]!, 6_000)], 1);
    const [pa, pb] = await Promise.all([f.receipts.preview(who, a!.id), f.receipts.preview(who, b!.id)]);
    const results = await Promise.allSettled([
      f.receipts.confirm(who, a!.id, { previewHash: pa.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] }),
      f.receipts.confirm(who, b!.id, { previewHash: pb.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] }),
    ]);
    expect(results.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    const rejected = results.find((item) => item.status === 'rejected') as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ code: 'PURCHASE_RECEIPT_ORDER_CHANGED' });
    const after = await f.orders.get(f.ctx('comprador-1'), order.id);
    expect(after.lines.map((line) => line.receivedQtyMilli)).toEqual([6_000, 6_000]);
    expect(f.ledgerRepository.companyRow(PURCHASE_SCOPE, P.productA)).toMatchObject({ qtyMilli: 6_000 });
  });
});

describe('F5-C2: lote e validade (newLot pelo razão)', () => {
  it('lote obrigatório para produto com lote; validade obrigatória; lote em produto sem lote → 422', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location,
      lines: [{ productId: RP.lotProduct, qtyMilli: 10_000, unitPriceCents: 500 }, { productId: P.productA, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    expect(await errorOf(f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 5_000)], 1))).toMatchObject({ code: 'PURCHASE_RECEIPT_LOT_REQUIRED', statusCode: 422 });
    expect(await errorOf(f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 5_000, { lot: { code: 'L-01' } })], 1)))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED' });
    expect(await errorOf(f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[1]!, 1_000, { lot: { code: 'X-01', expiresOn: '2027-12-31' } })], 1)))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_LOT_NOT_TRACKED' });
  });

  it('recebimento cria o lote pelo newLot e o segundo recebimento reaproveita o mesmo lote', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: RP.lotProduct, qtyMilli: 10_000, unitPriceCents: 500 }] });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const lotIds: Array<string | null> = [];
    for (const qty of [4_000, 6_000]) {
      const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
      await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, qty, { lot: { code: 'l-01', expiresOn: '2027-06-30', manufacturedOn: '2027-01-02' } })], 1);
      const preview = await f.receipts.preview(who, receipt.id);
      const result = await f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
      lotIds.push(result.movements[0]!.lotId);
    }
    expect(lotIds[0]).toEqual(expect.any(String));
    expect(lotIds[1]).toBe(lotIds[0]);
    expect(f.ledgerRepository.balanceRows(PURCHASE_SCOPE).find((row) => row.productId === RP.lotProduct)).toMatchObject({ lotId: lotIds[0], onHandMilli: 10_000 });
  });

  it('mesmo código de lote com outra validade → 409 do razão e nada entra', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: RP.lotProduct, qtyMilli: 10_000, unitPriceCents: 500 }] });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const confirm = async (expiresOn: string) => {
      const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
      await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 1_000, { lot: { code: 'L-02', expiresOn } })], 1);
      const preview = await f.receipts.preview(who, receipt.id);
      return f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    };
    await confirm('2027-06-30');
    const refused = await errorOf(confirm('2027-07-31'));
    expect(refused).toBeInstanceOf(InventoryLedgerError);
    expect(refused).toMatchObject({ code: 'INVENTORY_LOT_CONFLICT' });
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(1_000);
  });
});

describe('F5-C2: alcance (404 igual ao inexistente antes de qualquer erro de estado)', () => {
  it('pedido de outra empresa, de unidade fora do alcance ou de outro dono com "só os seus" → 404 PURCHASE_ORDER_NOT_FOUND', async () => {
    const f = receiptFixture();
    const otherCompany = await f.approvedOrder({ ...order10(), supplierPartyId: P.otherCompanySupplier, locationId: P.otherCompanyLocation,
      lines: [{ productId: RP.otherProduct, qtyMilli: 10_000, unitPriceCents: 1200 }] }, PURCHASE_OTHER_SCOPE);
    const hiddenUnit = await f.approvedOrder({ ...order10(), locationId: RP.hiddenLocation }, PURCHASE_SCOPE, [RP.hiddenUnit]);
    // Pedido em RASCUNHO de unidade fora do alcance: o 404 vem antes do "não recebível".
    const draft = (await f.orders.create(f.ctx('comprador-1', BUYER_APPROVER, { businessUnitIds: [RP.hiddenUnit] }), { ...order10(), locationId: RP.hiddenLocation }, newKey('pedido'))).order;
    const who = f.ctx('estoquista-1', STOCKKEEPER, { businessUnitIds: [P.unit] });
    for (const orderId of [otherCompany.id, hiddenUnit.id, draft.id, '00000000-0000-4000-8000-000000000999']) {
      const error = await errorOf(f.receipts.start(who, { purchaseOrderId: orderId, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec')));
      expect(error, orderId).toBeInstanceOf(PurchaseError);
      expect(error, orderId).toMatchObject({ code: 'PURCHASE_ORDER_NOT_FOUND', statusCode: 404 });
    }
    const mine = await f.approvedOrder(order10());
    const ownOnly = f.ctx('so-os-seus-1', OWN_ONLY_BUYER);
    expect(await errorOf(f.receipts.start(ownOnly, { purchaseOrderId: mine.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))))
      .toMatchObject({ code: 'PURCHASE_ORDER_NOT_FOUND' });
  });

  it('pedido visível mas não aprovado → 409 PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE; fornecedor diferente → 422', async () => {
    const f = receiptFixture();
    const draft = (await f.orders.create(f.ctx('comprador-1'), order10(), newKey('pedido'))).order;
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    expect(await errorOf(f.receipts.start(who, { purchaseOrderId: draft.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_ORDER_NOT_RECEIVABLE', statusCode: 409 });
    const approved = await f.approvedOrder(order10());
    expect(await errorOf(f.receipts.start(who, { purchaseOrderId: approved.id, supplierPartyId: P.supplierB, locationId: P.location }, newKey('rec'))))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_SUPPLIER_MISMATCH', statusCode: 422 });
    expect(await errorOf(f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: RP.hiddenLocation }, newKey('rec'))))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_LOCATION_INVALID' });
  });

  it('recebimento de outra empresa ou de outro dono com "só os seus" → 404 PURCHASE_RECEIPT_NOT_FOUND em todas as operações', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const owner = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(owner, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const outsiders = [f.ctx('estoquista-1', STOCKKEEPER, { scope: PURCHASE_OTHER_SCOPE }), f.ctx('so-os-seus-1', OWN_ONLY_BUYER)];
    for (const who of outsiders) {
      for (const work of [
        f.receipts.get(who, receipt.id),
        f.receipts.preview(who, receipt.id),
        f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 1_000)], 1),
        f.receipts.confirm(who, receipt.id, { previewHash: 'a'.repeat(64), idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] }),
      ]) {
        expect(await errorOf(work)).toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
      }
    }
    expect((await f.receipts.list(f.ctx('so-os-seus-1', OWN_ONLY_BUYER))).items).toEqual([]);
  });
});

describe('F5-C2: cancelamento, porta de conta a pagar, leitura e mensagens', () => {
  it('cancela rascunho/em conferência com motivo; confirmado não cancela (devolução é da C5)', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('comprador-1', BUYER_APPROVER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const cancelled = await f.receipts.cancel(who, receipt.id, 'Mercadoria não chegou SINTETICO');
    expect(cancelled).toMatchObject({ status: 'cancelado', cancelReason: 'Mercadoria não chegou SINTETICO', cancelledBy: 'comprador-1' });
    const keeper = f.ctx('estoquista-1', STOCKKEEPER);
    // Estoquista (sem delete) não cancela.
    const other = (await f.receipts.start(keeper, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    expect(await errorOf(f.receipts.cancel(keeper, other.id, 'motivo SINTETICO'))).toBeInstanceOf(AccessDeniedError);
    await f.receipts.setLines(keeper, other.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const preview = await f.receipts.preview(keeper, other.id);
    await f.receipts.confirm(keeper, other.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] });
    expect(await errorOf(f.receipts.cancel(who, other.id, 'motivo SINTETICO'))).toMatchObject({ code: 'PURCHASE_RECEIPT_STATUS_INVALID', statusCode: 409 });
    expect(await errorOf(f.receipts.setLines(keeper, other.id, [lineFrom(order.lines[0]!, 1_000)], 3))).toMatchObject({ code: 'PURCHASE_RECEIPT_STATUS_INVALID' });
  });

  it('confirmar sem itens conferidos → 409 PURCHASE_RECEIPT_EMPTY', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    const preview = await f.receipts.preview(who, receipt.id);
    expect(await errorOf(f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_EMPTY' });
  });

  it('sem porta de conta a pagar o confirm não cria título; com a porta, uma conta na mesma operação (e a repetição não chama de novo)', async () => {
    const without = receiptFixture();
    const order1 = await without.approvedOrder(order10());
    const who1 = without.ctx('estoquista-1', STOCKKEEPER);
    const r1 = (await without.receipts.start(who1, { purchaseOrderId: order1.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt;
    await without.receipts.setLines(who1, r1.id, [lineFrom(order1.lines[0]!, 10_000)], 1);
    const p1 = await without.receipts.preview(who1, r1.id);
    expect((await without.receipts.confirm(who1, r1.id, { previewHash: p1.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] })).receipt.payableDocumentId).toBeNull();

    const seen: ConfirmedReceipt[] = [];
    const payable: ReceiptPayablePort<unknown> = { ensurePayable: vi.fn(async (_tx, _ctx, receipt: ConfirmedReceipt) => { seen.push(receipt); return { payableDocumentId: 'e0000000-0000-4000-8000-000000000001', created: true }; }) };
    const f = receiptFixture({ payable });
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const preview = await f.receipts.preview(who, receipt.id);
    const input = { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] };
    const result = await f.receipts.confirm(who, receipt.id, input);
    expect(result.receipt.payableDocumentId).toBe('e0000000-0000-4000-8000-000000000001');
    expect(seen).toEqual([expect.objectContaining({ id: receipt.id, status: 'confirmado', totalCostCents: 13_000, purchaseOrderNumber: order.number,
      paymentTerms: [{ days: 0, percentPpm: 1_000_000 }] })]);
    await f.receipts.confirm(who, receipt.id, input);
    expect(payable.ensurePayable).toHaveBeenCalledTimes(1);
  });

  it('a conta a pagar que falha desfaz o recebimento inteiro (estoque, pedido e recebimento)', async () => {
    const payable: ReceiptPayablePort<unknown> = { ensurePayable: async () => { throw new Error('FALHA_SINTETICA_DA_CONTA'); } };
    const f = receiptFixture({ payable });
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'));
    await f.receipts.setLines(who, receipt.id, [lineFrom(order.lines[0]!, 10_000)], 1);
    const preview = await f.receipts.preview(who, receipt.id);
    await expect(f.receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: newKey('conf'), acceptedDivergenceIds: [] })).rejects.toThrow('FALHA_SINTETICA_DA_CONTA');
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toEqual([]);
    expect((await f.receipts.get(who, receipt.id)).status).toBe('em_conferencia');
    expect((await f.orders.get(f.ctx('comprador-1'), order.id)).lines[0]!.receivedQtyMilli).toBe(0);
  });

  it('lista em ordem estável (mais novos primeiro; mesmo instante → id) e filtra pelo pedido', async () => {
    const f = receiptFixture();
    const order = await f.approvedOrder(order10());
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const created = [];
    for (let index = 0; index < 3; index += 1) created.push((await f.receipts.start(who, { purchaseOrderId: order.id, supplierPartyId: P.supplierA, locationId: P.location }, newKey('rec'))).receipt);
    const listed = await f.receipts.list(who, { purchaseOrderId: order.id });
    expect(listed.total).toBe(3);
    expect(listed.items.map((item) => item.id)).toEqual(created.map((item) => item.id).sort().reverse());
    expect((await f.receipts.list(who, { purchaseOrderId: order.id })).items.map((item) => item.id)).toEqual(listed.items.map((item) => item.id));
  });

  it('mensagens em português (nenhuma palavra da lista)', () => {
    for (const [code, entry] of Object.entries(PURCHASE_RECEIPT_ERRORS)) expect(entry.message, code).not.toMatch(PORTUGUESE_FORBIDDEN);
    expect(new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND').statusCode).toBe(404);
  });
});
