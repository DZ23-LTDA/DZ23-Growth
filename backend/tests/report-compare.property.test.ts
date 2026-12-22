import { describe, expect, it } from 'vitest';

import { compareCents, ratioBp } from '../shared/src/report-compare.js';
import { divideRoundHalfEven } from '../shared/src/rounding.js';

/*
 * F6-A3 (REQ-F6-023): propriedades da comparação de períodos. O backend não tem `fast-check` (conferido no
 * `backend/package.json`) e dependência nova é proibida; então um gerador PRÓPRIO, determinístico (mulberry32 com
 * semente fixa), com 500 casos. Mesma semente → mesmos casos em qualquer máquina.
 */

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SEED = 20261221;
const CASES = 500;
/** Até R$ 10 bilhões em centavos, com sinal: cobre o dinheiro real e a diferença não estoura o inteiro seguro. */
const MAX_ABS_CENTS = 1_000_000_000_000;

function generateCases(): Array<[number, number]> {
  const random = mulberry32(SEED);
  const pick = (): number => {
    const roll = random();
    // 10 % zero, 10 % valores pequenos (onde o arredondamento morde), o resto na faixa inteira.
    if (roll < 0.1) return 0;
    const sign = random() < 0.3 ? -1 : 1;
    // `|| 0`: −1 × 0 seria −0, que não é centavo de verdade.
    if (roll < 0.2) return sign * Math.floor(random() * 10) || 0;
    return sign * Math.floor(random() * MAX_ABS_CENTS) || 0;
  };
  return Array.from({ length: CASES }, () => [pick(), pick()]);
}

const cases = generateCases();
const sign = (value: number): number => (value > 0 ? 1 : value < 0 ? -1 : 0);

describe('compareCents: propriedades (500 casos, semente fixa)', () => {
  it('o gerador é determinístico e cobre zero, negativo e base zero', () => {
    expect(cases).toHaveLength(CASES);
    expect(generateCases()).toEqual(cases);
    expect(cases.some(([, previous]) => previous === 0)).toBe(true);
    expect(cases.some(([current]) => current < 0)).toBe(true);
    expect(cases.some(([, previous]) => previous < 0)).toBe(true);
  });

  it('deltaCents === atual − anterior, sempre inteiro', () => {
    for (const [current, previous] of cases) {
      const result = compareCents(current, previous);
      expect(result.deltaCents).toBe(current - previous);
      expect(Number.isSafeInteger(result.deltaCents)).toBe(true);
    }
  });

  it('percentBp === null ⇔ anterior === 0', () => {
    for (const [current, previous] of cases) {
      expect(compareCents(current, previous).percentBp === null).toBe(previous === 0);
    }
  });

  it('o sinal do percentual nunca contradiz o da variação (0 só quando a variação arredonda para menos de 0,5 bp)', () => {
    for (const [current, previous] of cases) {
      const { deltaCents, percentBp } = compareCents(current, previous);
      if (percentBp === null) continue;
      expect(Number.isSafeInteger(percentBp)).toBe(true);
      expect(Object.is(percentBp, -0)).toBe(false);
      if (percentBp !== 0) expect(sign(percentBp)).toBe(sign(deltaCents));
      else expect(Math.abs(deltaCents) * 10000 * 2).toBeLessThanOrEqual(Math.abs(previous));
    }
  });

  it('o percentual é exatamente divideRoundHalfEven(delta × 10000, |anterior|) (NBR 5891)', () => {
    for (const [current, previous] of cases) {
      if (previous === 0) continue;
      const expected = Number(divideRoundHalfEven(BigInt(current - previous) * 10000n, BigInt(Math.abs(previous))));
      expect(compareCents(current, previous).percentBp).toBe(expected === 0 ? 0 : expected);
    }
  });

  it('ratioBp é simétrico no sinal do numerador', () => {
    for (const [numerator, denominator] of cases) {
      if (denominator === 0) continue;
      const positive = ratioBp(Math.abs(numerator), denominator);
      const negative = ratioBp(-Math.abs(numerator), denominator);
      expect(negative).toBe(positive === 0 ? 0 : -(positive as number));
    }
  });
});
