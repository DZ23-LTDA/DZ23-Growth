import { describe, expect, it } from 'vitest';

import {
  BusinessDateError,
  DEFAULT_BUSINESS_TIME_ZONE,
  businessDateOf,
  businessHourOf,
  businessToday,
  isBusinessTimeZone,
  localTimeOf,
  msUntilNextBusinessDay,
  zonedInstant,
} from '../shared/src/business-date.js';
import { businessToday as financeBusinessToday } from '../shared/src/finance.js';

/*
 * F3-FUSO (ADR-0002 D-01, REQ-F3-049): a data de negócio é derivada do instante (UTC) NO FUSO DA EMPRESA.
 * Uma função só (`businessToday`/`businessDateOf`); o relógio é sempre passado por quem chama.
 */
describe('F3-FUSO: data de negócio no fuso da empresa', () => {
  it('virada do dia em Rio Branco (UTC−5) × São Paulo (UTC−3): 23h30 de Rio Branco é "hoje" lá e "amanhã" em UTC e em SP', () => {
    const instant = new Date('2026-12-11T04:30:00.000Z');
    expect(instant.toISOString().slice(0, 10)).toBe('2026-12-11');
    expect(businessToday(instant, 'America/Rio_Branco')).toBe('2026-12-10');
    expect(localTimeOf(instant, 'America/Rio_Branco')).toEqual({ date: '2026-12-10', hour: 23, minute: 30, weekday: 4 });
    expect(businessToday(instant, 'America/Sao_Paulo')).toBe('2026-12-11');
    expect(businessToday(instant)).toBe('2026-12-11');
  });

  it('Fernando de Noronha (UTC−2) vira o dia uma hora antes de São Paulo', () => {
    const instant = new Date('2026-12-11T02:30:00.000Z');
    expect(businessToday(instant, 'America/Noronha')).toBe('2026-12-11');
    expect(businessHourOf(instant, 'America/Noronha')).toBe(0);
    expect(businessToday(instant, 'America/Sao_Paulo')).toBe('2026-12-10');
    expect(businessHourOf(instant, 'America/Sao_Paulo')).toBe(23);
  });

  it('Manaus, Cuiabá, Campo Grande, Porto Velho e Boa Vista (UTC−4); Eirunepé (UTC−5); sem horário de verão', () => {
    const instant = new Date('2027-01-15T12:00:00.000Z');
    for (const zone of ['America/Manaus', 'America/Cuiaba', 'America/Campo_Grande', 'America/Porto_Velho', 'America/Boa_Vista']) {
      expect(businessHourOf(instant, zone)).toBe(8);
    }
    expect(businessHourOf(instant, 'America/Eirunepe')).toBe(7);
    expect(businessHourOf(new Date('2027-07-15T12:00:00.000Z'), 'America/Sao_Paulo')).toBe(9);
    expect(businessHourOf(new Date('2027-01-15T12:00:00.000Z'), 'America/Sao_Paulo')).toBe(9);
  });

  it('padrão é America/Sao_Paulo; a de finance.ts é a mesma função (aceita o fuso)', () => {
    const instant = new Date('2026-12-11T04:30:00.000Z');
    expect(DEFAULT_BUSINESS_TIME_ZONE).toBe('America/Sao_Paulo');
    expect(financeBusinessToday(instant)).toBe('2026-12-11');
    expect(financeBusinessToday(instant, 'America/Rio_Branco')).toBe('2026-12-10');
    expect(businessDateOf(instant, 'America/Rio_Branco')).toBe('2026-12-10');
  });

  it('só nome IANA Área/Lugar: recusa abreviação, deslocamento, POSIX e texto livre', () => {
    for (const zone of ['America/Sao_Paulo', 'America/Rio_Branco', 'America/Noronha', 'America/Manaus', 'America/Argentina/Buenos_Aires', 'Europe/Lisbon']) {
      expect(isBusinessTimeZone(zone)).toBe(true);
    }
    for (const zone of ['', 'BRT', '-03', 'UTC-3', 'UTC', 'GMT+3', 'Etc/GMT+3x', 'America/Nao_Existe', 'america/sao_paulo', 'America/Sao Paulo', 'x'.repeat(80), 42, null]) {
      expect(isBusinessTimeZone(zone)).toBe(false);
    }
    expect(() => businessToday(new Date(), 'BRT')).toThrow(BusinessDateError);
    expect(() => businessToday(new Date('x'), 'America/Manaus')).toThrow(BusinessDateError);
  });

  it('zonedInstant: 8h de Manaus e meia-noite de Rio Branco e de Noronha em UTC', () => {
    expect(zonedInstant('2026-12-10', 8 * 60, 'America/Manaus').toISOString()).toBe('2026-12-10T12:00:00.000Z');
    expect(zonedInstant('2026-12-10', 0, 'America/Rio_Branco').toISOString()).toBe('2026-12-10T05:00:00.000Z');
    expect(zonedInstant('2026-12-10', 0, 'America/Noronha').toISOString()).toBe('2026-12-10T02:00:00.000Z');
    expect(zonedInstant('2026-12-10', 20 * 60, 'America/Sao_Paulo').toISOString()).toBe('2026-12-10T23:00:00.000Z');
  });

  it('msUntilNextBusinessDay: até a meia-noite local da empresa', () => {
    const instant = new Date('2026-12-11T04:30:00.000Z');
    expect(msUntilNextBusinessDay(instant, 'America/Rio_Branco')).toBe(30 * 60_000);
    expect(msUntilNextBusinessDay(instant, 'America/Sao_Paulo')).toBe(22.5 * 3_600_000);
    expect(msUntilNextBusinessDay(new Date('2026-12-11T02:00:00.000Z'), 'America/Noronha')).toBe(24 * 3_600_000);
  });
});
