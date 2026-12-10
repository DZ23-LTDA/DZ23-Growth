import { describe, expect, it } from 'vitest';

import { computeAmountDue, DEFAULT_CHARGE_TERMS } from '../shared/src/finance.js';
import {
  allocateProportionally,
  applyBp,
  applyPercentDecimal,
  MAX_MONEY_CENTS,
  multiplyQuantity,
  proRataInterest,
  splitInstallments,
} from '../shared/src/money.js';

/*
 * F3-ARRED (REQ-F3-050, ADR-0001 L-01, PEND-12 decidido em autonomia): o dinheiro arredonda pela ABNT NBR 5891.
 * Só o EMPATE EXATO muda em relação ao "meio para cima" antigo: o dígito descartado é 5 seguido só de zeros →
 * o último dígito mantido fica PAR (sobe se for ímpar, fica se for par). Fora do empate (descartado < 5 → mantém;
 * > 5, ou 5 seguido de algo ≠ 0 → sobe) nada muda. Vale para multa, juros, percentuais, reajuste e quantidade.
 * Rateio e parcelas não arredondam: alocam o resíduo de centavos (maior resto; parcela: resto na 1ª).
 */
describe('F3-ARRED: arredondamento NBR 5891 nas contas de dinheiro', () => {
  it.each([
    // [descrição, centavos, bp, esperado]
    ['R$ 0,125 → R$ 0,12 (2,5 % de R$ 5,00; 2 é par, fica)', 500, 250, 12],
    ['R$ 0,135 → R$ 0,14 (2,7 % de R$ 5,00; 3 é ímpar, sobe)', 500, 270, 14],
    ['R$ 0,145 → R$ 0,14 (2,9 % de R$ 5,00)', 500, 290, 14],
    ['−R$ 0,125 → −R$ 0,12 (negativo, mesmo critério)', -500, 250, -12],
    ['−R$ 0,135 → −R$ 0,14', -500, 270, -14],
    ['R$ 0,005 → R$ 0,00 (0 é par)', 50, 100, 0],
    ['R$ 0,015 → R$ 0,02', 150, 100, 2],
    ['sem empate: R$ 0,12525 → R$ 0,13 (5 seguido de 25: sobe)', 501, 250, 13],
    ['sem empate: R$ 0,12475 → R$ 0,12', 499, 250, 12],
    ['sem empate: R$ 26,666… → R$ 26,67', 266_667, 100, 2667],
    ['valor grande no empate: 49.999.999.999.998,5 → …998 (par)', MAX_MONEY_CENTS - 2, 5000, 49_999_999_999_998],
    ['valor grande no empate: 49.999.999.999.999,5 → 50.000.000.000.000 (ímpar sobe)', MAX_MONEY_CENTS, 5000, 50_000_000_000_000],
  ])('applyBp: %s', (_label, cents, bp, expected) => {
    expect(applyBp(cents, bp)).toBe(expected);
  });

  it.each([
    // [descrição, base, bp ao mês, dias, esperado]
    ['0,5 centavo → 0 (R$ 15,00 a 1 % a.m. por 1 dia)', 1500, 100, 1, 0],
    ['1,5 centavo → 2', 4500, 100, 1, 2],
    ['2,5 centavos → 2 (R$ 75,00, 1 dia)', 7500, 100, 1, 2],
    ['52,5 centavos → 52 (R$ 52,50 a 1 % a.m. por 30 dias)', 5250, 100, 30, 52],
    ['sem empate: 26,67 → 27', 40_000, 100, 2, 27],
    ['sem empate: 0,4997 → 0', 1499, 100, 1, 0],
    ['sem empate: 23,75 → 24', 4750, 100, 15, 24],
    ['base no limite do inteiro seguro, empate (…494,5 → …494)', 9_007_199_254_740_989, 10_000, 15, 4_503_599_627_370_494],
    ['base no limite do inteiro seguro, empate (…495,5 → …496)', 9_007_199_254_740_991, 10_000, 15, 4_503_599_627_370_496],
  ])('proRataInterest: %s', (_label, base, bp, days, expected) => {
    expect(proRataInterest(base, bp, days)).toBe(expected);
  });

  it.each([
    // [unitário em centavos, quantidade, esperado]
    [25, '0.5', 12], // 12,5 → 12
    [35, '0.5', 18], // 17,5 → 18
    [-25, '0.5', -12],
    [25, '-0.5', -12],
    [2, '0.2500', 0], // 0,5 → 0
    [6, '0.2500', 2], // 1,5 → 2
    [1999, '1.0005', 2000], // 1999,9995 → 2000 (sem empate)
    [1000, '0.00125', null], // 5 casas: recusado (não arredonda calado)
  ])('multiplyQuantity(%i, %j) → %j', (unit, quantity, expected) => {
    if (expected === null) expect(() => multiplyQuantity(unit, quantity)).toThrow('QUANTITY_PRECISION');
    else expect(multiplyQuantity(unit, quantity)).toBe(expected);
  });

  it.each([
    // reajuste: centavos × (1 + p/100)
    [25, '50', 38], // 37,5 → 38
    [5, '50', 8], // 7,5 → 8
    [3, '50', 4], // 4,5 → 4
    [-3, '50', -4],
    [1000, '4.832100', 1048], // 1048,321 → 1048 (sem empate)
  ])('applyPercentDecimal(%i, %j) → %i', (cents, percent, expected) => {
    expect(applyPercentDecimal(cents, percent)).toBe(expected);
  });

  it('título real vencido: R$ 125,25, multa 2 % e juros 1 % a.m. por 2 dias → multa R$ 2,50 (250,5 → 250) e juros R$ 0,08', () => {
    // 10/03/2027 é quarta-feira (dia útil); pago em 12/03/2027: 2 dias de atraso.
    expect(computeAmountDue({ openCents: 12_525, dueDate: '2027-03-10', payDate: '2027-03-12', terms: DEFAULT_CHARGE_TERMS })).toEqual({
      principalCents: 12_525, fineCents: 250, interestCents: 8, discountCents: 0, totalCents: 12_783, lateDays: 2,
    });
  });

  it('título real vencido: R$ 75,00 por 1 dia → juros 2,5 centavos viram R$ 0,02 (2 é par)', () => {
    expect(computeAmountDue({ openCents: 7500, dueDate: '2027-03-10', payDate: '2027-03-11', terms: DEFAULT_CHARGE_TERMS })).toMatchObject({
      fineCents: 150, interestCents: 2, totalCents: 7652,
    });
  });
});

describe('F3-ARRED: rateio e parcelas somam exatamente o total (resíduo determinístico)', () => {
  it('maior resto; no empate dos restos, o menor índice leva o centavo', () => {
    expect(allocateProportionally(1000, [1, 1, 1])).toEqual([334, 333, 333]);
    expect(allocateProportionally(-1000, [1, 1, 1])).toEqual([-334, -333, -333]);
    expect(allocateProportionally(100, [1, 2, 3])).toEqual([17, 33, 50]); // 16,67 / 33,33 / 50
    expect(allocateProportionally(5, [1, 1, 1, 1, 1, 1])).toEqual([1, 1, 1, 1, 1, 0]);
    expect(allocateProportionally(1, [0, 1, 1])).toEqual([0, 1, 0]);
  });

  it('a soma bate no centavo em qualquer total e pesos (inclusive no teto do dinheiro)', () => {
    const totals = [1, 7, 99, 1000, 12_345, 99_999, -12_345, MAX_MONEY_CENTS, -MAX_MONEY_CENTS];
    const weightSets = [[1], [1, 1], [1, 1, 1], [3, 7], [2, 3, 5, 7, 11], [9_000_000_000_000, 1], [1, 0, 1], [123_456_789, 987_654_321, 1]];
    for (const total of totals) {
      for (const weights of weightSets) {
        const shares = allocateProportionally(total, weights);
        expect(shares.reduce((sum, share) => sum + share, 0)).toBe(total);
        shares.forEach((share, index) => {
          expect(Number.isSafeInteger(share)).toBe(true);
          if (weights[index] === 0) expect(share).toBe(0);
          else expect(Math.sign(share) === 0 || Math.sign(share) === Math.sign(total)).toBe(true);
        });
      }
    }
  });

  it('é determinístico: a mesma entrada dá sempre o mesmo rateio', () => {
    const first = allocateProportionally(1_000_001, [7, 13, 13, 7]);
    for (let round = 0; round < 5; round += 1) expect(allocateProportionally(1_000_001, [7, 13, 13, 7])).toEqual(first);
  });

  it('parcelas: os centavos que sobram vão para a 1ª parcela', () => {
    expect(splitInstallments(1000, 3)).toEqual([334, 333, 333]);
    expect(splitInstallments(100, 7)).toEqual([16, 14, 14, 14, 14, 14, 14]);
    expect(splitInstallments(MAX_MONEY_CENTS, 4).reduce((sum, part) => sum + part, 0)).toBe(MAX_MONEY_CENTS);
  });
});
