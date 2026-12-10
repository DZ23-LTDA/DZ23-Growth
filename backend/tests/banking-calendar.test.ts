import { describe, expect, it } from 'vitest';

import { BankingCalendarError, bankingHolidays, isBankingDay, nextBankingDay } from '../shared/src/banking-calendar.js';

/*
 * F3-A2: dias sem expediente bancário nacional. Feriados fixos + Carnaval (segunda e terça),
 * Sexta-feira Santa e Corpus Christi a partir da Páscoa (Meeus/Jones/Butcher).
 */

describe('bankingHolidays', () => {
  it('2027: móveis e fixos do plano', () => {
    const holidays = bankingHolidays(2027);
    for (const day of ['2027-02-08', '2027-02-09', '2027-03-26', '2027-05-27', '2027-11-20']) {
      expect(holidays.has(day)).toBe(true);
    }
    for (const day of ['2027-01-01', '2027-04-21', '2027-05-01', '2027-09-07', '2027-10-12', '2027-11-02', '2027-11-15', '2027-12-25']) {
      expect(holidays.has(day)).toBe(true);
    }
    expect(holidays.size).toBe(13);
    expect(holidays.has('2027-02-10')).toBe(false); // quarta-feira de cinzas não entra
  });

  it('Páscoa de outros anos conferida (2024, 2025, 2026, 2038)', () => {
    // Páscoa: 2024-03-31, 2025-04-20, 2026-04-05, 2038-04-25 → Sexta-feira Santa dois dias antes.
    expect(bankingHolidays(2024).has('2024-03-29')).toBe(true);
    expect(bankingHolidays(2025).has('2025-04-18')).toBe(true);
    expect(bankingHolidays(2026).has('2026-04-03')).toBe(true);
    expect(bankingHolidays(2026).has('2026-02-16')).toBe(true);
    expect(bankingHolidays(2026).has('2026-06-04')).toBe(true);
    expect(bankingHolidays(2038).has('2038-04-23')).toBe(true);
  });

  it('20 de novembro só vira feriado nacional a partir de 2024 (Lei 14.759/2023)', () => {
    expect(bankingHolidays(2023).has('2023-11-20')).toBe(false);
    expect(bankingHolidays(2024).has('2024-11-20')).toBe(true);
  });

  it('conjunto imutável e ano inválido recusado', () => {
    const holidays = bankingHolidays(2027) as Set<string>;
    expect(() => holidays.add('2027-06-01')).toThrow();
    expect(bankingHolidays(2027).has('2027-06-01')).toBe(false);
    expect(() => bankingHolidays(1500)).toThrow(BankingCalendarError);
    expect(() => bankingHolidays(2027.5)).toThrow(BankingCalendarError);
  });
});

describe('isBankingDay / nextBankingDay', () => {
  it('fim de semana e feriado não são dias úteis', () => {
    expect(isBankingDay('2027-03-10')).toBe(true); // quarta
    expect(isBankingDay('2027-03-13')).toBe(false); // sábado
    expect(isBankingDay('2027-03-14')).toBe(false); // domingo
    expect(isBankingDay('2027-03-26')).toBe(false); // Sexta-feira Santa
  });

  it('próximo dia útil (o próprio dia se já for útil)', () => {
    expect(nextBankingDay('2027-03-10')).toBe('2027-03-10');
    expect(nextBankingDay('2027-03-13')).toBe('2027-03-15');
    expect(nextBankingDay('2027-02-06')).toBe('2027-02-10'); // sábado + Carnaval
    expect(nextBankingDay('2027-12-25')).toBe('2027-12-27');
    expect(nextBankingDay('2027-12-31')).toBe('2027-12-31'); // sexta, útil
    expect(nextBankingDay('2028-01-01')).toBe('2028-01-03'); // virada de ano: sábado feriado
  });

  it('data inválida recusada', () => {
    expect(() => isBankingDay('2027-02-29')).toThrow(BankingCalendarError);
    expect(() => nextBankingDay('2027/03/10')).toThrow(BankingCalendarError);
  });
});
