import { afterEach, describe, expect, it } from 'vitest';

import {
  AppointmentError,
  coverageOf,
  dayBounds,
  freeSlots,
  validateWorkingIntervals,
  workingWindows,
} from '../api/src/appointments/index.js';

import type { WorkingInterval } from '../api/src/appointments/index.js';

/*
 * F5-E2: horários livres e expediente (funções puras de `availability.ts`). Tudo em instantes UTC; o expediente é hora
 * local no fuso IANA do profissional; nada depende do relógio nem do fuso do servidor (o teste troca `process.env.TZ`).
 * 14/12/2026 é segunda-feira (dia da semana 1); 15/12/2026, terça (2).
 */
const SP = 'America/Sao_Paulo'; // UTC−3, sem horário de verão
const MANAUS = 'America/Manaus'; // UTC−4
const NORONHA = 'America/Noronha'; // UTC−2
const ms = (iso: string) => Date.parse(iso);
const interval = (start: string, end: string) => ({ start: ms(start), end: ms(end) });
const hours = (weekday: number, from: string, to: string): WorkingInterval => {
  const minute = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
  return { weekday, startMinute: minute(from), endMinute: minute(to) };
};
const starts = (slots: Array<{ startsAt: string }>) => slots.map((slot) => slot.startsAt);

const originalTz = process.env.TZ;
afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

describe('F5-E2: horários livres', () => {
  it('horários livres respeitam expediente, folga e o fuso do estabelecimento (08:00–12:00 em São Paulo, 09:00–10:00 ocupado, 60 min → 08:00, 10:00, 11:00)', () => {
    const slots = freeSlots({
      date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '12:00')],
      busy: [interval('2026-12-14T12:00:00.000Z', '2026-12-14T13:00:00.000Z')], timeOff: [],
    });
    expect(starts(slots)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T13:00:00.000Z', '2026-12-14T14:00:00.000Z']);
    expect(slots[0]).toEqual({ startsAt: '2026-12-14T11:00:00.000Z', endsAt: '2026-12-14T12:00:00.000Z' });

    const withTimeOff = freeSlots({
      date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '12:00')],
      busy: [interval('2026-12-14T12:00:00.000Z', '2026-12-14T13:00:00.000Z')],
      timeOff: [interval('2026-12-14T14:00:00.000Z', '2026-12-14T15:00:00.000Z')],
    });
    expect(starts(withTimeOff)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T13:00:00.000Z']);
  });

  it('encostado não ocupa (fim = início) e o ocupado fora de passo não esconde o horário logo depois', () => {
    const touching = freeSlots({
      date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '10:00')],
      busy: [interval('2026-12-14T10:00:00.000Z', '2026-12-14T11:00:00.000Z'), interval('2026-12-14T13:00:00.000Z', '2026-12-14T14:00:00.000Z')], timeOff: [],
    });
    expect(starts(touching)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T12:00:00.000Z']);
    const offStep = freeSlots({
      date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '12:00')],
      busy: [interval('2026-12-14T12:15:00.000Z', '2026-12-14T13:15:00.000Z')], timeOff: [],
    });
    expect(starts(offStep)).toEqual(['2026-12-14T11:00:00.000Z', '2026-12-14T13:15:00.000Z']);
  });

  it('o fuso é o do expediente: 08:00–10:00 em Manaus é 12:00Z–14:00Z; em Noronha, 10:00Z–12:00Z', () => {
    const manaus = freeSlots({ date: '2026-12-14', durationMin: 60, timeZone: MANAUS, intervals: [hours(1, '08:00', '10:00')], busy: [], timeOff: [] });
    expect(starts(manaus)).toEqual(['2026-12-14T12:00:00.000Z', '2026-12-14T13:00:00.000Z']);
    const noronha = freeSlots({ date: '2026-12-14', durationMin: 60, timeZone: NORONHA, intervals: [hours(1, '08:00', '10:00')], busy: [], timeOff: [] });
    expect(starts(noronha)).toEqual(['2026-12-14T10:00:00.000Z', '2026-12-14T11:00:00.000Z']);
  });

  it('o resultado não depende do fuso do servidor (TZ trocado: UTC, Tóquio, Kiritimati, Honolulu)', () => {
    const run = () => freeSlots({
      date: '2026-12-14', durationMin: 45, timeZone: MANAUS, intervals: [hours(1, '07:30', '09:00'), hours(1, '22:00', '24:00'), hours(2, '00:00', '01:00')],
      busy: [interval('2026-12-14T12:15:00.000Z', '2026-12-14T12:30:00.000Z')], timeOff: [],
    });
    process.env.TZ = 'UTC';
    const reference = run();
    for (const zone of ['Asia/Tokyo', 'Pacific/Kiritimati', 'Pacific/Honolulu']) {
      process.env.TZ = zone;
      expect(run(), zone).toEqual(reference);
    }
    expect(reference.length).toBeGreaterThan(0);
  });

  it('virada de dia: o turno 22:00–24:00 de segunda emenda com 00:00–02:00 de terça (90 min → 22:00 e 23:30 na segunda)', () => {
    const intervals = [hours(1, '22:00', '24:00'), hours(2, '00:00', '02:00')];
    const monday = freeSlots({ date: '2026-12-14', durationMin: 90, timeZone: SP, intervals, busy: [], timeOff: [] });
    expect(starts(monday)).toEqual(['2026-12-15T01:00:00.000Z', '2026-12-15T02:30:00.000Z']);
    expect(monday[1]!.endsAt).toBe('2026-12-15T04:00:00.000Z');
    const tuesday = freeSlots({ date: '2026-12-15', durationMin: 60, timeZone: SP, intervals, busy: [], timeOff: [] });
    // Na terça, os horários que COMEÇAM na terça (00:00 e 01:00), contando o passo desde 22:00 de segunda.
    expect(starts(tuesday)).toEqual(['2026-12-15T03:00:00.000Z', '2026-12-15T04:00:00.000Z']);
  });

  it('sem expediente cadastrado o dia inteiro fica livre; com expediente, o dia sem intervalo não tem horário', () => {
    const all = freeSlots({ date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: null, busy: [interval('2026-12-14T03:00:00.000Z', '2026-12-14T05:00:00.000Z')], timeOff: [] });
    expect(all).toHaveLength(22);
    expect(all[0]!.startsAt).toBe('2026-12-14T05:00:00.000Z');
    expect(all.at(-1)!.startsAt).toBe('2026-12-15T02:00:00.000Z');
    expect(freeSlots({ date: '2026-12-13', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '12:00')], busy: [], timeOff: [] })).toEqual([]);
  });

  it('horário que já passou não é sugerido', () => {
    const slots = freeSlots({
      date: '2026-12-14', durationMin: 60, timeZone: SP, intervals: [hours(1, '08:00', '12:00')], busy: [], timeOff: [],
      notBefore: ms('2026-12-14T12:30:00.000Z'),
    });
    expect(starts(slots)).toEqual(['2026-12-14T13:00:00.000Z', '2026-12-14T14:00:00.000Z']);
  });

  it('dia de negócio no fuso: limites do dia em São Paulo e em Manaus', () => {
    expect(dayBounds('2026-12-14', SP)).toEqual({ start: ms('2026-12-14T03:00:00.000Z'), end: ms('2026-12-15T03:00:00.000Z') });
    expect(dayBounds('2026-12-14', MANAUS)).toEqual({ start: ms('2026-12-14T04:00:00.000Z'), end: ms('2026-12-15T04:00:00.000Z') });
    expect(workingWindows('2026-12-14', '2026-12-15', SP, [hours(1, '22:00', '24:00'), hours(2, '00:00', '02:00')]))
      .toEqual([interval('2026-12-15T01:00:00.000Z', '2026-12-15T05:00:00.000Z')]);
  });
});

describe('F5-E2: dentro ou fora do expediente', () => {
  const intervals = [hours(1, '08:00', '12:00'), hours(1, '13:00', '18:00'), hours(1, '22:00', '24:00'), hours(2, '00:00', '02:00')];

  it('dentro, fora do expediente e na folga', () => {
    expect(coverageOf({ ...interval('2026-12-14T11:00:00.000Z', '2026-12-14T12:00:00.000Z'), timeZone: SP, intervals, timeOff: [] })).toBe('dentro');
    // 11:30–12:30 local atravessa o almoço (12:00–13:00): fora.
    expect(coverageOf({ ...interval('2026-12-14T14:30:00.000Z', '2026-12-14T15:30:00.000Z'), timeZone: SP, intervals, timeOff: [] })).toBe('fora_do_expediente');
    expect(coverageOf({ ...interval('2026-12-13T11:00:00.000Z', '2026-12-13T12:00:00.000Z'), timeZone: SP, intervals, timeOff: [] })).toBe('fora_do_expediente');
    expect(coverageOf({
      ...interval('2026-12-14T11:00:00.000Z', '2026-12-14T12:00:00.000Z'), timeZone: SP, intervals,
      timeOff: [interval('2026-12-14T11:30:00.000Z', '2026-12-14T11:45:00.000Z')],
    })).toBe('folga');
  });

  it('virada de dia: 23:00 de segunda até 01:00 de terça cabe no turno emendado; até 03:00, não', () => {
    expect(coverageOf({ ...interval('2026-12-15T02:00:00.000Z', '2026-12-15T04:00:00.000Z'), timeZone: SP, intervals, timeOff: [] })).toBe('dentro');
    expect(coverageOf({ ...interval('2026-12-15T02:00:00.000Z', '2026-12-15T06:00:00.000Z'), timeZone: SP, intervals, timeOff: [] })).toBe('fora_do_expediente');
  });

  it('sem expediente cadastrado nada fica fora (só a folga conta)', () => {
    expect(coverageOf({ ...interval('2026-12-13T05:00:00.000Z', '2026-12-13T06:00:00.000Z'), timeZone: SP, intervals: null, timeOff: [] })).toBe('dentro');
    expect(coverageOf({ ...interval('2026-12-13T05:00:00.000Z', '2026-12-13T06:00:00.000Z'), timeZone: SP, intervals: null, timeOff: [interval('2026-12-13T00:00:00.000Z', '2026-12-14T00:00:00.000Z')] })).toBe('folga');
  });

  it('expediente inválido é recusado: dia fora de 0–6, fim antes do início, minuto fora do dia, sobreposição no mesmo dia', () => {
    const invalid: WorkingInterval[][] = [
      [{ weekday: 7, startMinute: 480, endMinute: 720 }],
      [{ weekday: 1, startMinute: 720, endMinute: 480 }],
      [{ weekday: 1, startMinute: 600, endMinute: 600 }],
      [{ weekday: 1, startMinute: -1, endMinute: 60 }],
      [{ weekday: 1, startMinute: 0, endMinute: 1441 }],
      [{ weekday: 1, startMinute: 30.5, endMinute: 60 }],
      [hours(1, '08:00', '12:00'), hours(1, '11:00', '13:00')],
    ];
    for (const list of invalid) {
      expect(() => validateWorkingIntervals(list), JSON.stringify(list)).toThrow(AppointmentError);
    }
    expect(validateWorkingIntervals([hours(2, '13:00', '18:00'), hours(1, '13:00', '18:00'), hours(1, '08:00', '12:00'), hours(1, '12:00', '13:00')]))
      .toEqual([hours(1, '08:00', '12:00'), hours(1, '12:00', '13:00'), hours(1, '13:00', '18:00'), hours(2, '13:00', '18:00')]);
  });

  it('FIX-F5-O2 (item 7): turno que passa da meia-noite (22:00–02:00), 90 min — o dia seguinte começa à meia-noite e a grade avança até notBefore', () => {
    const night = [hours(1, '22:00', '24:00'), hours(2, '00:00', '02:00')];
    // Terça 15/12: a janela emendada começa na segunda 22:00; os horários da TERÇA partem da meia-noite (antes, a grade
    // vinha das 22:00 — 22:00, 23:30, 01:00 — e 01:00–02:30 não cabia: nenhum horário livre).
    const tuesday = { date: '2026-12-15', durationMin: 90, timeZone: SP, intervals: night, busy: [], timeOff: [] };
    expect(starts(freeSlots(tuesday))).toEqual(['2026-12-15T03:00:00.000Z']);
    // notBefore no meio da janela (segunda 23:00 local), ainda antes da meia-noite: o primeiro horário da terça continua 00:00.
    expect(starts(freeSlots({ ...tuesday, notBefore: ms('2026-12-15T02:00:00.000Z') }))).toEqual(['2026-12-15T03:00:00.000Z']);
    // notBefore 00:20 da terça: a grade (00:00, 01:30) avança para 01:30, que não cabe até 02:00 → nada.
    expect(starts(freeSlots({ ...tuesday, notBefore: ms('2026-12-15T03:20:00.000Z') }))).toEqual([]);
    // Segunda 14/12: a grade começa às 22:00 da janela; notBefore 22:40 avança na grade para 23:30 (23:30–01:00 cabe).
    const monday = { ...tuesday, date: '2026-12-14' };
    expect(starts(freeSlots(monday))).toEqual(['2026-12-15T01:00:00.000Z', '2026-12-15T02:30:00.000Z']);
    expect(starts(freeSlots({ ...monday, notBefore: ms('2026-12-15T01:40:00.000Z') }))).toEqual(['2026-12-15T02:30:00.000Z']);
    // Dia inteiro (sem expediente), 60 min, notBefore 10:20 local: a grade da meia-noite avança direto para 11:00.
    const whole = freeSlots({ date: '2026-12-16', durationMin: 60, timeZone: SP, intervals: null, busy: [], timeOff: [], notBefore: ms('2026-12-16T13:20:00.000Z') });
    expect(starts(whole)[0]).toBe('2026-12-16T14:00:00.000Z');
    expect(whole).toHaveLength(13);
  });
});