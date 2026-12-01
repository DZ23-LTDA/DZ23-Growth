import { describe, expect, it } from 'vitest';

import { assertInstallments, computeTotals, defaultInstallments, SalesError } from '../api/src/sales/index.js';

import type { PaymentMethod } from '../shared/src/sales.js';

/*
 * F2-C2: totais do documento de venda ao centavo (risco 2 do plano: "números que não batem").
 * Soma dos itens − desconto + frete + outros = total = soma das parcelas.
 */
function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return (error as { code?: string }).code ?? 'SEM_CODE';
  }
  return 'NO_ERROR';
}

const ITEM_A = '11111111-1111-4111-8111-111111111111';
const ITEM_B = '22222222-2222-4222-8222-222222222222';
const ITEM_C = '33333333-3333-4333-8333-333333333333';

describe('computeTotals', () => {
  it('3 itens, desconto de linha, 10 % no cabeçalho e frete: totais ao centavo e rateio que soma o desconto', () => {
    const result = computeTotals({
      items: [
        { itemId: ITEM_A, quantity: '3', unitPriceCents: 1000 },
        { itemId: ITEM_B, quantity: '0.5', unitPriceCents: 99 },
        { itemId: ITEM_C, quantity: '1', unitPriceCents: 10000, discountCents: 500 },
      ],
      discount: { type: 'percentual', value: 1000 },
      freightCents: 1500,
    });
    // 10,00 × 3 = 30,00; 0,99 × 0,5 = 0,495 → 0,50 (meio para cima); 100,00 − 5,00 = 95,00.
    expect(result.items.map((item) => item.lineTotalCents)).toEqual([3000, 50, 9500]);
    expect(result.totals).toEqual({ itemsCents: 12550, discountCents: 1255, freightCents: 1500, otherCostsCents: 0, totalCents: 12795 });
    expect(result.items.map((item) => item.allocatedDiscountCents)).toEqual([300, 5, 950]);
    expect(result.items.reduce((sum, item) => sum + item.allocatedDiscountCents, 0)).toBe(result.totals.discountCents);
  });

  it('rateio com resto: os centavos que sobram vão para os maiores restos e a soma bate', () => {
    const result = computeTotals({
      items: [
        { itemId: ITEM_A, quantity: '1', unitPriceCents: 100 },
        { itemId: ITEM_B, quantity: '1', unitPriceCents: 100 },
        { itemId: ITEM_C, quantity: '1', unitPriceCents: 100 },
      ],
      discount: { type: 'valor', value: 100 },
      otherCostsCents: 7,
    });
    expect(result.items.map((item) => item.allocatedDiscountCents)).toEqual([34, 33, 33]);
    expect(result.totals).toEqual({ itemsCents: 300, discountCents: 100, freightCents: 0, otherCostsCents: 7, totalCents: 207 });
  });

  it('sem desconto: rateio zerado; desconto 100 % zera o total sem ficar negativo', () => {
    const none = computeTotals({ items: [{ itemId: ITEM_A, quantity: '2', unitPriceCents: 1999 }] });
    expect(none.totals.totalCents).toBe(3998);
    expect(none.items[0]!.allocatedDiscountCents).toBe(0);
    const full = computeTotals({ items: [{ itemId: ITEM_A, quantity: '2', unitPriceCents: 1999 }], discount: { type: 'percentual', value: 10000 } });
    expect(full.totals).toEqual(expect.objectContaining({ discountCents: 3998, totalCents: 0 }));
  });

  it('linha negativa recusada: desconto da linha maior que quantidade × preço', () => {
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 100, discountCents: 101 }] })))
      .toBe('SALES_LINE_NEGATIVE');
  });

  it('recusa entradas fora da forma: sem itens, quantidade zero ou com 5 casas, preço negativo, desconto acima dos itens, frete negativo', () => {
    expect(codeOf(() => computeTotals({ items: [] }))).toBe('SALES_ITEMS_REQUIRED');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '0', unitPriceCents: 100 }] }))).toBe('SALES_QUANTITY_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1.00001', unitPriceCents: 100 }] }))).toBe('SALES_QUANTITY_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: -1 }] }))).toBe('SALES_AMOUNT_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 1.5 }] }))).toBe('SALES_AMOUNT_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 100 }], discount: { type: 'valor', value: 101 } })))
      .toBe('SALES_DISCOUNT_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 100 }], discount: { type: 'percentual', value: 10001 } })))
      .toBe('SALES_DISCOUNT_INVALID');
    expect(codeOf(() => computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 100 }], freightCents: -1 }))).toBe('SALES_AMOUNT_INVALID');
  });

  it('o erro é SalesError com mensagem em português e próxima ação', () => {
    try {
      computeTotals({ items: [{ itemId: ITEM_A, quantity: '1', unitPriceCents: 100, discountCents: 200 }] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(SalesError);
      expect((error as SalesError).message).toMatch(/desconto/iu);
    }
  });
});

describe('parcelas', () => {
  it('3× somam o total; a sobra vai para a 1ª; vencimentos a cada intervalo a partir do 1º', () => {
    const installments = defaultInstallments(10000, 3, '2026-12-31', 30, 'boleto');
    expect(installments).toEqual([
      { number: 1, dueDate: '2026-12-31', amountCents: 3334, method: 'boleto' },
      { number: 2, dueDate: '2027-01-30', amountCents: 3333, method: 'boleto' },
      { number: 3, dueDate: '2027-03-01', amountCents: 3333, method: 'boleto' },
    ]);
    expect(installments.reduce((sum, item) => sum + item.amountCents, 0)).toBe(10000);
    expect(() => assertInstallments(10000, installments)).not.toThrow();
    const totals = computeTotals({
      items: [{ itemId: ITEM_A, quantity: '3', unitPriceCents: 1000 }, { itemId: ITEM_B, quantity: '0.5', unitPriceCents: 99 }],
      discount: { type: 'percentual', value: 1000 },
      freightCents: 1500,
    }).totals;
    const three = defaultInstallments(totals.totalCents, 3, '2027-01-10', 30, 'pix');
    expect(three.reduce((sum, item) => sum + item.amountCents, 0)).toBe(totals.totalCents);
  });

  it('parcelas digitadas com 1 centavo a menos → SALES_INSTALLMENTS_MISMATCH', () => {
    expect(codeOf(() => assertInstallments(12795, [
      { number: 1, dueDate: '2027-01-10', amountCents: 6397, method: 'pix' },
      { number: 2, dueDate: '2027-02-10', amountCents: 6397, method: 'pix' },
    ]))).toBe('SALES_INSTALLMENTS_MISMATCH');
  });

  it('sem parcelas é aceito (forma de pagamento a combinar); parcelas fora da forma são recusadas', () => {
    expect(() => assertInstallments(500, [])).not.toThrow();
    expect(codeOf(() => assertInstallments(500, [{ number: 2, dueDate: '2027-01-10', amountCents: 500, method: 'pix' }]))).toBe('SALES_INSTALLMENTS_INVALID');
    expect(codeOf(() => assertInstallments(500, [{ number: 1, dueDate: '2027-02-30', amountCents: 500, method: 'pix' }]))).toBe('SALES_DATE_INVALID');
    expect(codeOf(() => assertInstallments(500, [{ number: 1, dueDate: '2027-01-10', amountCents: 500, method: 'cheque' as unknown as PaymentMethod }]))).toBe('SALES_INSTALLMENTS_INVALID');
    expect(codeOf(() => assertInstallments(500, [
      { number: 1, dueDate: '2027-01-10', amountCents: 600, method: 'pix' },
      { number: 2, dueDate: '2027-02-10', amountCents: -100, method: 'pix' },
    ]))).toBe('SALES_INSTALLMENTS_INVALID');
    expect(codeOf(() => defaultInstallments(500, 0, '2027-01-10', 30, 'pix'))).toBe('SALES_INSTALLMENTS_INVALID');
    expect(codeOf(() => defaultInstallments(500, 2, '2027-13-01', 30, 'pix'))).toBe('SALES_DATE_INVALID');
  });
});
