import { afterEach, describe, expect, it, vi } from 'vitest';

import { addBusinessMinutes, businessMinutesBetween } from '../api/src/inbox/inbox-sla.js';

import type { BusinessWindow } from '../api/src/inbox/index.js';

/*
 * FIX-F7-W1 (Qwen B): a conta do prazo formatava a data a cada minuto. Prazo de 30 dias parava a API por 3,7 s a cada conversa
 * reaberta. A conta nova tem de dar o MESMO resultado: a antiga está aqui, minuto a minuto, como gabarito.
 */
type Schedule = { timezone: string; windows: BusinessWindow[]; holidays: string[] };
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const open = (schedule: Schedule) => {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  return (at: number) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
    const clock = `${parts.hour}:${parts.minute}`;
    return !schedule.holidays.includes(`${parts.year}-${parts.month}-${parts.day}`)
      && schedule.windows.some((item) => item.weekday === WEEKDAYS[parts.weekday!] && clock >= item.opensAt && clock < item.closesAt);
  };
};
const slowAdd = (start: Date, minutes: number, schedule: Schedule) => {
  const isOpen = open(schedule);
  let remaining = minutes;
  for (let at = start.getTime(); ; at += 60_000) if (isOpen(at)) { if (remaining === 0) return new Date(at); remaining -= 1; }
};
const slowBetween = (start: Date, end: Date, schedule: Schedule) => {
  const isOpen = open(schedule);
  let minutes = 0;
  for (let at = start.getTime(); at < end.getTime(); at += 60_000) if (isOpen(at)) minutes += 1;
  return minutes;
};
const always = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '00:00', closesAt: '24:00' }));
const office = [1, 2, 3, 4, 5].flatMap((weekday) => [{ weekday, opensAt: '08:07', closesAt: '12:00' }, { weekday, opensAt: '13:30', closesAt: '18:11' }]);
const night = [{ weekday: 0, opensAt: '00:00', closesAt: '03:59' }, { weekday: 6, opensAt: '22:15', closesAt: '24:00' }];

afterEach(() => { vi.restoreAllMocks(); });

describe('FIX-F7-W1: prazo em minutos de atendimento', () => {
  it.each([
    // Os instantes caem nas trocas de horário de verão de cada fuso; Lord Howe anda meia hora e o Nepal é +05:45.
    ['America/Sao_Paulo', '2018-11-03T20:13:27.500Z'], ['America/New_York', '2027-03-13T22:41:00Z'], ['Europe/Lisbon', '2027-10-30T19:03:59Z'], ['Australia/Lord_Howe', '2027-04-03T10:20:01Z'],
    ['Asia/Kathmandu', '2027-01-01T18:01:00Z'], ['UTC', '2027-12-31T23:59:59.999Z'], ['America/Noronha', '2027-02-26T01:44:00Z'],
  ])('%s: igual à conta minuto a minuto', (timezone, iso) => {
    const start = new Date(iso);
    for (const windows of [always, office, night]) {
      for (const holidays of [[], [new Date(start.getTime() + 86_400_000).toISOString().slice(0, 10)]]) {
        const schedule = { timezone, windows, holidays };
        for (const minutes of [0, 1, 14, 61, 480]) {
          const due = slowAdd(start, minutes, schedule);
          expect(addBusinessMinutes({ ...schedule, start, minutes })).toEqual(due);
          expect(businessMinutesBetween(start, due, schedule)).toBe(slowBetween(start, due, schedule));
        }
      }
    }
  });

  it('prazo de 30 dias não lê a data a cada minuto', () => {
    const read = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
    addBusinessMinutes({ start: new Date('2027-01-04T12:00:00Z'), minutes: 30 * 24 * 60, timezone: 'America/Sao_Paulo', windows: always, holidays: [] });
    expect(read.mock.calls.length).toBeGreaterThan(0);
    expect(read.mock.calls.length).toBeLessThanOrEqual(30 * 24 * 4 + 2);
  });
});
