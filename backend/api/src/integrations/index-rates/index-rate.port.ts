/**
 * F2-D2: porta dos índices de reajuste (IPCA, IGP-M e INPC) e as contas que não dependem de
 * provedor. Regra de dinheiro da F2: percentual trafega como TEXTO decimal e é calculado em inteiro
 * (BigInt), nunca em float. Mês sempre "AAAA-MM" (competência).
 *
 * Decisão da dona para integrações externas: porta + adaptador do provedor (bcb-sgs.adapter.ts) +
 * simulador local no mesmo contrato HTTP (scripts/simuladores/bcb-sgs-simulador.ts) + teste de
 * contrato (tests/bcb-sgs.contract.test.ts). Mês sem valor publicado fica AUSENTE; nunca vira zero.
 */

export const INDEX_CODES = ['ipca', 'igpm', 'inpc'] as const;
export type IndexCode = (typeof INDEX_CODES)[number];

/** Códigos das séries no SGS do Banco Central (variação mensal, %). */
export const SGS_SERIES: Record<IndexCode, number> = { ipca: 433, igpm: 189, inpc: 188 };

/** Fonte gravada no cache `index_rates` (o CHECK da migração tem a mesma lista). */
export const INDEX_RATE_SOURCES = ['bcb-sgs', 'simulador'] as const;
export type IndexRateSource = (typeof INDEX_RATE_SOURCES)[number];

export type IndexRateMonth = { month: string; percent: string };

export interface IndexRateProvider {
  /** Variação mensal publicada entre `from` e `to` (inclusive, "AAAA-MM"); mês não publicado fica de fora. */
  monthly(index: IndexCode, from: string, to: string): Promise<IndexRateMonth[]>;
}

export type IndexRateErrorCode =
  | 'INDEX_SERIES_NOT_FOUND'
  | 'INDEX_PROVIDER_TIMEOUT'
  | 'INDEX_PROVIDER_UNAVAILABLE'
  | 'INDEX_PROVIDER_INVALID_RESPONSE'
  | 'INDEX_PROVIDER_INVALID_REQUEST'
  | 'INDEX_RATES_NOT_CONFIGURED';

/** Erro do provedor de índices; `message` sempre diz a próxima ação. */
export class IndexRateProviderError extends Error {
  readonly expose = true;

  constructor(readonly code: IndexRateErrorCode, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'IndexRateProviderError';
  }
}

export function isIndexCode(value: unknown): value is IndexCode {
  return typeof value === 'string' && (INDEX_CODES as readonly string[]).includes(value);
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/u;

export function isCompetence(value: unknown): value is string {
  return typeof value === 'string' && MONTH.test(value);
}

function monthNumber(month: string): number {
  const match = MONTH.exec(month);
  if (!match) throw new Error('INDEX_MONTH_INVALID');
  return Number(match[1]) * 12 + Number(match[2]) - 1;
}

function monthFromNumber(value: number): string {
  const year = Math.floor(value / 12);
  return `${String(year).padStart(4, '0')}-${String((value % 12) + 1).padStart(2, '0')}`;
}

/** Todos os meses de `from` a `to`, inclusive. Intervalo invertido → INDEX_MONTH_RANGE_INVALID. */
export function monthsBetween(from: string, to: string): string[] {
  const start = monthNumber(from);
  const end = monthNumber(to);
  if (end < start) throw new Error('INDEX_MONTH_RANGE_INVALID');
  return Array.from({ length: end - start + 1 }, (_, offset) => monthFromNumber(start + offset));
}

/** Os `count` meses que terminam em `ending` (inclusive), do mais antigo ao mais novo. */
export function lastMonths(ending: string, count: number): string[] {
  const end = monthNumber(ending);
  return Array.from({ length: count }, (_, offset) => monthFromNumber(end - count + 1 + offset));
}

/** Último dia do mês ("AAAA-MM" → 28..31). */
export function lastDayOfMonth(month: string): number {
  const value = monthNumber(month);
  return new Date(Date.UTC(Math.floor(value / 12), (value % 12) + 1, 0)).getUTCDate();
}

/** Cabe em numeric(9,6): até 3 dígitos inteiros e 6 decimais. Aceita vírgula ou ponto. */
const PERCENT = /^([+-]?)(\d{1,3})(?:[.,](\d{1,6}))?$/u;

/**
 * Forma canônica do percentual: ponto decimal, sem "+", sem zeros à direita, "-0" vira "0" (igual
 * ao `trim_scale(numeric)::text` do Postgres). Texto que não é número, ou grande demais → null.
 */
export function normalizePercent(raw: string): string | null {
  const match = PERCENT.exec(raw.trim());
  if (!match) return null;
  const integer = match[2]!.replace(/^0+(?=\d)/u, '');
  const fraction = (match[3] ?? '').replace(/0+$/u, '');
  const magnitude = fraction ? `${integer}.${fraction}` : integer;
  if (/^0(?:\.0*)?$/u.test(magnitude)) return '0';
  return match[1] === '-' ? `-${magnitude}` : magnitude;
}

const PERCENT_SCALE = 6;
const ONE_HUNDRED_PERCENT = 10n ** 8n; // 100 % com 6 casas de percentual = fator 1 com 8 casas

function percentToUnits(percent: string): bigint {
  const normalized = normalizePercent(percent);
  if (normalized === null) throw new Error('INDEX_PERCENT_INVALID');
  const negative = normalized.startsWith('-');
  const [integer, fraction = ''] = normalized.replace('-', '').split('.');
  const units = BigInt(integer!) * 10n ** BigInt(PERCENT_SCALE) + BigInt(fraction.padEnd(PERCENT_SCALE, '0') || '0');
  return negative ? -units : units;
}

/** Divide arredondando meio para longe do zero. */
function divideRoundHalfAwayFromZero(numerator: bigint, denominator: bigint): bigint {
  const negative = (numerator < 0n) !== (denominator < 0n);
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  const quotient = (2n * n + d) / (2n * d);
  return negative ? -quotient : quotient;
}

function formatUnits(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const scale = 10n ** BigInt(PERCENT_SCALE);
  const text = `${absolute / scale}.${String(absolute % scale).padStart(PERCENT_SCALE, '0')}`;
  return negative && absolute !== 0n ? `-${text}` : text;
}

/**
 * Acumulado Π(1 + p/100) − 1, em percentual com 6 casas ("6.167781"), sem float: cada fator é
 * inteiro na escala 10^8, o produto é exato em BigInt e só o resultado final é arredondado (meio
 * para longe do zero). Lista vazia → "0.000000".
 */
export function accumulatePercents(monthlyPercents: readonly string[]): string {
  let numerator = 1n;
  let denominator = 1n;
  for (const percent of monthlyPercents) {
    numerator *= ONE_HUNDRED_PERCENT + percentToUnits(percent);
    denominator *= ONE_HUNDRED_PERCENT;
  }
  return formatUnits(divideRoundHalfAwayFromZero((numerator - denominator) * ONE_HUNDRED_PERCENT, denominator));
}
