import { describe, expect, it } from 'vitest';

import { compareCents, ratioBp, weightedAverageDays } from '../shared/src/report-compare.js';

/*
 * F6-A3 (REQ-F6-023, decisão 7 do plano): variação em centavos inteiros e percentual em PONTOS-BASE inteiros
 * (1 % = 100 bp), arredondado pela NBR 5891 (`divideRoundHalfEven`). Base 0 → `null` ("sem base"), nunca 0 nem
 * infinito; base negativa → a variação é calculada sobre o valor ABSOLUTO da base. Valores fechados à mão no plano.
 */

describe('compareCents', () => {
  it.each([
    [12000, 10000, 2000, 2000],
    [10000, 0, 10000, null],
    [0, 0, 0, null],
    [1, 3, -2, -6667], // −2/3 = −66,67 % → −6667 bp
    [-500, 1000, -1500, -15000],
    [-500, -1000, 500, 5000], // base negativa: 500 ÷ |−1000|
    [10000, 10000, 0, 0],
  ] as const)('atual %i, anterior %i → delta %i, %s bp', (current, previous, deltaCents, percentBp) => {
    expect(compareCents(current, previous)).toEqual({ currentCents: current, previousCents: previous, deltaCents, percentBp });
  });

  it('recusa valor que não é centavo inteiro seguro (nada de float)', () => {
    expect(() => compareCents(10.5, 1)).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
    expect(() => compareCents(1, Number.MAX_SAFE_INTEGER + 2)).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
    expect(() => compareCents(Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER)).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
  });
});

describe('ratioBp', () => {
  it.each([
    [1, 20000, 0], // 0,5 bp → empate → par 0
    [3, 20000, 2], // 1,5 bp → empate → par 2
    [5, 20000, 2], // 2,5 bp → par 2
    [58700, 62000, 9468],
    [-1, 20000, 0], // −0,5 → 0 (sem −0)
    [-3, 20000, -2],
    [7, -20000, 4], // sinal de n; base pelo valor absoluto (3,5 → 4)
  ] as const)('ratioBp(%i, %i) → %i', (numerator, denominator, expected) => {
    const result = ratioBp(numerator, denominator);
    expect(result).toBe(expected);
    expect(Object.is(result, -0)).toBe(false);
  });

  it('base 0 → null ("sem base")', () => {
    expect(ratioBp(5, 0)).toBeNull();
    expect(ratioBp(0, 0)).toBeNull();
  });

  it('recusa número que não é inteiro seguro', () => {
    expect(() => ratioBp(0.5, 10)).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
    expect(() => ratioBp(1, Number.NaN)).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
  });
});

describe('weightedAverageDays (PMR/PMP: Σ(v×d) ÷ Σv, NBR 5891)', () => {
  it('exemplo do plano: (30000×10 + 70000×40) ÷ 100000 = 31', () => {
    expect(weightedAverageDays([{ valueCents: 30000, days: 10 }, { valueCents: 70000, days: 40 }])).toBe(31);
  });

  it('empate vai para o par: (1×1 + 1×2) ÷ 2 = 1,5 → 2; (1×2 + 1×3) ÷ 2 = 2,5 → 2', () => {
    expect(weightedAverageDays([{ valueCents: 1, days: 1 }, { valueCents: 1, days: 2 }])).toBe(2);
    expect(weightedAverageDays([{ valueCents: 1, days: 2 }, { valueCents: 1, days: 3 }])).toBe(2);
  });

  it('lista vazia ou peso total zero → null', () => {
    expect(weightedAverageDays([])).toBeNull();
    expect(weightedAverageDays([{ valueCents: 0, days: 15 }])).toBeNull();
  });

  it('recusa peso negativo, valor não inteiro e dias não inteiros', () => {
    expect(() => weightedAverageDays([{ valueCents: -1, days: 3 }])).toThrow(/ALLOCATION_INVALID_WEIGHT/u);
    expect(() => weightedAverageDays([{ valueCents: 1.5, days: 3 }])).toThrow(/MONEY_NOT_SAFE_INTEGER/u);
    expect(() => weightedAverageDays([{ valueCents: 10, days: 1.5 }])).toThrow(/DAYS_INVALID/u);
  });

  it('FIX-F6-W1: recusa dias negativos (PMR/PMP são dias decorridos entre emissão e baixa; nunca média negativa)', () => {
    expect(() => weightedAverageDays([{ valueCents: 10, days: -1 }])).toThrow(/DAYS_INVALID/u);
    expect(() => weightedAverageDays([{ valueCents: 30000, days: 10 }, { valueCents: 70000, days: -40 }])).toThrow(/DAYS_INVALID/u);
    // Zero dias (baixa no dia da emissão) continua valendo.
    expect(weightedAverageDays([{ valueCents: 10, days: 0 }])).toBe(0);
  });
});
