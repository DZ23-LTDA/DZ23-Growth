import type { BusinessWindow } from './inbox.types.js';

export function addBusinessMinutes(input: { start: Date; minutes: number; timezone: string; windows: BusinessWindow[]; holidays: string[] }): Date {
  if (!Number.isInteger(input.minutes) || input.minutes < 0) throw new Error('INBOX_SLA_MINUTES_INVALID');
  assertTimezone(input.timezone);
  let remaining = input.minutes;
  let cursor = new Date(input.start);
  const holidaySet = new Set(input.holidays);
  for (let guard = 0; guard < 1_000_000; guard += 1) {
    const local = parts(cursor, input.timezone);
    const minute = local.hour * 60 + local.minute;
    const window = input.windows.find((item) => item.weekday === local.weekday && minute >= clock(item.opensAt) && minute < clock(item.closesAt));
    if (window && !holidaySet.has(local.date)) {
      if (remaining === 0) return cursor;
      remaining -= 1;
    }
    cursor = new Date(cursor.getTime() + 60_000);
  }
  throw new Error('INBOX_SLA_WINDOW_NOT_REACHABLE');
}

function assertTimezone(value: string) { try { new Intl.DateTimeFormat('en-US', { timeZone: value }).format(); } catch { throw new Error('INBOX_TIMEZONE_INVALID'); } }
function clock(value: string) { const match = /^(\d{2}):(\d{2})$/u.exec(value); if (!match) throw new Error('INBOX_BUSINESS_HOUR_INVALID'); return Number(match[1]) * 60 + Number(match[2]); }
function parts(value: Date, timezone: string) { const values = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short' }).formatToParts(value); const get = (type: Intl.DateTimeFormatPartTypes) => values.find((part) => part.type === type)?.value ?? ''; const weekdays: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }; return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')), minute: Number(get('minute')), weekday: weekdays[get('weekday')] ?? -1 }; }
