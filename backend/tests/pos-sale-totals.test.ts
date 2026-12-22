import { describe, expect, it } from 'vitest';

import {
  SALE_V2_ERROR_CODES,
  SaleV2Error,
  cancelPreviewHash,
  cashRefundOf,
  checkPayments,
  computeSaleTotals,
  deriveSaleIdempotencyKey,
  legacySaleFingerprint,
  requireCancelReason,
  saleV2Fingerprint,
} from '../api/src/pos/sales-v2/index.js';

import type { PosSaleV2Input } from '../api/src/pos/sales-v2/index.js';

/*
 * F5-D3: contas da venda do PDV v2, puras (ADR-0008 §2.3 e §2.6; ADR-0001): totais em centavos pela NBR 5891, desconto do
 * cabeçalho rateado pelo maior resto, pagamentos − troco = total, troco só do dinheiro e com teto, chave DERIVADA de
 * deviceId + clientSaleId e impressão digital sem o envelope offline.
 */
// FIX-F5-O4 (B6): com letras — `toUpperCase()` muda o texto, então os testes de maiúsculas/minúsculas provam a normalização.
const product = 'abcdef11-1111-4111-8111-1111111111ab';
const other = '22222222-2222-4222-8222-222222222222';
const device = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const cart = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function failure(run: () => unknown): SaleV2Error {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SaleV2Error);
    return error as SaleV2Error;
  }
  throw new Error('esperava erro');
}

const baseInput = (): PosSaleV2Input => ({
  deviceId: device, clientSaleId: cart, terminalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', shiftId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  items: [{ productId: product, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }], discountCents: 0,
  payments: [{ method: 'dinheiro', amountCents: 5000 }], changeCents: 0,
});

describe('F5-D3: totais da venda do PDV v2 em centavos', () => {
  it('totais no servidor em centavos: 1,500 × R$ 33,33 = 5000 (4999,5 → par 5000, NBR 5891)', () => {
    const totals = computeSaleTotals([{ productId: product, qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0 }], 0);
    expect(totals).toMatchObject({ subtotalCents: 5000, discountCents: 0, totalCents: 5000 });
    // Meio-par também para baixo: 0,500 × R$ 0,05 = 2,5 → 2 (par).
    expect(computeSaleTotals([{ productId: product, qtyMilli: 500, unitPriceCents: 5, discountCents: 0 }], 0).totalCents).toBe(2);
  });

  it('desconto da linha e do cabeçalho: o do cabeçalho é rateado pelo maior resto e a soma fecha', () => {
    const totals = computeSaleTotals([
      { productId: product, qtyMilli: 1000, unitPriceCents: 1000, discountCents: 100 },
      { productId: other, qtyMilli: 2000, unitPriceCents: 1000, discountCents: 0 },
    ], 1000);
    expect(totals.lines.map((line) => line.totalCents)).toEqual([900, 2000]);
    expect(totals.subtotalCents).toBe(2900);
    expect(totals.totalCents).toBe(1900);
    expect(totals.lines.map((line) => line.headerDiscountCents).reduce((a, b) => a + b, 0)).toBe(1000);
  });

  it('desconto maior que a linha ou que o subtotal → 422 POS_DISCOUNT_INVALID', () => {
    expect(failure(() => computeSaleTotals([{ productId: product, qtyMilli: 1000, unitPriceCents: 100, discountCents: 101 }], 0)))
      .toMatchObject({ code: 'POS_DISCOUNT_INVALID', statusCode: 422 });
    expect(failure(() => computeSaleTotals([{ productId: product, qtyMilli: 1000, unitPriceCents: 100, discountCents: 0 }], 101)))
      .toMatchObject({ code: 'POS_DISCOUNT_INVALID', statusCode: 422 });
  });

  it('quantidade em milésimos inteiros e valores em centavos inteiros (nada de float)', () => {
    for (const items of [
      [{ productId: product, qtyMilli: 1.5, unitPriceCents: 100, discountCents: 0 }],
      [{ productId: product, qtyMilli: 0, unitPriceCents: 100, discountCents: 0 }],
      [{ productId: product, qtyMilli: 1000, unitPriceCents: 10.5, discountCents: 0 }],
      [{ productId: 'nao-e-uuid', qtyMilli: 1000, unitPriceCents: 100, discountCents: 0 }],
    ]) {
      expect(failure(() => computeSaleTotals(items, 0))).toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422 });
    }
  });
});

describe('F5-D3: pagamentos e troco', () => {
  it('pagamentos que não fecham → 422 POS_PAYMENTS_MISMATCH (a menos e a mais sem troco)', () => {
    expect(failure(() => checkPayments([{ method: 'pix', amountCents: 4999 }], 0, 5000))).toMatchObject({ code: 'POS_PAYMENTS_MISMATCH', statusCode: 422 });
    expect(failure(() => checkPayments([{ method: 'pix', amountCents: 5001 }], 0, 5000))).toMatchObject({ code: 'POS_PAYMENTS_MISMATCH', statusCode: 422 });
    // Rota antiga (R-F5-14): folga de 1 centavo, do arredondamento em reais.
    expect(checkPayments([{ method: 'pix', amountCents: 5001 }], 0, 5000, { toleranceCents: 1 }).payments).toHaveLength(1);
  });

  it('troco maior que o dinheiro entregue → 422 POS_CHANGE_INVALID; troco sem dinheiro também', () => {
    expect(failure(() => checkPayments([{ method: 'dinheiro', amountCents: 1000 }, { method: 'pix', amountCents: 4500 }], 1001, 4499)))
      .toMatchObject({ code: 'POS_CHANGE_INVALID', statusCode: 422, details: { changeCents: 1001, cashDeliveredCents: 1000 } });
    expect(failure(() => checkPayments([{ method: 'credito', amountCents: 6000 }], 1000, 5000))).toMatchObject({ code: 'POS_CHANGE_INVALID' });
  });

  it('troco só do dinheiro: 2550 com 3000 entregues e troco 450; o financeiro recebe o líquido (3000 − 450)', () => {
    const checked = checkPayments([{ method: 'pix', amountCents: 1000 }, { method: 'dinheiro', amountCents: 3000 }], 450, 3550);
    expect(checked).toMatchObject({ cashDeliveredCents: 3000, changeCents: 450 });
    expect(checked.net).toEqual([{ method: 'pix', amountCents: 1000, installments: null }, { method: 'dinheiro', amountCents: 2550, installments: null }]);
    // Teto do troco: igual ao dinheiro entregue passa, e a forma zerada não vai ao financeiro.
    expect(checkPayments([{ method: 'pix', amountCents: 5000 }, { method: 'dinheiro', amountCents: 200 }], 200, 5000).net)
      .toEqual([{ method: 'pix', amountCents: 5000, installments: null }]);
  });

  it('cobrança da maquininha só em débito/crédito e com id UUID', () => {
    expect(failure(() => checkPayments([{ method: 'pix', amountCents: 5000, tefTransactionId: product }], 0, 5000))).toMatchObject({ code: 'POS_SALE_INVALID' });
    expect(failure(() => checkPayments([{ method: 'debito', amountCents: 5000, tefTransactionId: 'x' }], 0, 5000))).toMatchObject({ code: 'POS_SALE_INVALID' });
    expect(product.toUpperCase()).not.toBe(product);
    expect(checkPayments([{ method: 'debito', amountCents: 5000, tefTransactionId: product.toUpperCase() }], 0, 5000).payments[0]!.tefTransactionId).toBe(product);
  });

  it('FIX-F5-O4 B2: parcelas só no cartão de crédito — em dinheiro, Pix ou débito → 422 POS_SALE_INVALID; crédito de 1 a 120 vale', () => {
    for (const method of ['dinheiro', 'pix', 'debito'] as const) {
      expect(failure(() => checkPayments([{ method, amountCents: 5000, installments: 2 }], 0, 5000)), method)
        .toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422, details: { field: 'payments.0.installments' } });
    }
    expect(checkPayments([{ method: 'credito', amountCents: 5000, installments: 3 }], 0, 5000).payments[0]).toMatchObject({ method: 'credito', installments: 3 });
    expect(checkPayments([{ method: 'pix', amountCents: 5000, installments: null }], 0, 5000).payments[0]).toMatchObject({ installments: null });
    // FIX-F5-O4b (B5): `installments: 1` fora do crédito também é recusado (não só 2 ou mais).
    for (const method of ['dinheiro', 'pix', 'debito', 'vale', 'link'] as const) {
      expect(failure(() => checkPayments([{ method, amountCents: 5000, installments: 1 }], 0, 5000)), `${method} 1x`)
        .toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422, details: { field: 'payments.0.installments' } });
    }
    // FIX-F5-O4b (B5): os limites no crédito — 0 e 121 recusam; 1 e 120 valem.
    for (const installments of [0, 121]) {
      expect(failure(() => checkPayments([{ method: 'credito', amountCents: 5000, installments }], 0, 5000)), `crédito ${installments}x`)
        .toMatchObject({ code: 'POS_SALE_INVALID', statusCode: 422, details: { field: 'payments.0.installments' } });
    }
    for (const installments of [1, 120]) {
      expect(checkPayments([{ method: 'credito', amountCents: 5000, installments }], 0, 5000).payments[0], `crédito ${installments}x`)
        .toMatchObject({ method: 'credito', installments });
    }
  });

  it('dinheiro devolvido no cancelamento = dinheiro entregue − troco (nunca negativo)', () => {
    expect(cashRefundOf([{ method: 'dinheiro', amountCents: 3000 }, { method: 'pix', amountCents: 1000 }], 450)).toBe(2550);
    expect(cashRefundOf([{ method: 'pix', amountCents: 1000 }], 0)).toBe(0);
  });
});

describe('F5-D3: chave derivada e impressão digital (ADR-0008 §2.6)', () => {
  it('a chave é derivada de deviceId e clientSaleId (igual online e offline) e cabe em 16–128', () => {
    const key = deriveSaleIdempotencyKey(device.toUpperCase(), cart);
    expect(key).toBe(`pos-v2:${device}:${cart}`);
    expect(key.length).toBeGreaterThanOrEqual(16);
    expect(key.length).toBeLessThanOrEqual(128);
    expect(failure(() => deriveSaleIdempotencyKey('aparelho-1', cart))).toMatchObject({ code: 'POS_SALE_INVALID' });
  });

  it('soldAt diferente com o mesmo conteúdo não muda a impressão; mudar item, pagamento, troco ou turno muda', () => {
    const base = baseInput();
    const reference = saleV2Fingerprint(base);
    expect(reference).toMatch(/^[0-9a-f]{64}$/u);
    expect(saleV2Fingerprint({ ...base, offline: { soldAt: '2026-12-14T10:00:00-03:00' } } as PosSaleV2Input)).toBe(reference);
    expect(saleV2Fingerprint({ ...base, offline: { soldAt: '2026-12-14T11:30:00-03:00' } } as PosSaleV2Input)).toBe(reference);
    // A impressão não depende do deviceId/clientSaleId (eles já estão na chave).
    expect(saleV2Fingerprint({ ...base, deviceId: other })).toBe(reference);
    for (const changed of [
      { ...base, items: [{ ...base.items[0]!, qtyMilli: 1501 }] },
      { ...base, payments: [{ method: 'pix' as const, amountCents: 5000 }] },
      { ...base, changeCents: 1 },
      { ...base, shiftId: other },
      { ...base, observations: 'troca de embalagem' },
    ]) {
      expect(saleV2Fingerprint(changed)).not.toBe(reference);
    }
    // Normalização: maiúsculas/minúsculas do UUID e espaços nas bordas do texto não mudam o conteúdo.
    expect(saleV2Fingerprint({ ...base, terminalId: base.terminalId.toUpperCase(), vendor: '  ' })).toBe(reference);
    expect(legacySaleFingerprint({ total: 5000 })).not.toBe(reference);
  });
});

describe('F5-D3: prévia do cancelamento e mensagens', () => {
  it('previewHash do cancelamento muda com o estado, os pagamentos, o dinheiro devolvido e as cobranças do cartão', () => {
    const base = { saleId: product, status: 'concluida', totalCents: 5000, changeCents: 0, refundCashCents: 5000, payments: [{ method: 'dinheiro', amountCents: 5000 }], cardTransactionIds: [] };
    const hash = cancelPreviewHash(base);
    expect(product.toUpperCase()).not.toBe(product);
    expect(cancelPreviewHash({ ...base, saleId: product.toUpperCase() })).toBe(hash);
    expect(cancelPreviewHash({ ...base, status: 'cancelada' })).not.toBe(hash);
    expect(cancelPreviewHash({ ...base, refundCashCents: 4999 })).not.toBe(hash);
    expect(cancelPreviewHash({ ...base, cardTransactionIds: [other] })).not.toBe(hash);
  });

  it('motivo do cancelamento de 10 a 500 caracteres', () => {
    expect(failure(() => requireCancelReason('curto'))).toMatchObject({ code: 'POS_SALE_CANCEL_REASON_REQUIRED', statusCode: 422 });
    expect(requireCancelReason('  Cliente desistiu da compra  ')).toBe('Cliente desistiu da compra');
  });

  it('mensagens em português (nenhuma com palavra da lista em inglês)', () => {
    const english = /\b(the|is|was|not|already|required|invalid)\b/iu;
    for (const code of SALE_V2_ERROR_CODES) {
      const message = new SaleV2Error(code).message;
      expect(message, code).not.toMatch(english);
      expect(message.length, code).toBeGreaterThan(20);
    }
  });
});
