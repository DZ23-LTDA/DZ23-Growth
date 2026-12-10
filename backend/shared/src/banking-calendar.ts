/**
 * F3-A2: calendário bancário nacional (compartilhado com o front).
 *
 * Datas em `AAAA-MM-DD`, sem fuso: a conta usa ano/mês/dia inteiros (via `Date.UTC`), nunca `Date`
 * local. Não há expediente bancário em sábado, domingo e nos feriados nacionais:
 * - fixos: 1/1, 21/4, 1/5, 7/9, 12/10, 2/11, 15/11, 20/11 (nacional desde 2024, Lei 14.759/2023) e 25/12;
 * - móveis, pela Páscoa (algoritmo de Meeus/Jones/Butcher): Carnaval (segunda e terça, Páscoa − 48 e
 *   − 47), Sexta-feira Santa (Páscoa − 2) e Corpus Christi (Páscoa + 60).
 * Quarta-feira de cinzas (meio expediente) e feriados estaduais/municipais não entram: o
 * vencimento nesses dias segue valendo no próprio dia.
 */

export type BankingCalendarErrorCode = 'BANKING_DATE_INVALID' | 'BANKING_YEAR_INVALID';

const messages: Record<BankingCalendarErrorCode, string> = {
  BANKING_DATE_INVALID: 'Data inválida. Use AAAA-MM-DD com um dia que exista.',
  BANKING_YEAR_INVALID: 'Ano inválido para o calendário bancário (1583 a 9999).',
};

export class BankingCalendarError extends Error {
  constructor(readonly code: BankingCalendarErrorCode) {
    super(messages[code]);
    this.name = 'BankingCalendarError';
  }
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const DAY_MS = 86_400_000;
const MIN_YEAR = 1583; // primeiro ano inteiro do calendário gregoriano
const MAX_YEAR = 9999;
const FIXED_HOLIDAYS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '12-25'] as const;
const BLACK_CONSCIOUSNESS_FROM = 2024;
const cache = new Map<number, ReadonlySet<string>>();

/** Feriados bancários nacionais do ano, como `AAAA-MM-DD`. O conjunto devolvido é imutável. */
export function bankingHolidays(year: number): ReadonlySet<string> {
  if (!Number.isInteger(year) || year < MIN_YEAR || year > MAX_YEAR) throw new BankingCalendarError('BANKING_YEAR_INVALID');
  const cached = cache.get(year);
  if (cached) return cached;
  const prefix = String(year).padStart(4, '0');
  const days = FIXED_HOLIDAYS.map((monthDay) => `${prefix}-${monthDay}`);
  if (year >= BLACK_CONSCIOUSNESS_FROM) days.push(`${prefix}-11-20`);
  const easter = easterSundayUtc(year);
  for (const offset of [-48, -47, -2, 60]) days.push(formatUtc(easter + offset * DAY_MS));
  const holidays = new FrozenSet(days);
  cache.set(year, holidays);
  return holidays;
}

/** Dia com expediente bancário nacional: nem fim de semana nem feriado. */
export function isBankingDay(date: string): boolean {
  const time = parseUtc(date);
  const weekday = new Date(time).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  return !bankingHolidays(new Date(time).getUTCFullYear()).has(date);
}

/** O próprio dia se já for útil; senão, o próximo dia útil. */
export function nextBankingDay(date: string): string {
  let time = parseUtc(date);
  let current = date;
  while (!isBankingDay(current)) {
    time += DAY_MS;
    current = formatUtc(time);
  }
  return current;
}

/** Domingo de Páscoa (gregoriano), algoritmo anônimo de Meeus/Jones/Butcher, em ms UTC. */
function easterSundayUtc(year: number): number {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return Date.UTC(year, month - 1, day);
}

function parseUtc(date: string): number {
  const match = typeof date === 'string' ? DATE_PATTERN.exec(date) : null;
  if (!match) throw new BankingCalendarError('BANKING_DATE_INVALID');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < MIN_YEAR) throw new BankingCalendarError('BANKING_DATE_INVALID');
  const time = Date.UTC(year, month - 1, day);
  if (formatUtc(time) !== date) throw new BankingCalendarError('BANKING_DATE_INVALID');
  return time;
}

function formatUtc(time: number): string {
  const value = new Date(time);
  return `${String(value.getUTCFullYear()).padStart(4, '0')}-${String(value.getUTCMonth() + 1).padStart(2, '0')}-${String(value.getUTCDate()).padStart(2, '0')}`;
}

/** Set que recusa mudança depois de criado (o mesmo conjunto fica em cache e volta a cada chamada). */
class FrozenSet extends Set<string> {
  private readonly sealed: boolean;

  constructor(values: readonly string[]) {
    super(values);
    this.sealed = true;
  }

  override add(value: string): this {
    if (this.sealed) throw new TypeError('Conjunto de feriados é somente leitura.');
    return super.add(value);
  }

  override delete(): boolean {
    throw new TypeError('Conjunto de feriados é somente leitura.');
  }

  override clear(): void {
    throw new TypeError('Conjunto de feriados é somente leitura.');
  }
}
