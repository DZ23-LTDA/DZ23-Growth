import { describe, expect, it } from 'vitest';

import {
  assertSafeCents,
  MoneyError,
  numericToCents,
  proRataInterest,
  sumCents,
} from '../shared/src/money.js';

/*
 * F3-A2: acréscimos em money.ts para as tabelas novas (bigint em centavos). Toda conta em BigInt;
 * valor que não cabe em inteiro seguro do JS → MONEY_NOT_SAFE_INTEGER (nunca arredonda em silêncio).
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

describe('assertSafeCents', () => {
  it('devolve o próprio valor quando é inteiro seguro (inclusive negativo e zero)', () => {
    expect(assertSafeCents(1230)).toBe(1230);
    expect(assertSafeCents(-500)).toBe(-500);
    expect(assertSafeCents(0)).toBe(0);
    expect(assertSafeCents(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('recusa fração, NaN, infinito, fora da faixa segura e não-número', () => {
    for (const value of [12.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '10' as unknown as number]) {
      expect(codeOf(() => assertSafeCents(value))).toBe('MONEY_NOT_SAFE_INTEGER');
    }
  });

  it('carrega o nome do campo no erro', () => {
    try {
      assertSafeCents(1.5, 'amountCents');
      expect.unreachable();
    } catch (error) {
      expect((error as MoneyError).field).toBe('amountCents');
    }
  });
});

describe('sumCents', () => {
  it('soma exata e lista vazia = 0', () => {
    expect(sumCents([1230, -230, 5])).toBe(1005);
    expect(sumCents([])).toBe(0);
  });

  it('dois MAX_SAFE_INTEGER estouram → MONEY_NOT_SAFE_INTEGER', () => {
    expect(codeOf(() => sumCents([Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]))).toBe('MONEY_NOT_SAFE_INTEGER');
  });

  it('parcela não inteira → MONEY_NOT_SAFE_INTEGER', () => {
    expect(codeOf(() => sumCents([1, 0.5]))).toBe('MONEY_NOT_SAFE_INTEGER');
  });
});

describe('numericToCents (ponte com numeric(14,2) da F2)', () => {
  it('converte o texto do Postgres', () => {
    expect(numericToCents('12.30')).toBe(1230);
    expect(numericToCents('12.3')).toBe(1230);
    expect(numericToCents('12')).toBe(1200);
    expect(numericToCents('-5.07')).toBe(-507);
    expect(numericToCents('0.00')).toBe(0);
    expect(numericToCents('999999999999.99')).toBe(99_999_999_999_999);
  });

  it('null continua null', () => {
    expect(numericToCents(null)).toBeNull();
  });

  it('zeros além do centavo são aceitos; centavo fracionado não', () => {
    expect(numericToCents('12.3000')).toBe(1230);
    expect(codeOf(() => numericToCents('12.305'))).toBe('MONEY_PRECISION');
  });

  it('texto que não é numérico → MONEY_INVALID', () => {
    for (const value of ['', '12,30', 'R$ 12', '1e3', ' 12.30', '12.', '.5', '--1']) {
      expect(codeOf(() => numericToCents(value))).toBe('MONEY_INVALID');
    }
  });
});

describe('proRataInterest', () => {
  // F3-ARRED (PEND-12): NBR 5891 — empate exato vai para o par (antes "meio para cima": 0,5 → 1).
  it('base × bp × dias / (10000 × 30), NBR 5891 (empate → par)', () => {
    expect(proRataInterest(100, 100, 1)).toBe(0);
    expect(proRataInterest(40000, 100, 2)).toBe(27); // 26,67
    expect(proRataInterest(30000, 100, 30)).toBe(300);
    expect(proRataInterest(1500, 100, 1)).toBe(0); // 0,5 → 0 (0 é par)
    expect(proRataInterest(4500, 100, 1)).toBe(2); // 1,5 → 2
    expect(proRataInterest(1499, 100, 1)).toBe(0); // 0,4997 → 0
    expect(proRataInterest(40000, 0, 10)).toBe(0);
    expect(proRataInterest(40000, 100, 0)).toBe(0);
  });

  it('recusa bp ou dias negativos ou fracionados', () => {
    expect(codeOf(() => proRataInterest(100, -1, 1))).toBe('PERCENT_INVALID');
    expect(codeOf(() => proRataInterest(100, 1.5, 1))).toBe('PERCENT_INVALID');
    expect(codeOf(() => proRataInterest(100, 100, -1))).toBe('DAYS_INVALID');
    expect(codeOf(() => proRataInterest(100, 100, 1.5))).toBe('DAYS_INVALID');
    expect(codeOf(() => proRataInterest(1.5, 100, 1))).toBe('MONEY_NOT_SAFE_INTEGER');
  });
});
