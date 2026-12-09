import { describe, expect, it } from 'vitest';

import { divideRoundHalfEven, MONEY_ROUNDING_RULE_VERSION } from '../shared/src/rounding.js';

/*
 * F3-ARRED: a função única de arredondamento do dinheiro (ADR-0001 §2.3/§2.5-5). `numerador / denominador`
 * em BigInt, arredondado pela ABNT NBR 5891: empate exato → par; fora do empate → o mais próximo.
 * Tabela com os exemplos da escala do centavo (R$ 0,125 = 12,5 centavos → 12), negativos e valores muito
 * acima do inteiro seguro do JavaScript (a conta é toda em BigInt).
 */
const BIG = 2n ** 80n; // par, muito além de Number.MAX_SAFE_INTEGER

describe('divideRoundHalfEven (ABNT NBR 5891)', () => {
  it.each([
    // empate exato → par
    [125n, 10n, 12n], // R$ 0,125 → R$ 0,12
    [135n, 10n, 14n], // R$ 0,135 → R$ 0,14
    [145n, 10n, 14n],
    [155n, 10n, 16n],
    [5n, 10n, 0n],
    [15n, 10n, 2n],
    [25n, 10n, 2n],
    [1250n, 100n, 12n],
    [1350n, 100n, 14n],
    [-125n, 10n, -12n],
    [-135n, 10n, -14n],
    [-5n, 10n, 0n],
    [-15n, 10n, -2n],
    [7n, 2n, 4n], // 3,5 → 4 (denominador ímpar também funciona: 7/2)
    [5n, 2n, 2n], // 2,5 → 2
    [BIG * 10n + 5n, 10n, BIG], // …par,5 → par
    [(BIG + 1n) * 10n + 5n, 10n, BIG + 2n], // …ímpar,5 → sobe para par
    [-(BIG * 10n + 5n), 10n, -BIG],
    [-((BIG + 1n) * 10n + 5n), 10n, -(BIG + 2n)],
  ])('empate: %s / %s → %s', (numerator, denominator, expected) => {
    expect(divideRoundHalfEven(numerator, denominator)).toBe(expected);
  });

  it.each([
    // fora do empate: igual ao arredondamento comum
    [124n, 10n, 12n],
    [126n, 10n, 13n],
    [1249n, 100n, 12n],
    [1251n, 100n, 13n], // 5 seguido de algo ≠ 0 → sobe
    [-1251n, 100n, -13n],
    [-124n, 10n, -12n],
    [4n, 3n, 1n],
    [5n, 3n, 2n],
    [0n, 7n, 0n],
    [30n, 10n, 3n],
    [BIG * 10n + 4n, 10n, BIG],
    [BIG * 10n + 6n, 10n, BIG + 1n],
  ])('sem empate: %s / %s → %s', (numerator, denominator, expected) => {
    expect(divideRoundHalfEven(numerator, denominator)).toBe(expected);
  });

  it('nunca devolve −0 nem aceita denominador zero ou negativo', () => {
    expect(Object.is(Number(divideRoundHalfEven(-4n, 10n)), 0)).toBe(true);
    expect(() => divideRoundHalfEven(1n, 0n)).toThrow(RangeError);
    expect(() => divideRoundHalfEven(1n, -10n)).toThrow(RangeError);
  });

  it('a versão da regra vai no AccountingEvent (ruleVersion.money)', () => {
    expect(MONEY_ROUNDING_RULE_VERSION).toBe('nbr5891-half-even-v1');
  });
});
