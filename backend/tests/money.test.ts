import { describe, expect, it } from 'vitest';

import {
  allocateProportionally,
  applyBp,
  formatBRL,
  MAX_MONEY_CENTS,
  MoneyError,
  multiplyQuantity,
  splitInstallments,
  toCents,
} from '../shared/src/money.js';

/*
 * F2-A3: dinheiro em centavos inteiros (numeric(14,2) no banco), percentuais em pontos-base
 * (525 = 5,25 %) e quantidades com até 4 casas como string decimal. Toda conta usa BigInt; nenhum
 * float participa do resultado. Arredondamento pela NBR 5891 (F3-ARRED): empate exato → par.
 */

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MoneyError);
    return (error as MoneyError).code;
  }
  return 'NO_ERROR';
}

describe('toCents', () => {
  it.each([
    ['12,34', 1234],
    ['12.34', 1234],
    [12.34, 1234],
    ['12', 1200],
    [12, 1200],
    ['12,3', 1230],
    ['0,01', 1],
    ['0.1', 10],
    [0.1, 10],
    [0.3, 30],
    [1.005, 'MONEY_PRECISION'],
    ['1.234,56', 123456],
    ['1,234.56', 123456],
    ['1.234.567', 123456700],
    ['R$ 1.234,56', 123456],
    ['R$\u00a01.234,56', 123456],
    ['  7,50 ', 750],
    ['-3,21', -321],
    ['-R$ 3,21', -321],
    [-3.21, -321],
    ['999999999999,99', 99_999_999_999_999],
  ] as const)('%j → %j', (input, expected) => {
    if (typeof expected === 'string') expect(codeOf(() => toCents(input))).toBe(expected);
    else expect(toCents(input)).toBe(expected);
  });

  it.each(['12,345', '12.345', '1,2345', '1.230', '0,001'])('%j tem mais de 2 casas: MONEY_PRECISION (nunca arredonda calado)', (input) => {
    expect(codeOf(() => toCents(input))).toBe('MONEY_PRECISION');
  });

  it.each(['', ' ', 'abc', '12,', ',5', '1.234,', '1.2.3,45', '12,34,56', '1.23.456', '1,234,56', '--1', '1-', '12a', 'R$', '1e3', 'Infinity'])(
    '%j não é valor: MONEY_INVALID',
    (input) => {
      expect(codeOf(() => toCents(input))).toBe('MONEY_INVALID');
    },
  );

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('%j: MONEY_INVALID', (input) => {
    expect(codeOf(() => toCents(input))).toBe('MONEY_INVALID');
  });

  it('acima de numeric(14,2): MONEY_OUT_OF_RANGE', () => {
    expect(MAX_MONEY_CENTS).toBe(99_999_999_999_999);
    expect(codeOf(() => toCents('1000000000000,00'))).toBe('MONEY_OUT_OF_RANGE');
    expect(codeOf(() => toCents(1e15))).toBe('MONEY_OUT_OF_RANGE');
    expect(codeOf(() => toCents(-1e15))).toBe('MONEY_OUT_OF_RANGE');
  });

  it('número com notação científica pequena tem casas demais', () => {
    expect(codeOf(() => toCents(1e-7))).toBe('MONEY_PRECISION');
  });
});

describe('formatBRL', () => {
  it.each([
    [123456, 'R$ 1.234,56'],
    [0, 'R$ 0,00'],
    [1, 'R$ 0,01'],
    [100, 'R$ 1,00'],
    [123456789, 'R$ 1.234.567,89'],
    [-321, '-R$ 3,21'],
    [99_999_999_999_999, 'R$ 999.999.999.999,99'],
  ])('%j → %j', (cents, expected) => {
    expect(formatBRL(cents)).toBe(expected);
  });

  it('volta pelo toCents', () => {
    for (const cents of [0, 5, 1234, -98765, 99_999_999_999_999]) expect(toCents(formatBRL(cents))).toBe(cents);
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY])('%j não é centavo inteiro: MONEY_INVALID', (cents) => {
    expect(codeOf(() => formatBRL(cents))).toBe('MONEY_INVALID');
  });

  it('fora da faixa: MONEY_OUT_OF_RANGE', () => {
    expect(codeOf(() => formatBRL(MAX_MONEY_CENTS + 1))).toBe('MONEY_OUT_OF_RANGE');
  });
});

describe('multiplyQuantity', () => {
  it.each([
    [333, '3', 999],
    [199, '0.5', 100],
    [199, '0.4999', 99],
    [100, '1.2345', 123],
    [101, '0.5', 50], // F3-ARRED: 50,5 → 50 (par)
    [3, '0.5', 2],
    [1, '0.0001', 0],
    [5000, '0.0001', 0], // F3-ARRED: 0,5 → 0 (par)
    [-199, '0.5', -100],
    [199, '-0.5', -100],
    [0, '9999999999.9999', 0],
    [1234, '2', 2468],
    [1234, '2.0000', 2468],
  ] as const)('%j × %j → %j', (unit, quantity, expected) => {
    expect(multiplyQuantity(unit, quantity)).toBe(expected);
  });

  it.each(['1.23456', '0.00001'])('%j tem mais de 4 casas: QUANTITY_PRECISION', (quantity) => {
    expect(codeOf(() => multiplyQuantity(100, quantity))).toBe('QUANTITY_PRECISION');
  });

  it.each(['', 'abc', '1,5', '1.', '.5', '1e3', '12345678901', ' 1'])('%j não é quantidade: QUANTITY_INVALID', (quantity) => {
    expect(codeOf(() => multiplyQuantity(100, quantity))).toBe('QUANTITY_INVALID');
  });

  it('preço unitário não inteiro: MONEY_INVALID; resultado fora da faixa: MONEY_OUT_OF_RANGE', () => {
    expect(codeOf(() => multiplyQuantity(1.5, '1'))).toBe('MONEY_INVALID');
    expect(codeOf(() => multiplyQuantity(99_999_999_999_999, '2'))).toBe('MONEY_OUT_OF_RANGE');
  });
});

describe('applyBp', () => {
  it.each([
    [10000, 525, 525],
    [10000, 10000, 10000],
    [999, 525, 52],
    [1000, 525, 52], // F3-ARRED: 52,5 → 52 (par)
    [1, 5000, 0], // F3-ARRED: 0,5 → 0 (par)
    [3, 5000, 2], // 1,5 → 2
    [1, 4999, 0],
    [-1000, 525, -52], // F3-ARRED: −52,5 → −52
    [0, 525, 0],
    [12345, 0, 0],
  ])('%j com %j bp → %j', (cents, bp, expected) => {
    expect(applyBp(cents, bp)).toBe(expected);
  });

  it('bp não inteiro: PERCENT_INVALID', () => {
    expect(codeOf(() => applyBp(1000, 5.25))).toBe('PERCENT_INVALID');
  });
});

describe('allocateProportionally', () => {
  it.each([
    [1000, [1, 1, 1], [334, 333, 333]],
    [0, [5, 0], [0, 0]],
    [1000, [0, 1, 0, 1], [0, 500, 0, 500]],
    [10, [3, 3, 3], [4, 3, 3]],
    [100, [50, 30, 20], [50, 30, 20]],
    [7, [1, 2, 4], [1, 2, 4]],
    [5, [1, 2, 3, 4], [1, 1, 1, 2]],
    [2, [1, 1, 1], [1, 1, 0]],
    [-1000, [1, 1, 1], [-334, -333, -333]],
    [0, [], []],
  ] as const)('%j entre %j → %j', (total, weights, expected) => {
    const result = allocateProportionally(total, weights);
    expect(result).toEqual(expected);
    expect(result.reduce((sum, value) => sum + value, 0)).toBe(total);
  });

  it('soma sempre exata e peso zero recebe 0 (100 combinações)', () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % limit;
    };
    for (let round = 0; round < 100; round += 1) {
      const weights = Array.from({ length: 1 + random(8) }, () => (random(3) === 0 ? 0 : random(100_000)));
      if (weights.every((weight) => weight === 0)) weights[0] = 1;
      const total = random(10_000_000);
      const result = allocateProportionally(total, weights);
      expect(result.reduce((sum, value) => sum + value, 0)).toBe(total);
      weights.forEach((weight, index) => {
        if (weight === 0) expect(result[index]).toBe(0);
      });
    }
  });

  it('pesos grandes (produto acima de 2^53) continuam exatos', () => {
    const result = allocateProportionally(99_999_999_999_999, [99_999_999_999_999, 1]);
    expect(result.reduce((sum, value) => sum + value, 0)).toBe(99_999_999_999_999);
    expect(result[1]).toBe(1);
  });

  it('total diferente de zero sem peso: ALLOCATION_NO_WEIGHT; peso negativo ou fracionado: ALLOCATION_INVALID_WEIGHT', () => {
    expect(codeOf(() => allocateProportionally(10, [0, 0]))).toBe('ALLOCATION_NO_WEIGHT');
    expect(codeOf(() => allocateProportionally(10, []))).toBe('ALLOCATION_NO_WEIGHT');
    expect(codeOf(() => allocateProportionally(10, [1, -1]))).toBe('ALLOCATION_INVALID_WEIGHT');
    expect(codeOf(() => allocateProportionally(10, [1.5]))).toBe('ALLOCATION_INVALID_WEIGHT');
    expect(codeOf(() => allocateProportionally(1.5, [1]))).toBe('MONEY_INVALID');
  });
});

describe('splitInstallments', () => {
  it.each([
    [10000, 3, [3334, 3333, 3333]],
    [10000, 1, [10000]],
    [10, 4, [4, 2, 2, 2]],
    [2, 3, [2, 0, 0]],
    [0, 2, [0, 0]],
    [-10000, 3, [-3334, -3333, -3333]],
  ])('%j em %j → %j', (total, count, expected) => {
    const result = splitInstallments(total, count);
    expect(result).toEqual(expected);
    expect(result.reduce((sum, value) => sum + value, 0)).toBe(total);
  });

  it.each([0, -1, 1.5, 1001])('%j parcelas: INSTALLMENTS_INVALID', (count) => {
    expect(codeOf(() => splitInstallments(1000, count))).toBe('INSTALLMENTS_INVALID');
  });
});
