import { describe, expect, it } from 'vitest';

import { RecurrenceError, billingDates, competenceOf } from '../shared/src/recurrence.js';

import type { BillingFrequency, ContractEnd, RecurrenceErrorCode } from '../shared/src/recurrence.js';

/*
 * F2-D1: calendário do contrato recorrente (backend/shared/src/recurrence.ts). Datas em
 * `AAAA-MM-DD`, sem fuso: dia 31 vira o último dia do mês, 29/02 vira 28/02 no ano comum, e o fim
 * do contrato (sem fim, até data ou N vezes) é respeitado.
 */
type Input = { startDate: string; dayOfMonth: number; frequency: BillingFrequency; end: ContractEnd; alreadyGenerated: number };

const monthly = (startDate: string, dayOfMonth: number, end: ContractEnd = { mode: 'sem_fim' }, alreadyGenerated = 0): Input => ({
  startDate, dayOfMonth, frequency: 'mensal', end, alreadyGenerated,
});

function codeOf(work: () => unknown): RecurrenceErrorCode | 'NO_ERROR' {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(RecurrenceError);
    return (error as RecurrenceError).code;
  }
  return 'NO_ERROR';
}

describe('billingDates', () => {
  it('mensal no dia 31 a partir de 31/01/2027: 31/01, 28/02, 31/03 (e 30/04 em seguida)', () => {
    const input = monthly('2027-01-31', 31);
    expect(billingDates(input, '2027-01-31', 3)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(billingDates(input, '2027-01-31', 4)[3]).toBe('2027-04-30');
  });

  it('o dia curto de um mês não "puxa" os seguintes: depois de 28/02 volta ao dia 31', () => {
    expect(billingDates(monthly('2027-01-31', 31), '2027-01-01', 6)).toEqual([
      '2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30', '2027-05-31', '2027-06-30',
    ]);
  });

  it('fevereiro de ano bissexto tem 29', () => {
    expect(billingDates(monthly('2028-01-30', 30), '2028-01-01', 2)).toEqual(['2028-01-30', '2028-02-29']);
  });

  it('n_vezes 3 para na terceira cobrança, mesmo pedindo mais', () => {
    const input = monthly('2027-01-10', 10, { mode: 'n_vezes', count: 3 });
    expect(billingDates(input, '2027-01-01', 12)).toEqual(['2027-01-10', '2027-02-10', '2027-03-10']);
  });

  it('n_vezes conta as já geradas: com 2 geradas falta só a terceira; com 3, nenhuma', () => {
    expect(billingDates(monthly('2027-01-10', 10, { mode: 'n_vezes', count: 3 }, 2), '2027-01-01', 12)).toEqual(['2027-03-10']);
    expect(billingDates(monthly('2027-01-10', 10, { mode: 'n_vezes', count: 3 }, 3), '2027-01-01', 12)).toEqual([]);
  });

  it('ate_data 15/06/2027 com vencimento dia 30: a de 30/05 sai, a de 30/06 não', () => {
    const dates = billingDates(monthly('2027-01-30', 30, { mode: 'ate_data', date: '2027-06-15' }), '2027-01-01', 24);
    expect(dates).toEqual(['2027-01-30', '2027-02-28', '2027-03-30', '2027-04-30', '2027-05-30']);
    expect(dates).not.toContain('2027-06-30');
  });

  it('ate_data no próprio dia do vencimento inclui a cobrança daquele dia', () => {
    expect(billingDates(monthly('2027-01-05', 5, { mode: 'ate_data', date: '2027-03-05' }), '2027-01-01', 24))
      .toEqual(['2027-01-05', '2027-02-05', '2027-03-05']);
  });

  it('sem_fim com limit 24 devolve exatamente 24 datas em ordem', () => {
    const dates = billingDates(monthly('2027-01-15', 15), '2027-01-01', 24);
    expect(dates).toHaveLength(24);
    expect(dates[0]).toBe('2027-01-15');
    expect(dates[23]).toBe('2028-12-15');
    expect([...dates].sort()).toEqual(dates);
  });

  it('anual em 29/02/2028 → 28/02/2029 … e volta a 29/02 em 2032', () => {
    const input: Input = { startDate: '2028-02-29', dayOfMonth: 29, frequency: 'anual', end: { mode: 'sem_fim' }, alreadyGenerated: 0 };
    expect(billingDates(input, '2028-01-01', 5)).toEqual(['2028-02-29', '2029-02-28', '2030-02-28', '2031-02-28', '2032-02-29']);
  });

  it('bimestral, trimestral e semestral andam 2, 3 e 6 meses', () => {
    const base = { startDate: '2027-01-10', dayOfMonth: 10, end: { mode: 'sem_fim' } as ContractEnd, alreadyGenerated: 0 };
    expect(billingDates({ ...base, frequency: 'bimestral' }, '2027-01-01', 3)).toEqual(['2027-01-10', '2027-03-10', '2027-05-10']);
    expect(billingDates({ ...base, frequency: 'trimestral' }, '2027-01-01', 3)).toEqual(['2027-01-10', '2027-04-10', '2027-07-10']);
    expect(billingDates({ ...base, frequency: 'semestral' }, '2027-01-01', 3)).toEqual(['2027-01-10', '2027-07-10', '2028-01-10']);
  });

  it('início depois do dia de vencimento: a primeira cobrança cai no período seguinte', () => {
    expect(billingDates(monthly('2027-01-20', 10), '2027-01-01', 2)).toEqual(['2027-02-10', '2027-03-10']);
    // n_vezes conta a partir da primeira cobrança real (não da que cairia antes do início).
    expect(billingDates(monthly('2027-01-20', 10, { mode: 'n_vezes', count: 2 }), '2027-01-01', 12)).toEqual(['2027-02-10', '2027-03-10']);
  });

  it('`from` corta as datas anteriores sem mudar a série (contrato longo começa no mês pedido)', () => {
    expect(billingDates(monthly('2027-01-31', 31), '2027-05-01', 2)).toEqual(['2027-05-31', '2027-06-30']);
    expect(billingDates(monthly('2027-01-31', 31), '2027-05-31', 1)).toEqual(['2027-05-31']);
    expect(billingDates(monthly('2027-01-31', 31), '2127-01-01', 1)).toEqual(['2127-01-31']);
  });

  it('limit 0 devolve vazio; ate_data antes do início devolve vazio', () => {
    expect(billingDates(monthly('2027-01-10', 10), '2027-01-01', 0)).toEqual([]);
    expect(billingDates(monthly('2027-03-10', 10, { mode: 'ate_data', date: '2027-03-01' }), '2027-01-01', 12)).toEqual([]);
  });

  it('recusa entrada inválida com código (nunca devolve datas erradas)', () => {
    expect(codeOf(() => billingDates(monthly('2027-02-30', 10), '2027-01-01', 1))).toBe('RECURRENCE_DATE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10), '2027-1-1', 1))).toBe('RECURRENCE_DATE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 0), '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 32), '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10.5), '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates({ ...monthly('2027-01-10', 10), frequency: 'semanal' as BillingFrequency }, '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10, { mode: 'n_vezes', count: 0 }), '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10, { mode: 'ate_data', date: '2027-13-01' }), '2027-01-01', 1))).toBe('RECURRENCE_DATE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10, { mode: 'sem_fim' }, -1), '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10), '2027-01-01', -1))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates(monthly('2027-01-10', 10), '2027-01-01', 5000))).toBe('RECURRENCE_INVALID');
    expect(codeOf(() => billingDates({ ...monthly('2027-01-10', 10), end: { mode: 'outro' } as unknown as ContractEnd }, '2027-01-01', 1))).toBe('RECURRENCE_INVALID');
  });
});

describe('competenceOf', () => {
  it('devolve AAAA-MM da data', () => {
    expect(competenceOf('2027-03-15')).toBe('2027-03');
    expect(competenceOf('2028-12-31')).toBe('2028-12');
  });

  it('recusa data inválida', () => {
    expect(codeOf(() => competenceOf('2027-02-29'))).toBe('RECURRENCE_DATE_INVALID');
    expect(codeOf(() => competenceOf('março'))).toBe('RECURRENCE_DATE_INVALID');
  });
});
