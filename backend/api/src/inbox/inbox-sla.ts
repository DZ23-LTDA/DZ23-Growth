import type { BusinessWindow } from './inbox.types.js';

type BusinessSchedule = { timezone: string; windows: BusinessWindow[]; holidays: string[] };

export function addBusinessMinutes(input: BusinessSchedule & { start: Date; minutes: number }): Date {
  if (!Number.isInteger(input.minutes) || input.minutes < 0) throw new Error('INBOX_SLA_MINUTES_INVALID');
  assertTimezone(input.timezone);
  const isOpen = openAt(input);
  let remaining = input.minutes;
  let at = input.start.getTime();
  for (let guard = 0; guard < 1_000_000; guard += 1, at += 60_000) {
    if (!isOpen(at)) continue;
    if (remaining === 0) return new Date(at);
    remaining -= 1;
  }
  throw new Error('INBOX_SLA_WINDOW_NOT_REACHABLE');
}

/** Inverso de `addBusinessMinutes`: minutos de atendimento de `start` até `end`. */
export function businessMinutesBetween(start: Date, end: Date, schedule: BusinessSchedule): number {
  const isOpen = openAt(schedule);
  let minutes = 0;
  for (let at = start.getTime(); at < end.getTime(); at += 60_000) if (isOpen(at)) minutes += 1;
  return minutes;
}

/** Todo fuso muda de hora em múltiplo de 15 minutos UTC: dentro do bloco, a hora local só anda com o relógio. */
const BLOCK_MS = 15 * 60_000;

/**
 * FIX-F7-W1: a data local é lida uma vez por bloco, com um formatador só. Antes era um formatador por minuto, e um prazo de 30
 * dias parava o servidor por segundos.
 */
function openAt(schedule: BusinessSchedule): (at: number) => boolean {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' });
  const windows = schedule.windows.map((item) => ({ weekday: item.weekday, opens: clock(item.opensAt), closes: clock(item.closesAt) }));
  const holidays = new Set(schedule.holidays);
  let block = Number.NaN;
  let first = 0;
  let today: typeof windows = [];
  return (at) => {
    const start = Math.floor(at / BLOCK_MS) * BLOCK_MS;
    if (start !== block) {
      block = start;
      const local = parts(format, start);
      first = local.hour * 60 + local.minute;
      today = holidays.has(local.date) ? [] : windows.filter((item) => item.weekday === local.weekday);
    }
    const minute = first + Math.floor((at - start) / 60_000);
    return today.some((item) => minute >= item.opens && minute < item.closes);
  };
}

function assertTimezone(value: string) { try { new Intl.DateTimeFormat('en-US', { timeZone: value }).format(); } catch { throw new Error('INBOX_TIMEZONE_INVALID'); } }
function clock(value: string) { const match = /^(\d{2}):(\d{2})$/u.exec(value); if (!match) throw new Error('INBOX_BUSINESS_HOUR_INVALID'); return Number(match[1]) * 60 + Number(match[2]); }
function parts(format: Intl.DateTimeFormat, value: number) { const values = format.formatToParts(value); const get = (type: Intl.DateTimeFormatPartTypes) => values.find((part) => part.type === type)?.value ?? ''; const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }; return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')), minute: Number(get('minute')), weekday: weekdays[get('weekday')] ?? -1 }; }
