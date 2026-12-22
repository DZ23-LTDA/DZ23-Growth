import { describe, expect, it } from 'vitest';

import { dueOccurrences, nextOccurrences, occurrenceInstant } from '../api/src/reports/schedules/occurrences.js';

import type { ScheduleRule } from '../api/src/reports/schedules/occurrences.js';

/*
 * F6-E1 (REQ-F6-018, REQ-F6-020; ADR-0009 §2.9, decisão 6): ocorrências no fuso do agendamento. Valores fechados à mão no plano.
 */
const SP = 'America/Sao_Paulo';
const semanal: ScheduleRule = { frequency: 'semanal', weekday: 1, monthDay: null, localTime: '08:00' };
const instants = (rule: ScheduleRule, after: string, n: number, timeZone = SP) => nextOccurrences(rule, new Date(after), timeZone, n).map((item) => item.at.toISOString());

describe('F6-E1: próximas ocorrências', () => {
  it('semanal, segunda, 08:00 em São Paulo', () => {
    expect(instants(semanal, '2026-12-20T12:00:00Z', 3)).toEqual(['2026-12-21T11:00:00.000Z', '2026-12-28T11:00:00.000Z', '2027-01-04T11:00:00.000Z']);
    expect(nextOccurrences(semanal, new Date('2026-12-20T12:00:00Z'), SP, 1)[0]!.key).toBe('2026-12-21T08:00');
  });

  it('domingo é o dia 7 da semana', () => {
    expect(instants({ ...semanal, weekday: 7 }, '2026-12-21T12:00:00Z', 1)).toEqual(['2026-12-27T11:00:00.000Z']);
  });

  it('mensal, dia 28, a partir de 2027-02-01', () => {
    expect(instants({ frequency: 'mensal', weekday: null, monthDay: 28, localTime: '08:00' }, '2027-02-01T00:00:00Z', 2)).toEqual(['2027-02-28T11:00:00.000Z', '2027-03-28T11:00:00.000Z']);
  });

  it('diária 07:30 → 10:30Z; o fuso é o do agendamento (Manaus → 11:30Z)', () => {
    const diaria: ScheduleRule = { frequency: 'diaria', weekday: null, monthDay: null, localTime: '07:30' };
    expect(instants(diaria, '2026-12-21T00:00:00Z', 2)).toEqual(['2026-12-21T10:30:00.000Z', '2026-12-22T10:30:00.000Z']);
    expect(instants(diaria, '2026-12-21T00:00:00Z', 1, 'America/Manaus')).toEqual(['2026-12-21T11:30:00.000Z']);
  });

  it('estritamente depois do instante dado; perto da meia-noite a data é a local, não a UTC', () => {
    expect(instants(semanal, '2026-12-21T11:00:00Z', 1)).toEqual(['2026-12-28T11:00:00.000Z']);
    const tarde: ScheduleRule = { frequency: 'diaria', weekday: null, monthDay: null, localTime: '23:30' };
    // 01:00Z do dia 22 ainda é 22:00 do dia 21 em São Paulo.
    expect(nextOccurrences(tarde, new Date('2026-12-22T01:00:00Z'), SP, 1)[0]).toEqual({ key: '2026-12-21T23:30', at: new Date('2026-12-22T02:30:00Z') });
  });
});

describe('F6-E1: ocorrências vencidas (só a mais recente é enviada)', () => {
  const regra = { ...semanal, timeZone: SP };

  it('worker parado três semanas: envia só 2027-01-11; as anteriores são perdidas', () => {
    const due = dueOccurrences(regra, '2026-12-21T08:00', new Date('2027-01-11T12:00:00Z'));
    expect(due.send?.key).toBe('2027-01-11T08:00');
    expect(due.missed.map((item) => item.key)).toEqual(['2026-12-28T08:00', '2027-01-04T08:00']);
  });

  it('nada vencido → nada a enviar; no instante exato já vence', () => {
    expect(dueOccurrences(regra, '2026-12-21T08:00', new Date('2026-12-28T10:59:59Z'))).toEqual({ send: null, missed: [] });
    expect(dueOccurrences(regra, '2026-12-21T08:00', new Date('2026-12-28T11:00:00Z')).send?.key).toBe('2026-12-28T08:00');
  });

  it('a partir de um instante (a próxima ocorrência gravada) dá o mesmo resultado', () => {
    const due = dueOccurrences(regra, new Date('2026-12-28T10:59:59.999Z'), new Date('2027-01-11T12:00:00Z'));
    expect([due.missed.map((item) => item.key), due.send?.key]).toEqual([['2026-12-28T08:00', '2027-01-04T08:00'], '2027-01-11T08:00']);
  });

  it('a chave volta ao instante; chave fora do formato lança', () => {
    expect(occurrenceInstant('2026-12-21T08:00', SP).toISOString()).toBe('2026-12-21T11:00:00.000Z');
    expect(() => occurrenceInstant('21/12/2026 08:00', SP)).toThrow();
  });
});
