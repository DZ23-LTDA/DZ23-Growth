import { describe, expect, it } from 'vitest';

import { PurchaseReceiptError } from '../api/src/purchases/receipts/receipt.errors.js';
import {
  checkOrderReceiving, computeDivergences, computeReceiptLines, divergenceId, estimateStockEffects, receiptPreviewHash, shapeStockEffects,
} from '../api/src/purchases/receipts/receipt-math.js';

import type { Receipt, ReceiptLine, ReceiptLineInput } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * F5-C2 — contas puras do recebimento: quantidade convertida (multiplyQty), custo de aquisição rateado
 * (allocatePurchaseCosts, A5), divergências da conferência, previewHash (R-F5-04) e a conferência do pedido sob trava (T6).
 * Valores SINTETICOS fechados à mão no comentário de cada caso.
 */
const R = '00000000-0000-4000-8000-0000000000a1';
const OL1 = '11111111-0000-4000-8000-000000000001';
const OL2 = '11111111-0000-4000-8000-000000000002';
const PA = '22222222-0000-4000-8000-00000000000a';
const PB = '22222222-0000-4000-8000-00000000000b';
const ZERO_HEADER = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };

function input(id: string, over: Partial<ReceiptLineInput> = {}): ReceiptLineInput & { id: string } {
  return { id, orderLineId: OL1, productId: PA, qtyMilli: 1_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 100, discountCents: 0, ipiCents: 0, icmsStCents: 0, ...over };
}

function line(id: string, over: Partial<ReceiptLine> = {}): ReceiptLine {
  return {
    id, lineNo: 1, orderLineId: OL1, productId: PA, qtyMilli: 1_000, purchaseUnit: 'UN', conversionFactor4: 10_000, stockQtyMilli: 1_000, unitPriceCents: 100,
    discountCents: 0, ipiCents: 0, icmsStCents: 0, productCents: 100, costCents: 100, lot: null, stockMovementId: null, lotId: null, ...over,
  };
}

function receipt(over: Partial<Receipt> = {}): Receipt {
  return {
    id: R, purchaseOrderId: 'f0000000-0000-4000-8000-000000000001', supplierPartyId: 'f0000000-0000-4000-8000-000000000002', locationId: 'f0000000-0000-4000-8000-000000000003',
    businessUnitId: null, status: 'em_conferencia', source: 'manual', header: ZERO_HEADER, goodsCents: 100, totalCostCents: 100, lines: [line('l1')], divergences: [],
    receivedFiscalDocumentId: null, payableDocumentId: null, version: 2, createdBy: 'u', createdAt: '2027-03-10T12:00:00.000Z', updatedAt: '2027-03-10T12:00:00.000Z',
    updatedBy: 'u', confirmedAt: null, confirmedBy: null, cancelledAt: null, cancelledBy: null, cancelReason: null, ...over,
  };
}

describe('computeReceiptLines — quantidade de estoque e custo de aquisição', () => {
  it('CX com 12: 2,000 CX × R$ 60,00 → 24,000 UN no estoque e custo 12000 (sobre o total da linha)', () => {
    expect(computeReceiptLines([input('l1', { qtyMilli: 2_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 })], ZERO_HEADER))
      .toEqual([{ id: 'l1', stockQtyMilli: 24_000, productCents: 12_000, costCents: 12_000 }]);
  });

  it('produto da linha meio-par (1,500 × R$ 33,33 = 4999,5 → 5000) e rateio exato do cabeçalho pelo líquido', () => {
    // Linhas: 5000 (desc. 0) e 1000 (desc. 100 → líquido 900). Desconto do cabeçalho 590 pelo líquido 5000:900 → 500 + 90.
    // Frete 1001 pelo líquido depois do desconto (4500:810 → 848,305… e 152,694…): maior resto → 848 + 153 = 1001.
    const result = computeReceiptLines([
      input('l1', { qtyMilli: 1_500, unitPriceCents: 3333 }),
      input('l2', { productId: PB, orderLineId: OL2, qtyMilli: 1_000, unitPriceCents: 1000, discountCents: 100, ipiCents: 7, icmsStCents: 3 }),
    ], { freightCents: 1001, insuranceCents: 0, otherCents: 0, discountCents: 590 });
    expect(result.map((item) => item.productCents)).toEqual([5000, 1000]);
    expect(result.reduce((sum, item) => sum + item.costCents, 0)).toBe(5000 + 1000 - 100 + 7 + 3 + 1001 - 590);
    expect(result.map((item) => item.costCents)).toEqual([5000 - 500 + 848, 1000 - 100 - 90 + 7 + 3 + 153]);
  });

  it('desconto maior que o valor → 422 PURCHASE_RECEIPT_COST_INVALID com o campo de quem errou', () => {
    const error = (() => { try { computeReceiptLines([input('l1')], { ...ZERO_HEADER, discountCents: 101 }); return null; } catch (caught) { return caught; } })();
    expect(error).toBeInstanceOf(PurchaseReceiptError);
    expect(error).toMatchObject({ code: 'PURCHASE_RECEIPT_COST_INVALID', statusCode: 422, details: { field: 'header.discountCents' } });
  });
});

describe('computeDivergences — conferência contra o pedido', () => {
  const orderLines = [{ id: OL1, productId: PA, qtyMilli: 10_000, receivedQtyMilli: 4_000, unitPriceCents: 100 }, { id: OL2, productId: PB, qtyMilli: 5_000, receivedQtyMilli: 0, unitPriceCents: 200 }];

  it('a mais (somando duas linhas do mesmo item do pedido, dois lotes), a menos, preço e item não pedido', () => {
    const lines = [
      line('l1', { qtyMilli: 4_000 }), line('l2', { qtyMilli: 3_000 }), // 7,000 > saldo 6,000 → a mais (na primeira linha do item)
      line('l3', { orderLineId: OL2, productId: PB, qtyMilli: 1_000, unitPriceCents: 210 }), // 1,000 < 5,000 → a menos; preço 210 ≠ 200
      line('l4', { orderLineId: null, productId: PB, qtyMilli: 500 }),
    ];
    const result = computeDivergences(R, lines, orderLines);
    expect(result.map((item) => [item.kind, item.lineId, item.expected, item.received, item.blocking])).toEqual([
      ['quantidade_a_mais', 'l1', '6.000', '7.000', true],
      ['quantidade_a_menos', 'l3', '5.000', '1.000', false],
      ['preco_diferente', 'l3', '200', '210', true],
      ['item_nao_pedido', 'l4', '0.000', '0.500', true],
    ]);
    expect(result.every((item) => item.acceptedAt === null && item.acceptedBy === null)).toBe(true);
  });

  it('sem pedido: toda linha é item não pedido; quantidade igual ao saldo não diverge', () => {
    expect(computeDivergences(R, [line('l1')], null).map((item) => item.kind)).toEqual(['item_nao_pedido']);
    expect(computeDivergences(R, [line('l1', { qtyMilli: 6_000 })], orderLines)).toEqual([]);
  });

  it('id determinístico: a mesma conferência dá o mesmo id; outro saldo, outro id', () => {
    const first = computeDivergences(R, [line('l1', { qtyMilli: 7_000 })], orderLines)[0]!;
    expect(computeDivergences(R, [line('l1', { qtyMilli: 7_000 })], orderLines)[0]!.id).toBe(first.id);
    expect(first.id).toBe(divergenceId(R, 'l1', 'quantidade_a_mais', '6.000', '7.000'));
    expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(divergenceId(R, 'l1', 'quantidade_a_mais', '5.000', '7.000')).not.toBe(first.id);
  });
});

describe('checkOrderReceiving — conferência sob a trava do pedido (T6)', () => {
  it('soma por item do pedido; sem excesso passa', () => {
    const result = checkOrderReceiving([line('l1', { qtyMilli: 2_000 }), line('l2', { qtyMilli: 1_000 })], [],
      [{ id: OL1, productId: PA, qtyMilli: 10_000, receivedQtyMilli: 4_000, unitPriceCents: 100 }]);
    expect(result).toEqual({ ok: true, increments: [{ lineId: OL1, qtyMilli: 3_000 }], allReceived: false });
  });

  it('excesso coberto pela divergência aceita com o mesmo saldo passa; se o saldo mudou (outra entrada), recusa', () => {
    const lines = [line('l1', { qtyMilli: 7_000 })];
    const accepted = { id: 'd', kind: 'quantidade_a_mais' as const, lineId: 'l1', expected: '6.000', received: '7.000', blocking: true, acceptedAt: 'x', acceptedBy: 'y' };
    const order = (received: number) => [{ id: OL1, productId: PA, qtyMilli: 10_000, receivedQtyMilli: received, unitPriceCents: 100 }];
    expect(checkOrderReceiving(lines, [accepted], order(4_000))).toEqual({ ok: true, increments: [{ lineId: OL1, qtyMilli: 7_000 }], allReceived: true });
    expect(checkOrderReceiving(lines, [], order(4_000))).toMatchObject({ ok: false });
    expect(checkOrderReceiving(lines, [accepted], order(5_000))).toMatchObject({ ok: false });
    // Sem excesso, mas o pedido já recebeu mais do que se viu na conferência: ainda cabe → passa.
    expect(checkOrderReceiving([line('l1', { qtyMilli: 2_000 })], [], order(8_000))).toMatchObject({ ok: true, allReceived: true });
  });
});

describe('previewHash e custo estimado (R-F5-04, R-F5-08)', () => {
  it('o hash cobre o que a pessoa decide (versão, quantidade, lote, custo informado, divergências) e não o custo médio', () => {
    const base = receipt();
    const hash = receiptPreviewHash(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(receiptPreviewHash(receipt())).toBe(hash);
    expect(receiptPreviewHash(receipt({ version: 3 }))).not.toBe(hash);
    expect(receiptPreviewHash(receipt({ lines: [line('l1', { qtyMilli: 999 })] }))).not.toBe(hash);
    expect(receiptPreviewHash(receipt({ lines: [line('l1', { lot: { code: 'L1', expiresOn: '2027-01-01' } })] }))).not.toBe(hash);
    expect(receiptPreviewHash(receipt({ lines: [line('l1', { costCents: 101 })] }))).not.toBe(hash);
    // A estimativa muda com a posição do estoque; o hash não.
    const before = estimateStockEffects(base.lines, new Map([[PA, { qtyMilli: 10_000, valueCents: 10_000 }]]));
    const after = estimateStockEffects(base.lines, new Map([[PA, { qtyMilli: 5_000, valueCents: 5_000 }]]));
    // (10000 + 100) / 11,000 = 9,1818…; depois de uma venda: (5000 + 100) / 6,000 = 8,50.
    expect(before[0]!.estimatedAverageCost).toBe('9.1818');
    expect(after[0]!.estimatedAverageCost).toBe('8.5000');
    expect(estimateStockEffects([line('l1', { costCents: 1_300, stockQtyMilli: 1_000 })], new Map([[PA, { qtyMilli: 1_000, valueCents: 1_000 }]]))[0]!.estimatedAverageCost).toBe('11.5000');
    expect(receiptPreviewHash(base)).toBe(hash);
  });

  it('duas linhas do mesmo produto acumulam na estimativa', () => {
    const effects = estimateStockEffects([line('l1', { costCents: 1_000 }), line('l2', { costCents: 3_000 })], new Map());
    expect(effects.map((item) => item.estimatedAverageCost)).toEqual(['10.0000', '20.0000']);
  });

  it('quem não pode ver custo recebe só a quantidade', () => {
    const effects = estimateStockEffects([line('l1')], new Map());
    expect(shapeStockEffects(effects, true)[0]).toHaveProperty('valueCents', 100);
    const hidden = shapeStockEffects(effects, false)[0]!;
    expect(hidden).not.toHaveProperty('valueCents');
    expect(hidden).not.toHaveProperty('estimatedAverageCost');
    expect(hidden).toMatchObject({ lineId: 'l1', productId: PA, qtyMilli: 1_000 });
  });
});
