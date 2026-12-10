import { describe, expect, it } from 'vitest';

import { accumulate, applyAccumulatedPercent } from '../api/src/recurring-contracts/index.js';
import { MoneyError, applyPercentDecimal } from '../shared/src/money.js';
import { RecurrenceError, adjustmentDue } from '../shared/src/recurrence.js';

import type { ContractAdjustment } from '../shared/src/recurrence.js';

/*
 * F2-D1: reajuste do contrato recorrente. Acumulado do índice = Π(1 + p) − 1 com 6 casas, sem
 * float (frações exatas em BigInt); aplicação no valor com "meio para cima" pela função de
 * money.ts; aniversário só a partir do 2º ano do contrato.
 */
function codeOf(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    return (error as { code?: string }).code ?? 'SEM_CODIGO';
  }
  return 'NO_ERROR';
}

describe('accumulate', () => {
  it('12 meses de 0,5 % acumulam 6,167781 %', () => {
    expect(accumulate(Array.from({ length: 12 }, () => '0.5'))).toBe('6.167781');
  });

  it('nenhum mês acumula zero; um mês acumula o próprio valor com 6 casas', () => {
    expect(accumulate([])).toBe('0.000000');
    expect(accumulate(['0.42'])).toBe('0.420000');
  });

  it('meses negativos (deflação) entram no produto', () => {
    // 1,0042 × 0,999 = 1,0031958 → 0,31958 %
    expect(accumulate(['0.42', '-0.10'])).toBe('0.319580');
    expect(accumulate(['-0.5', '-0.5'])).toBe('-0.997500');
  });

  it('arredonda a 6ª casa pela NBR 5891 (F3-FIX9, L-11: empate → par), sem float', () => {
    // 1,000001 × 1,000001 = 1,000002000001 → 0,0002000001 % → 0,000200
    expect(accumulate(['0.0001', '0.0001'])).toBe('0.000200');
    // 1,0005 × 1,00001 = 1,000510005 → 0,0510005 % → empate: 0,051000 (0 é par; antes, meio para cima, 0,051001)
    expect(accumulate(['0.05', '0.001'])).toBe('0.051000');
    // 0,9995 × 0,99999 = 0,999490005 → −0,0509995 % → −0,051000 (truncar daria −0,050999)
    expect(accumulate(['-0.05', '-0.001'])).toBe('-0.051000');
  });

  it('aceita vírgula decimal (o SGS às vezes manda "1,23")', () => {
    expect(accumulate(['1,23'])).toBe('1.230000');
  });

  it('recusa percentual inválido, de −100 % para baixo ou com mais de 6 casas', () => {
    expect(codeOf(() => accumulate(['abc']))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate(['-100']))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate(['-150.5']))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate(['0.1234567']))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate(['1e2']))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate([0.5 as unknown as string]))).toBe('ADJUSTMENT_PERCENT_INVALID');
    expect(codeOf(() => accumulate(Array.from({ length: 1201 }, () => '0.1')))).toBe('ADJUSTMENT_PERCENT_INVALID');
  });
});

describe('applyAccumulatedPercent', () => {
  it('R$ 1.000,00 com 4,8321 % vira R$ 1.048,32', () => {
    expect(applyAccumulatedPercent(100_000, '4.832100')).toBe(104_832);
    expect(applyAccumulatedPercent(100_000, '4.8321')).toBe(104_832);
  });

  it('meio para cima: R$ 3,33 + 1,5 % = 3,37995 → R$ 3,38; deflação reduz', () => {
    expect(applyAccumulatedPercent(333, '1.5')).toBe(338);
    expect(applyAccumulatedPercent(100_000, '-1.5')).toBe(98_500);
    expect(applyAccumulatedPercent(100_000, '0.000000')).toBe(100_000);
  });

  it('o resultado do acumulado de 12 × 0,5 % sobre R$ 1.234,56', () => {
    // 123456 × 1,06167781 = 131070,49… → R$ 1.310,70
    expect(applyAccumulatedPercent(123_456, accumulate(Array.from({ length: 12 }, () => '0.5')))).toBe(131_070);
  });

  it('recusa percentual inválido e valor fora da faixa do numeric(14,2)', () => {
    expect(codeOf(() => applyAccumulatedPercent(100, 'x'))).toBe('PERCENT_INVALID');
    expect(codeOf(() => applyAccumulatedPercent(100, '-100'))).toBe('PERCENT_INVALID');
    expect(codeOf(() => applyAccumulatedPercent(99_999_999_999_999, '10'))).toBe('MONEY_OUT_OF_RANGE');
    expect(codeOf(() => applyAccumulatedPercent(1.5, '10'))).toBe('MONEY_INVALID');
  });
});

describe('applyPercentDecimal (money.ts)', () => {
  it('soma o percentual decimal ao valor, com meio para cima afastando do zero', () => {
    expect(applyPercentDecimal(100_000, '4.8321')).toBe(104_832);
    expect(applyPercentDecimal(-333, '1.5')).toBe(-338);
    expect(applyPercentDecimal(0, '50')).toBe(0);
  });

  it('erros são MoneyError', () => {
    try {
      applyPercentDecimal(100, '1.2.3');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MoneyError);
      expect((error as MoneyError).code).toBe('PERCENT_INVALID');
    }
  });
});

describe('adjustmentDue', () => {
  const ipcaMarch: ContractAdjustment = { mode: 'indice', index: 'ipca', month: 3 };
  const contract = (startDate: string, adjustment: ContractAdjustment) => ({ billing: { startDate }, adjustment });

  it('mês do reajuste no 1º ano → false; no aniversário do 2º ano em diante → true', () => {
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2027-03')).toBe(false);
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2028-03')).toBe(true);
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2029-03')).toBe(true);
  });

  it('fora do mês do reajuste → false', () => {
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2028-04')).toBe(false);
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2028-02')).toBe(false);
  });

  it('mês do reajuste antes de completar 12 meses ainda é 1º ano', () => {
    const january: ContractAdjustment = { mode: 'percentual_fixo', percentBp: 500, month: 1 };
    expect(adjustmentDue(contract('2027-12-01', january), '2028-01')).toBe(false);
    expect(adjustmentDue(contract('2027-12-01', january), '2029-01')).toBe(true);
    const june: ContractAdjustment = { mode: 'indice', index: 'igpm', month: 6 };
    expect(adjustmentDue(contract('2027-01-15', june), '2027-06')).toBe(false);
    expect(adjustmentDue(contract('2027-01-15', june), '2028-06')).toBe(true);
  });

  it('sem reajuste nunca é devido; competência antes do início também não', () => {
    expect(adjustmentDue(contract('2027-03-10', null), '2028-03')).toBe(false);
    expect(adjustmentDue(contract('2027-03-10', ipcaMarch), '2026-03')).toBe(false);
  });

  it('recusa competência ou mês inválidos', () => {
    expect(codeOf(() => adjustmentDue(contract('2027-03-10', ipcaMarch), '2028-3'))).toBe('RECURRENCE_DATE_INVALID');
    expect(codeOf(() => adjustmentDue(contract('2027-03-10', { mode: 'indice', index: 'ipca', month: 13 }), '2028-03'))).toBe('RECURRENCE_INVALID');
    expect(() => adjustmentDue(contract('2027-02-30', ipcaMarch), '2028-03')).toThrow(RecurrenceError);
  });
});
