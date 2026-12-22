/**
 * F6-A3 (REQ-F6-023; ADR-0002; plano da F6, decisão 8): períodos dos relatórios.
 *
 * - Período é sempre `from`/`to` em DATA DE NEGÓCIO (`AAAA-MM-DD`), os dois dias inclusos, no fuso da empresa.
 * - "Hoje" vem de quem chama (relógio injetado → `businessDateIn(agora, fuso)`); nada de `new Date()` aqui dentro.
 * - Aritmética de data CIVIL em UTC (`Date.UTC`), nunca `Date` local: o fuso do servidor não muda nenhum resultado.
 * - Erros com `code` (`REPORT_PERIOD_INVALID`, `REPORT_PERIOD_TOO_LONG`) e mensagem em português com a próxima ação.
 */

import { businessDateOf } from './business-date.js';

export type BusinessDate = string; // AAAA-MM-DD
export type PeriodPreset =
  | 'hoje'
  | 'ontem'
  | 'ultimos_7_dias'
  | 'ultimos_30_dias'
  | 'mes_atual'
  | 'mes_anterior'
  | 'trimestre_atual'
  | 'ano_atual'
  | 'ano_anterior'
  | 'personalizado';
export type Granularity = 'dia' | 'semana' | 'mes';
export interface Period { from: BusinessDate; to: BusinessDate }

export const PERIOD_PRESETS: readonly PeriodPreset[] = Object.freeze([
  'hoje', 'ontem', 'ultimos_7_dias', 'ultimos_30_dias', 'mes_atual', 'mes_anterior', 'trimestre_atual', 'ano_atual',
  'ano_anterior', 'personalizado',
] as const);
export const GRANULARITIES: readonly Granularity[] = Object.freeze(['dia', 'semana', 'mes'] as const);

/** Relatório diário ou semanal: no máximo 366 dias (um ano, bissexto incluso). */
export const MAX_DAILY_PERIOD_DAYS = 366;
/** Relatório mensal: no máximo 24 meses, salvo se o relatório pedir outro máximo (a DRE usa 24). */
export const DEFAULT_MAX_PERIOD_MONTHS = 24;

export type ReportPeriodErrorCode = 'REPORT_PERIOD_INVALID' | 'REPORT_PERIOD_TOO_LONG';

export class ReportPeriodError extends Error {
  readonly expose = true;
  readonly statusCode = 422;

  constructor(readonly code: ReportPeriodErrorCode, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ReportPeriodError';
  }
}

const INVALID_MESSAGE = 'Período inválido: informe datas reais no formato AAAA-MM-DD, com a data inicial igual ou anterior à final.';

function invalid(details: Record<string, unknown> = {}): ReportPeriodError {
  return new ReportPeriodError('REPORT_PERIOD_INVALID', INVALID_MESSAGE, details);
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DAY_MS = 86_400_000;

type Civil = { year: number; month: number; day: number }; // month 1–12

function parseDate(value: unknown, field: string): Civil {
  if (typeof value !== 'string') throw invalid({ field });
  const match = ISO_DATE.exec(value);
  if (!match) throw invalid({ field });
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) throw invalid({ field });
  return { year, month, day };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function toDayNumber({ year, month, day }: Civil): number {
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function fromDayNumber(dayNumber: number): BusinessDate {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

function format({ year, month, day }: Civil): BusinessDate {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function addDays(date: Civil, days: number): BusinessDate {
  return fromDayNumber(toDayNumber(date) + days);
}

/** Primeiro dia do mês `offset` meses depois (negativo = antes) do mês de `date`. */
function monthStart(year: number, month: number, offset = 0): Civil {
  const index = year * 12 + (month - 1) + offset;
  return { year: Math.floor(index / 12), month: (index % 12) + 1, day: 1 };
}

function monthEnd(year: number, month: number, offset = 0): Civil {
  const start = monthStart(year, month, offset);
  return { ...start, day: daysInMonth(start.year, start.month) };
}

function parsePeriod(period: Period): { from: Civil; to: Civil } {
  if (period === null || typeof period !== 'object') throw invalid();
  const from = parseDate(period.from, 'from');
  const to = parseDate(period.to, 'to');
  if (toDayNumber(from) > toDayNumber(to)) throw invalid({ from: period.from, to: period.to });
  return { from, to };
}

/**
 * Dia de negócio (`AAAA-MM-DD`) do instante no fuso da empresa. Usa a função única `businessDateOf`
 * (`business-date.ts`); `'UTC'` é aceito como apelido de `Etc/UTC`. Fuso inválido falha com
 * `BUSINESS_TIME_ZONE_INVALID` (nunca cai calado no padrão).
 */
export function businessDateIn(instant: Date, timeZone: string): BusinessDate {
  return businessDateOf(instant, timeZone === 'UTC' ? 'Etc/UTC' : timeZone);
}

/**
 * Período de um preset a partir de `today` (data de negócio do relógio injetado). Os presets "até hoje"
 * (`mes_atual`, `trimestre_atual`, `ano_atual`, `ultimos_*`) terminam em `today`. `personalizado` exige `from` e `to`
 * válidos com `from ≤ to`. Num preset que não é `personalizado`, `from`/`to` recebidos são ignorados (o período
 * devolvido no envelope do relatório mostra o que valeu).
 */
export function resolvePeriod(input: { preset: PeriodPreset; from?: string; to?: string }, today: BusinessDate): Period {
  const preset = input?.preset;
  if (preset === 'personalizado') {
    const from = parseDate(input.from, 'from');
    const to = parseDate(input.to, 'to');
    if (toDayNumber(from) > toDayNumber(to)) throw invalid({ from: input.from, to: input.to });
    return { from: format(from), to: format(to) };
  }
  const now = parseDate(today, 'today');
  const todayText = format(now);
  switch (preset) {
    case 'hoje':
      return { from: todayText, to: todayText };
    case 'ontem': {
      const yesterday = addDays(now, -1);
      return { from: yesterday, to: yesterday };
    }
    case 'ultimos_7_dias':
      return { from: addDays(now, -6), to: todayText };
    case 'ultimos_30_dias':
      return { from: addDays(now, -29), to: todayText };
    case 'mes_atual':
      return { from: format(monthStart(now.year, now.month)), to: todayText };
    case 'mes_anterior':
      return { from: format(monthStart(now.year, now.month, -1)), to: format(monthEnd(now.year, now.month, -1)) };
    case 'trimestre_atual': {
      const quarterFirstMonth = Math.floor((now.month - 1) / 3) * 3 + 1;
      return { from: format({ year: now.year, month: quarterFirstMonth, day: 1 }), to: todayText };
    }
    case 'ano_atual':
      return { from: format({ year: now.year, month: 1, day: 1 }), to: todayText };
    case 'ano_anterior':
      return { from: format({ year: now.year - 1, month: 1, day: 1 }), to: format({ year: now.year - 1, month: 12, day: 31 }) };
    default: {
      // Texto vindo de fora (JSON) pode não ser um preset conhecido: o tipo diz `never`, o valor real não.
      const received: unknown = preset;
      throw invalid({ preset: typeof received === 'string' ? received.slice(0, 40) : null });
    }
  }
}

/** Quantidade de meses do calendário tocados pelo período (jan/30 a mar/02 = 3). */
function monthsTouched(from: Civil, to: Civil): number {
  return (to.year - from.year) * 12 + (to.month - from.month) + 1;
}

/**
 * Limite de tamanho do período. Diário e semanal: até 366 dias (contando os dois extremos). Mensal: até `maxMonths`
 * meses do calendário (padrão 24). Se o relatório passar `maxMonths`, ele vale também para o diário e o semanal (o mais
 * restrito ganha). Período invertido é `REPORT_PERIOD_INVALID`, não "longo demais".
 */
export function assertPeriodLimit(period: Period, granularity: Granularity, maxMonths?: number): void {
  const { from, to } = parsePeriod(period);
  if (!GRANULARITIES.includes(granularity)) throw invalid({ granularity });
  if (maxMonths !== undefined && (!Number.isInteger(maxMonths) || maxMonths < 1)) {
    throw new RangeError('assertPeriodLimit: maxMonths precisa ser inteiro maior que zero.');
  }
  const days = toDayNumber(to) - toDayNumber(from) + 1;
  const months = monthsTouched(from, to);
  const monthLimit = maxMonths ?? DEFAULT_MAX_PERIOD_MONTHS;
  if (granularity !== 'mes' && days > MAX_DAILY_PERIOD_DAYS) {
    throw new ReportPeriodError(
      'REPORT_PERIOD_TOO_LONG',
      `Período longo demais para este relatório (máximo de ${MAX_DAILY_PERIOD_DAYS} dias). Escolha um período menor ou agrupe por mês.`,
      { days, maxDays: MAX_DAILY_PERIOD_DAYS },
    );
  }
  if ((granularity === 'mes' || maxMonths !== undefined) && months > monthLimit) {
    throw new ReportPeriodError(
      'REPORT_PERIOD_TOO_LONG',
      `Período longo demais para este relatório (máximo de ${monthLimit} meses). Escolha um período menor.`,
      { months, maxMonths: monthLimit },
    );
  }
}

function isFullMonths(from: Civil, to: Civil): boolean {
  return from.day === 1 && to.day === daysInMonth(to.year, to.month);
}

/**
 * Período anterior para a comparação: se o período é de meses cheios (começa no dia 1 e termina no último dia do mês),
 * os MESMOS meses imediatamente antes (out–dez → jul–set; março → fevereiro inteiro, com 29/02 no bissexto); senão, a
 * mesma quantidade de dias imediatamente antes (01–21/12 → 10–30/11).
 */
export function previousPeriod(period: Period): Period {
  const { from, to } = parsePeriod(period);
  if (isFullMonths(from, to)) {
    const months = monthsTouched(from, to);
    return { from: format(monthStart(from.year, from.month, -months)), to: format(monthEnd(from.year, from.month, -1)) };
  }
  const days = toDayNumber(to) - toDayNumber(from) + 1;
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

function shiftYearBack(date: Civil): Civil {
  const year = date.year - 1;
  return { year, month: date.month, day: Math.min(date.day, daysInMonth(year, date.month)) };
}

/**
 * Mesmo período do ano anterior. 29/02 vira 28/02. Período de meses cheios continua de meses cheios: fevereiro inteiro
 * de 2029 → fevereiro inteiro de 2028 (até 29/02).
 */
export function samePeriodLastYear(period: Period): Period {
  const { from, to } = parsePeriod(period);
  const previousFrom = shiftYearBack(from);
  const previousTo = isFullMonths(from, to) ? monthEnd(to.year - 1, to.month) : shiftYearBack(to);
  return { from: format(previousFrom), to: format(previousTo) };
}

/**
 * Chaves dos grupos do período, em ordem: `dia` → cada `AAAA-MM-DD`; `semana` → a segunda-feira (`AAAA-MM-DD`) de cada
 * semana ISO tocada; `mes` → cada `AAAA-MM`. Quem chama confere o tamanho antes (`assertPeriodLimit`).
 */
export function bucketsOf(period: Period, granularity: Granularity): string[] {
  const { from, to } = parsePeriod(period);
  const first = toDayNumber(from);
  const last = toDayNumber(to);
  if (granularity === 'dia') {
    return Array.from({ length: last - first + 1 }, (_, index) => fromDayNumber(first + index));
  }
  if (granularity === 'semana') {
    // 1970-01-01 (dia 0) foi quinta-feira: (dia + 3) mod 7 = 0 na segunda.
    const mondayOf = (dayNumber: number): number => dayNumber - (((dayNumber + 3) % 7) + 7) % 7;
    const buckets: string[] = [];
    for (let monday = mondayOf(first); monday <= last; monday += 7) buckets.push(fromDayNumber(monday));
    return buckets;
  }
  if (granularity === 'mes') {
    return Array.from({ length: monthsTouched(from, to) }, (_, index) => format(monthStart(from.year, from.month, index)).slice(0, 7));
  }
  throw invalid({ granularity });
}

/** Dias inteiros de `from` até `to` (`to − from`; negativo se `to` vem antes). */
export function daysBetween(from: BusinessDate, to: BusinessDate): number {
  return toDayNumber(parseDate(to, 'to')) - toDayNumber(parseDate(from, 'from'));
}
