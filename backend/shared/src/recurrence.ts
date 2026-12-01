/**
 * F2-D1: calendário do contrato recorrente (compartilhado com o front para a prévia).
 *
 * Datas em `AAAA-MM-DD` e competências em `AAAA-MM`, sempre como texto e sem fuso: a conta é feita
 * com ano/mês/dia inteiros, nunca com `Date` local. Regras:
 * - a cobrança cai no `dayOfMonth`; em mês mais curto, no último dia (31 → 28/02, 30/04…), sem
 *   "puxar" os meses seguintes (depois de 28/02 volta ao 31);
 * - a série começa no mês da data de início; se o dia daquele mês já passou do início, a primeira
 *   cobrança cai no período seguinte;
 * - `n_vezes` conta a partir da primeira cobrança real e desconta as já geradas; `ate_data` inclui
 *   a cobrança que cai no próprio dia do fim; `sem_fim` só para no `limit`.
 */

export const BILLING_FREQUENCIES = ['mensal', 'bimestral', 'trimestral', 'semestral', 'anual'] as const;
export type BillingFrequency = (typeof BILLING_FREQUENCIES)[number];

export type ContractEnd = { mode: 'sem_fim' } | { mode: 'ate_data'; date: string } | { mode: 'n_vezes'; count: number };

export type ContractAdjustment = { mode: 'indice'; index: 'ipca' | 'igpm' | 'inpc'; month: number }
  | { mode: 'percentual_fixo'; percentBp: number; month: number } | null;

/** Meses entre duas cobranças de cada frequência. */
export const FREQUENCY_MONTHS: Readonly<Record<BillingFrequency, number>> = {
  mensal: 1, bimestral: 2, trimestral: 3, semestral: 6, anual: 12,
};

/** Teto de datas por chamada e de cobranças de um contrato `n_vezes`. */
export const MAX_BILLING_DATES = 1000;

export type RecurrenceErrorCode = 'RECURRENCE_INVALID' | 'RECURRENCE_DATE_INVALID';

const messages: Record<RecurrenceErrorCode, string> = {
  RECURRENCE_INVALID: 'Recorrência inválida: confira a frequência, o dia de vencimento (1 a 31) e o fim do contrato.',
  RECURRENCE_DATE_INVALID: 'Data inválida. Use AAAA-MM-DD (ou AAAA-MM na competência) com um dia que exista.',
};

export class RecurrenceError extends Error {
  constructor(readonly code: RecurrenceErrorCode) {
    super(messages[code]);
    this.name = 'RecurrenceError';
  }
}

type YearMonthDay = { year: number; month: number; day: number };

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const COMPETENCE_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/u;

/** `AAAA-MM-DD` de um dia que existe (2027-02-29 não). */
export function isValidIsoDate(value: unknown): value is string {
  return parseDate(value) !== null;
}

/** `AAAA-MM` com mês de 01 a 12. */
export function isValidCompetence(value: unknown): value is string {
  return typeof value === 'string' && COMPETENCE_PATTERN.test(value);
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/**
 * Próximas datas de cobrança a partir de `from` (inclusive), no máximo `limit`, pulando as
 * `alreadyGenerated` primeiras cobranças da série e respeitando o fim do contrato.
 */
export function billingDates(input: {
  startDate: string;
  dayOfMonth: number;
  frequency: BillingFrequency;
  end: ContractEnd;
  alreadyGenerated: number;
}, from: string, limit: number): string[] {
  const start = requireDate(input.startDate);
  const fromDate = requireDate(from);
  const step = FREQUENCY_MONTHS[input.frequency as BillingFrequency];
  if (!Number.isInteger(step)) throw new RecurrenceError('RECURRENCE_INVALID');
  if (!Number.isInteger(input.dayOfMonth) || input.dayOfMonth < 1 || input.dayOfMonth > 31) throw new RecurrenceError('RECURRENCE_INVALID');
  if (!Number.isInteger(input.alreadyGenerated) || input.alreadyGenerated < 0) throw new RecurrenceError('RECURRENCE_INVALID');
  if (!Number.isInteger(limit) || limit < 0 || limit > MAX_BILLING_DATES) throw new RecurrenceError('RECURRENCE_INVALID');
  const endLimit = endBoundary(input.end);
  if (limit === 0) return [];

  const startText = formatDate(start);
  const fromText = formatDate(fromDate);
  const occurrence = (index: number) => {
    const monthIndex = start.year * 12 + (start.month - 1) + index * step;
    const year = Math.floor(monthIndex / 12);
    const month = (monthIndex % 12) + 1;
    return formatDate({ year, month, day: Math.min(input.dayOfMonth, daysInMonth(year, month)) });
  };
  // A cobrança do mês de início só vale se não cair antes do início; senão a série anda um período.
  const shift = occurrence(0) < startText ? 1 : 0;
  // Atalho seguro para `from` distante: as datas crescem, então começa um período antes do mês de `from`.
  const monthsUntilFrom = (fromDate.year - start.year) * 12 + (fromDate.month - start.month);
  const firstByFrom = Math.max(0, Math.floor(monthsUntilFrom / step) - 1);
  const dates: string[] = [];
  for (let index = Math.max(input.alreadyGenerated + shift, firstByFrom); dates.length < limit; index += 1) {
    const ordinal = index - shift;
    if (endLimit.count !== undefined && ordinal >= endLimit.count) break;
    const date = occurrence(index);
    if (endLimit.date !== undefined && date > endLimit.date) break;
    if (date >= fromText) dates.push(date);
  }
  return dates;
}

/** Competência (`AAAA-MM`) de uma data. */
export function competenceOf(date: string): string {
  const parsed = requireDate(date);
  return `${String(parsed.year).padStart(4, '0')}-${String(parsed.month).padStart(2, '0')}`;
}

/**
 * O reajuste é devido na competência do mês do reajuste, a partir do 2º ano do contrato: a
 * competência precisa estar 12 meses ou mais depois da competência de início.
 */
export function adjustmentDue(contract: { billing: { startDate: string }; adjustment: ContractAdjustment }, competence: string): boolean {
  if (!isValidCompetence(competence)) throw new RecurrenceError('RECURRENCE_DATE_INVALID');
  const start = requireDate(contract.billing.startDate);
  const adjustment = contract.adjustment;
  if (adjustment === null || adjustment === undefined) return false;
  if (!Number.isInteger(adjustment.month) || adjustment.month < 1 || adjustment.month > 12) throw new RecurrenceError('RECURRENCE_INVALID');
  const year = Number(competence.slice(0, 4));
  const month = Number(competence.slice(5, 7));
  if (month !== adjustment.month) return false;
  return (year - start.year) * 12 + (month - start.month) >= 12;
}

function endBoundary(end: ContractEnd): { date?: string; count?: number } {
  if (!end || typeof end !== 'object') throw new RecurrenceError('RECURRENCE_INVALID');
  switch (end.mode) {
    case 'sem_fim':
      return {};
    case 'ate_data':
      return { date: formatDate(requireDate(end.date)) };
    case 'n_vezes':
      if (!Number.isInteger(end.count) || end.count < 1 || end.count > MAX_BILLING_DATES) throw new RecurrenceError('RECURRENCE_INVALID');
      return { count: end.count };
    default:
      throw new RecurrenceError('RECURRENCE_INVALID');
  }
}

function parseDate(value: unknown): YearMonthDay | null {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return null;
  return { year, month, day };
}

function requireDate(value: unknown): YearMonthDay {
  const parsed = parseDate(value);
  if (!parsed) throw new RecurrenceError('RECURRENCE_DATE_INVALID');
  return parsed;
}

function formatDate(date: YearMonthDay): string {
  return `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`;
}
