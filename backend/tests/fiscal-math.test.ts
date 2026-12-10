import { describe, expect, it } from 'vitest';

import {
  assertMvaPpm,
  assertRatePpm,
  centsToDecimalString,
  decimalStringToCents,
  FiscalMathError,
  grossUpBase,
  percentToPpm,
  PPM,
  ppmToPercentString,
  reduceBase,
  taxOf,
} from '../shared/src/fiscal-math.js';
import { MoneyError } from '../shared/src/money.js';

/*
 * F4-A6 (ADR-0004 §2.2 e §2.5): alíquota em partes por milhão (inteiro), imposto pela ABNT NBR 5891 sobre centavos.
 *
 * TODAS as alíquotas abaixo são SINTETICAS: configuração de teste, nunca lei. Os números vêm dos exemplos da ADR-0004
 * (que também os marca como sintéticos). Nenhum valor aqui afirma alíquota legal de tributo algum.
 */
const SINTETICO_ALIQUOTA_18 = 180_000; // 18 % SINTETICO
const SINTETICO_ALIQUOTA_5 = 50_000; // 5 % SINTETICO
const SINTETICO_REDUCAO_3333 = 333_300; // 33,33 % SINTETICO

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('escala ppm', () => {
  it('PPM é um milhão (1 % = 10.000 ppm)', () => {
    expect(PPM).toBe(1_000_000);
  });

  it.each([
    [0, 0],
    [SINTETICO_ALIQUOTA_18, SINTETICO_ALIQUOTA_18],
    [1_000_000, 1_000_000],
  ])('assertRatePpm aceita inteiro de 0 a 1.000.000 (%i)', (value, expected) => {
    expect(assertRatePpm(value)).toBe(expected);
  });

  it.each([[1_000_001], [-1], [0.5], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'assertRatePpm recusa %p com FISCAL_RATE_INVALID',
    (value) => {
      expect(codeOf(() => assertRatePpm(value))).toBe('FISCAL_RATE_INVALID');
    },
  );

  it('assertRatePpm recusa o que não é número e diz o campo', () => {
    expect(codeOf(() => assertRatePpm('18' as unknown as number))).toBe('FISCAL_RATE_INVALID');
    try {
      assertRatePpm(-5, 'icmsRatePpm');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FiscalMathError);
      expect((error as FiscalMathError).field).toBe('icmsRatePpm');
    }
  });

  it.each([
    [0, 0],
    [400_000, 400_000], // MVA 40 % SINTETICO
    [10_000_000, 10_000_000],
  ])('assertMvaPpm aceita inteiro de 0 a 10.000.000 (%i)', (value, expected) => {
    expect(assertMvaPpm(value)).toBe(expected);
  });

  it.each([[10_000_001], [-1], [1.5]])('assertMvaPpm recusa %p com FISCAL_RATE_INVALID', (value) => {
    expect(codeOf(() => assertMvaPpm(value))).toBe('FISCAL_RATE_INVALID');
  });
});

describe('percentToPpm e ppmToPercentString (fronteira do provedor)', () => {
  it.each([
    ['18', 180_000],
    ['18.0000', 180_000],
    ['18,00', 180_000],
    ['0,9', 9_000],
    ['0.9', 9_000],
    ['1.65', 16_500],
    ['33.33', 333_300],
    ['0.0001', 1],
    ['0', 0],
    ['100', 1_000_000],
    ['1000', 10_000_000], // teto do MVA
  ])('percentToPpm(%p) → %i', (text, expected) => {
    expect(percentToPpm(text)).toBe(expected);
  });

  it.each([['18.00001'], ['0.00005'], ['18.00000']])('percentToPpm(%p) recusa mais de 4 casas (nunca arredonda calado)', (text) => {
    expect(codeOf(() => percentToPpm(text))).toBe('FISCAL_PERCENT_PRECISION');
  });

  it.each([[''], ['-1'], ['18%'], ['1.234,5'], ['abc'], ['18.'], ['.5'], [' 18'], ['1e2']])(
    'percentToPpm(%p) recusa formato com FISCAL_PERCENT_INVALID',
    (text) => {
      expect(codeOf(() => percentToPpm(text))).toBe('FISCAL_PERCENT_INVALID');
    },
  );

  it('percentToPpm recusa acima de 1.000 % (teto do MVA) e o que não é texto', () => {
    expect(codeOf(() => percentToPpm('1000.0001'))).toBe('FISCAL_RATE_INVALID');
    expect(codeOf(() => percentToPpm(18 as unknown as string))).toBe('FISCAL_PERCENT_INVALID');
  });

  it.each([
    [180_000, '18.0000'],
    [16_500, '1.6500'],
    [9_000, '0.9000'],
    [1, '0.0001'],
    [0, '0.0000'],
    [1_000_000, '100.0000'],
    [10_000_000, '1000.0000'],
  ])('ppmToPercentString(%i) → %p', (ppm, expected) => {
    expect(ppmToPercentString(ppm)).toBe(expected);
  });

  it('ida e volta é exata', () => {
    for (const ppm of [0, 1, 9_000, 16_500, 333_300, 999_999, 1_000_000]) {
      expect(percentToPpm(ppmToPercentString(ppm))).toBe(ppm);
    }
  });

  it.each([[-1], [10_000_001], [0.5]])('ppmToPercentString(%p) recusa com FISCAL_RATE_INVALID', (ppm) => {
    expect(codeOf(() => ppmToPercentString(ppm))).toBe('FISCAL_RATE_INVALID');
  });
});

describe('taxOf: imposto = NBR 5891(base × ppm / 1.000.000)', () => {
  it.each([
    // [base, alíquota SINTETICA, imposto, motivo]
    [100_000, SINTETICO_ALIQUOTA_18, 18_000, 'exato'],
    [1_250, SINTETICO_ALIQUOTA_5, 62, '62,5 → par (meio para cima daria 63)'],
    [1_350, SINTETICO_ALIQUOTA_5, 68, '67,5 → par'],
    [66_670, SINTETICO_ALIQUOTA_18, 12_001, '12.000,6 → sobe (não é empate)'],
    [66_670, 170_000, 11_334, '11.333,9 → sobe (ADR-0004 §2.1, 17 % SINTETICO)'],
    [100_000, 0, 0, 'alíquota zero'],
    [0, SINTETICO_ALIQUOTA_18, 0, 'base zero'],
    [-1_250, SINTETICO_ALIQUOTA_5, -62, 'negativo arredonda como o positivo'],
  ])('taxOf(%i, %i) → %i (%s)', (base, rate, expected) => {
    const result = taxOf(base, rate);
    expect(result).toBe(expected);
    expect(Object.is(result, -0)).toBe(false);
  });

  it('total = soma dos itens (2 itens de R$ 12,50 a 5 % SINTETICO = R$ 1,24, não R$ 1,25)', () => {
    expect(taxOf(1_250, SINTETICO_ALIQUOTA_5) + taxOf(1_250, SINTETICO_ALIQUOTA_5)).toBe(124);
    expect(taxOf(2_500, SINTETICO_ALIQUOTA_5)).toBe(125);
  });

  it('a conta é em BigInt: base × ppm além de 2^53 continua exata', () => {
    // 99.999.999.999.999 centavos × 1.000.000 ≈ 1e20 (muito acima de 2^53).
    expect(taxOf(99_999_999_999_999, 1_000_000)).toBe(99_999_999_999_999);
    expect(taxOf(99_999_999_999_999, 500_000)).toBe(50_000_000_000_000); // 49.999.999.999.999,5 → par
  });

  it('recusa base que não é centavo inteiro seguro e alíquota fora da escala', () => {
    expect(() => taxOf(12.5, SINTETICO_ALIQUOTA_5)).toThrow(MoneyError);
    expect(codeOf(() => taxOf(1_000, 1_000_001))).toBe('FISCAL_RATE_INVALID');
    expect(codeOf(() => taxOf(1_000, 0.5))).toBe('FISCAL_RATE_INVALID');
  });
});

describe('reduceBase: base − taxOf(base, redução)', () => {
  it.each([
    [100_000, SINTETICO_REDUCAO_3333, 66_670],
    [100_000, 0, 100_000],
    [100_000, 1_000_000, 0],
    [1_250, 500_000, 625],
    [1_251, 500_000, 625], // 625,5 de redução → 626 (par) → base 625
  ])('reduceBase(%i, %i) → %i', (base, reduction, expected) => {
    expect(reduceBase(base, reduction)).toBe(expected);
  });

  it('exemplo da ADR-0004 §2.5: base R$ 1.000,00, redução 33,33 % e ICMS 18 % SINTETICOS → base 666,70 e ICMS 120,01', () => {
    const base = reduceBase(100_000, SINTETICO_REDUCAO_3333);
    expect(base).toBe(66_670);
    expect(taxOf(base, SINTETICO_ALIQUOTA_18)).toBe(12_001);
  });

  it('recusa redução fora da escala', () => {
    expect(codeOf(() => reduceBase(100_000, 1_000_001))).toBe('FISCAL_RATE_INVALID');
  });
});

describe('grossUpBase: imposto "por dentro" = NBR 5891(líquido × 1.000.000 / (1.000.000 − ppm))', () => {
  it.each([
    [82_000, SINTETICO_ALIQUOTA_18, 100_000], // exato
    [100_000, 0, 100_000],
    [100, 300_000, 143], // 142,857… → 143
    [1, 333_333, 1], // 1.000.000 / 666.667 = 1,4999992… → 1
    [25, 500_000, 50], // exato
    [1, 200_000, 1], // 1,25 → 1
    [3, 200_000, 4], // 3,75 → 4
  ])('grossUpBase(%i, %i) → %i', (net, rate, expected) => {
    expect(grossUpBase(net, rate)).toBe(expected);
  });

  it('empate exato vai para o par', () => {
    expect(grossUpBase(5, 600_000)).toBe(12); // 5 × 1.000.000 / 400.000 = 12,5 → 12
    expect(grossUpBase(15, 600_000)).toBe(38); // 37,5 → 38
  });

  it('o imposto por dentro da base devolvida reconstrói o líquido (caso exato)', () => {
    const gross = grossUpBase(82_000, SINTETICO_ALIQUOTA_18);
    expect(gross - taxOf(gross, SINTETICO_ALIQUOTA_18)).toBe(82_000);
  });

  it('recusa 100 % (divisão por zero) e alíquota fora da escala', () => {
    expect(codeOf(() => grossUpBase(100, 1_000_000))).toBe('FISCAL_RATE_INVALID');
    expect(codeOf(() => grossUpBase(100, -1))).toBe('FISCAL_RATE_INVALID');
  });

  it('resultado fora do inteiro seguro falha (nunca perde precisão)', () => {
    expect(() => grossUpBase(99_999_999_999_999, 999_999)).toThrow(MoneyError);
  });
});

describe('centsToDecimalString e decimalStringToCents (fronteira do provedor)', () => {
  it.each([
    [123_456, '1234.56'],
    [0, '0.00'],
    [5, '0.05'],
    [100, '1.00'],
    [-1_234, '-12.34'],
    [99_999_999_999_999, '999999999999.99'],
  ])('centsToDecimalString(%i) → %p', (cents, expected) => {
    expect(centsToDecimalString(cents)).toBe(expected);
  });

  it('centsToDecimalString recusa o que não é centavo inteiro seguro', () => {
    expect(() => centsToDecimalString(1.5)).toThrow(MoneyError);
  });

  it.each([
    ['1234.56', 123_456],
    ['1234.5', 123_450],
    ['1234', 123_400],
    ['0.05', 5],
    ['0', 0],
    ['-12.34', -1_234],
    ['-0.00', 0],
  ])('decimalStringToCents(%p) → %i', (text, expected) => {
    const result = decimalStringToCents(text);
    expect(result).toBe(expected);
    expect(Object.is(result, -0)).toBe(false);
  });

  it.each([['10.005'], ['10.000'], ['0.001']])('decimalStringToCents(%p) recusa mais de 2 casas (nunca arredonda calado)', (text) => {
    expect(codeOf(() => decimalStringToCents(text))).toBe('FISCAL_DECIMAL_PRECISION');
  });

  it.each([[''], ['1,50'], ['1.234,56'], ['R$ 1'], ['1.'], ['.5'], ['1e3'], [' 1.00'], ['abc']])(
    'decimalStringToCents(%p) recusa formato com FISCAL_DECIMAL_INVALID',
    (text) => {
      expect(codeOf(() => decimalStringToCents(text))).toBe('FISCAL_DECIMAL_INVALID');
    },
  );

  it('decimalStringToCents recusa acima da faixa do dinheiro (numeric(14,2)) e o que não é texto', () => {
    expect(codeOf(() => decimalStringToCents('1000000000000.00'))).toBe('FISCAL_DECIMAL_INVALID');
    expect(codeOf(() => decimalStringToCents(12 as unknown as string))).toBe('FISCAL_DECIMAL_INVALID');
  });

  it('ida e volta é exata', () => {
    for (const cents of [0, 1, 99, 100, 123_456, -987_654, 99_999_999_999_999]) {
      expect(decimalStringToCents(centsToDecimalString(cents))).toBe(cents);
    }
  });
});
