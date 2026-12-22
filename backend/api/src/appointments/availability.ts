/**
 * F5-E2: expediente e horários livres (funções puras, sem banco e sem relógio).
 *
 * Tudo trabalha com INSTANTES em milissegundos (UTC) e intervalos meio-abertos `[início, fim)` — o mesmo `'[)'` da
 * restrição de exclusão no banco: fim = início de outro NÃO é sobreposição. O expediente é hora LOCAL (minutos do dia,
 * dia da semana 0 = domingo) no fuso IANA do profissional; a conversão local → instante é sempre `zonedInstant` (função
 * única da ADR-0002), nunca `Date` local — o resultado não depende do fuso nem do relógio do servidor.
 *
 * Virada de dia: um turno que passa da meia-noite é cadastrado como dois intervalos (22:00–24:00 de um dia e 00:00–02:00
 * do seguinte); janelas que se encostam são emendadas antes de qualquer conta, então um atendimento 23:00–01:00 cabe.
 */
import { businessDateOf, zonedInstant } from '../../../shared/src/business-date.js';
import { APPOINTMENT_MAX_WORKING_INTERVALS, AppointmentError } from './appointment.types.js';

import type { AvailabilitySlot, WorkingInterval } from './appointment.types.js';

export interface TimeInterval {
  start: number;
  end: number;
}

export type CoverageResult = 'dentro' | 'fora_do_expediente' | 'folga';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const MINUTE_MS = 60_000;

/** `AAAA-MM-DD` válido no calendário (recusa 30/02). */
export function isCalendarDate(date: string): boolean {
  const match = ISO_DATE.exec(date);
  if (!match) return false;
  const value = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return value.toISOString().slice(0, 10) === date;
}

/** Dia de calendário `date` + `days` (aritmética em UTC, sem fuso: é só o calendário). */
export function addDays(date: string, days: number): string {
  const match = ISO_DATE.exec(date);
  if (!match || !isCalendarDate(date)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'date' });
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + days)).toISOString().slice(0, 10);
}

/** Dia da semana do dia de calendário (0 = domingo); o dia local não depende de fuso. */
export function weekdayOf(date: string): number {
  const match = ISO_DATE.exec(date);
  if (!match) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'date' });
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).getUTCDay();
}

/** O dia de negócio `date` no fuso: `[meia-noite local, meia-noite local do dia seguinte)`. */
export function dayBounds(date: string, timeZone: string): TimeInterval {
  if (!isCalendarDate(date)) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'date' });
  return { start: zonedInstant(date, 0, timeZone).getTime(), end: zonedInstant(date, 24 * 60, timeZone).getTime() };
}

export function overlaps(a: TimeInterval, b: TimeInterval): boolean {
  return a.start < b.end && b.start < a.end;
}

/**
 * Confere e ordena (dia, início, fim) os intervalos de expediente: dia 0–6, minutos inteiros 0–1440, início antes do fim,
 * sem sobreposição no mesmo dia (encostar pode), no máximo `APPOINTMENT_MAX_WORKING_INTERVALS`.
 */
export function validateWorkingIntervals(intervals: readonly WorkingInterval[]): WorkingInterval[] {
  if (!Array.isArray(intervals) || intervals.length > APPOINTMENT_MAX_WORKING_INTERVALS) {
    throw new AppointmentError('APPOINTMENT_WORKING_HOURS_INVALID', { max: APPOINTMENT_MAX_WORKING_INTERVALS });
  }
  const checked = intervals.map((item, index): WorkingInterval => {
    const ok = item !== null && typeof item === 'object'
      && Number.isInteger(item.weekday) && item.weekday >= 0 && item.weekday <= 6
      && Number.isInteger(item.startMinute) && Number.isInteger(item.endMinute)
      && item.startMinute >= 0 && item.endMinute <= 24 * 60 && item.startMinute < item.endMinute;
    if (!ok) throw new AppointmentError('APPOINTMENT_WORKING_HOURS_INVALID', { index });
    return { weekday: item.weekday, startMinute: item.startMinute, endMinute: item.endMinute };
  });
  checked.sort((a, b) => a.weekday - b.weekday || a.startMinute - b.startMinute || a.endMinute - b.endMinute);
  for (let index = 1; index < checked.length; index += 1) {
    const previous = checked[index - 1]!;
    const current = checked[index]!;
    if (previous.weekday === current.weekday && current.startMinute < previous.endMinute) {
      throw new AppointmentError('APPOINTMENT_WORKING_HOURS_INVALID', { index, weekday: current.weekday });
    }
  }
  return checked;
}

/** Emenda intervalos que se sobrepõem ou se encostam (ordenados por início). */
export function mergeIntervals(intervals: readonly TimeInterval[]): TimeInterval[] {
  const sorted = [...intervals].filter((item) => item.end > item.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TimeInterval[] = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else merged.push({ start: item.start, end: item.end });
  }
  return merged;
}

/** Janelas de expediente (instantes, emendadas) dos dias de calendário `fromDate` até `toDate`, no fuso do expediente. */
export function workingWindows(fromDate: string, toDate: string, timeZone: string, intervals: readonly WorkingInterval[]): TimeInterval[] {
  const windows: TimeInterval[] = [];
  for (let date = fromDate, guard = 0; date <= toDate && guard < 400; date = addDays(date, 1), guard += 1) {
    const weekday = weekdayOf(date);
    for (const item of intervals) {
      if (item.weekday !== weekday) continue;
      windows.push({ start: zonedInstant(date, item.startMinute, timeZone).getTime(), end: zonedInstant(date, item.endMinute, timeZone).getTime() });
    }
  }
  return mergeIntervals(windows);
}

/** Dia de calendário do instante no fuso (só para escolher quais dias de expediente olhar). */
function localDateOf(instant: number, timeZone: string): string {
  return businessDateOf(new Date(instant), timeZone);
}

/**
 * O atendimento `[start, end)` cabe no expediente? A folga vence (sobrepôs uma folga → `folga`). Sem expediente cadastrado
 * (`intervals = null`), nada fica fora do expediente; só a folga conta.
 */
export function coverageOf(input: { start: number; end: number; timeZone: string; intervals: readonly WorkingInterval[] | null; timeOff: readonly TimeInterval[] }): CoverageResult {
  const target = { start: input.start, end: input.end };
  if (input.timeOff.some((off) => overlaps(off, target))) return 'folga';
  if (input.intervals === null) return 'dentro';
  const from = addDays(localDateOf(input.start, input.timeZone), -1);
  const to = addDays(localDateOf(input.end, input.timeZone), 1);
  const windows = workingWindows(from, to, input.timeZone, input.intervals);
  return windows.some((window) => window.start <= target.start && target.end <= window.end) ? 'dentro' : 'fora_do_expediente';
}

const isoOf = (instant: number) => new Date(instant).toISOString();

/**
 * Horários livres que COMEÇAM no dia de negócio `date` (no fuso do expediente), com a duração pedida: dentro do expediente
 * (ou do dia inteiro, sem expediente cadastrado), fora de agendamento ativo (`busy`) e de folga, e não antes de `notBefore`.
 * O passo é a própria duração, contado do maior entre o início da janela e o início do dia (FIX-F5-O2); ao bater num
 * ocupado, recomeça do fim dele (o horário logo depois de um atendimento fora do passo aparece); antes de `notBefore`,
 * pula direto para o primeiro ponto da grade que não é antes dele. Ordem: início crescente.
 */
export function freeSlots(input: {
  date: string;
  durationMin: number;
  timeZone: string;
  intervals: readonly WorkingInterval[] | null;
  busy: readonly TimeInterval[];
  timeOff: readonly TimeInterval[];
  notBefore?: number;
}): AvailabilitySlot[] {
  if (!Number.isInteger(input.durationMin) || input.durationMin <= 0) throw new AppointmentError('APPOINTMENT_INVALID', { field: 'durationMin' });
  const day = dayBounds(input.date, input.timeZone);
  const duration = input.durationMin * MINUTE_MS;
  const windows = input.intervals === null
    ? [day]
    : workingWindows(addDays(input.date, -1), addDays(input.date, 1), input.timeZone, input.intervals);
  const blocked = mergeIntervals([...input.busy, ...input.timeOff]);
  // FIX-F5-O2: avança na grade (passo = duração, contado de `base`) até o primeiro início que não é antes de `notBefore`.
  const notBefore = input.notBefore;
  const aligned = (base: number) => (notBefore === undefined || base >= notBefore ? base : base + Math.ceil((notBefore - base) / duration) * duration);
  const slots: AvailabilitySlot[] = [];
  for (const window of windows) {
    if (window.end <= day.start || window.start >= day.end) continue;
    // FIX-F5-O2: a janela que começou na véspera (turno que passa da meia-noite) conta do início do DIA pedido — antes a
    // grade vinha da véspera e um horário que cabia a partir da meia-noite sumia.
    let start = aligned(Math.max(window.start, day.start));
    for (let guard = 0; start + duration <= window.end && start < day.end && guard < 10_000; guard += 1) {
      const candidate = { start, end: start + duration };
      const hit = blocked.filter((item) => overlaps(item, candidate));
      if (hit.length > 0) {
        start = aligned(Math.max(...hit.map((item) => item.end)));
        continue;
      }
      slots.push({ startsAt: isoOf(candidate.start), endsAt: isoOf(candidate.end) });
      start = candidate.end;
    }
  }
  return slots;
}
