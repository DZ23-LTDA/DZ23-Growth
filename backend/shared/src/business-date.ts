/**
 * F3-FUSO (ADR-0002 D-01, REQ-F3-049): data de negócio no fuso da EMPRESA.
 *
 * O instante (evento, gravação) é sempre UTC; a data de negócio ("hoje", atraso, vencimento, competência
 * derivada de instante, janela da régua, hora mínima do worker) é derivada do instante NO FUSO DA EMPRESA
 * (nome IANA, padrão `America/Sao_Paulo`). Esta é a função única: nada de `new Date().toISOString().slice(0, 10)`
 * nem `Intl.DateTimeFormat` com fuso escrito em regra de negócio. O relógio é sempre passado por quem chama
 * (injetável nos testes).
 *
 * Fusos do Brasil (sem horário de verão desde 2019; o banco de fusos IANA do Node e do Postgres cuida disso):
 * `America/Noronha` (UTC−2), `America/Sao_Paulo`/`Bahia`/`Fortaleza`/`Recife`/`Belem`/... (UTC−3),
 * `America/Manaus`/`Cuiaba`/`Campo_Grande`/`Porto_Velho`/`Boa_Vista` (UTC−4), `America/Rio_Branco`/`Eirunepe` (UTC−5).
 */

export const DEFAULT_BUSINESS_TIME_ZONE = 'America/Sao_Paulo';

/**
 * Forma aceita: só `Área/Lugar` (ou `Área/Sub/Lugar`), como no banco IANA. Recusa abreviação (`BRT`), deslocamento
 * (`-03`, `UTC-3` — o POSIX inverte o sinal) e texto livre. O mesmo padrão está no CHECK da coluna
 * `public.companies.timezone` (migração 20261203001799).
 */
export const BUSINESS_TIME_ZONE_PATTERN = /^[A-Z][A-Za-z]+(?:\/[A-Za-z0-9][A-Za-z0-9_+-]*){1,2}$/u;
const MAX_TIME_ZONE_LENGTH = 64;

export type BusinessDateErrorCode = 'BUSINESS_DATE_INVALID' | 'BUSINESS_TIME_ZONE_INVALID';

export class BusinessDateError extends Error {
  constructor(readonly code: BusinessDateErrorCode) {
    super(code === 'BUSINESS_DATE_INVALID' ? 'Data ou instante inválido.' : 'Fuso horário inválido (use o nome IANA, ex.: America/Manaus).');
    this.name = 'BusinessDateError';
  }
}

type Parts = { date: string; hour: number; minute: number; weekday: number };

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    if (typeof timeZone !== 'string' || timeZone.length > MAX_TIME_ZONE_LENGTH || !BUSINESS_TIME_ZONE_PATTERN.test(timeZone)) {
      throw new BusinessDateError('BUSINESS_TIME_ZONE_INVALID');
    }
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
      });
    } catch {
      throw new BusinessDateError('BUSINESS_TIME_ZONE_INVALID');
    }
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

/** Nome IANA que o Node conhece e que tem a forma `Área/Lugar`. */
export function isBusinessTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    formatterFor(value);
    return true;
  } catch {
    return false;
  }
}

function validInstant(instant: Date): Date {
  if (!(instant instanceof Date) || Number.isNaN(instant.getTime())) throw new BusinessDateError('BUSINESS_DATE_INVALID');
  return instant;
}

/** Relógio local da empresa no instante: data `AAAA-MM-DD`, hora (0–23), minuto e dia da semana (0 = domingo). */
export function localTimeOf(instant: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): Parts {
  const parts = Object.fromEntries(formatterFor(timeZone).formatToParts(validInstant(instant)).map((part) => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAYS.indexOf(String(parts.weekday)),
  };
}

/** Data de negócio (`AAAA-MM-DD`) de um instante no fuso da empresa. */
export function businessDateOf(instant: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  return localTimeOf(instant, timeZone).date;
}

/** "Hoje" da empresa: a data de negócio do relógio `now` no fuso dela (padrão `America/Sao_Paulo`). */
export function businessToday(now: Date = new Date(), timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): string {
  return businessDateOf(now, timeZone);
}

/** Hora (0–23) do relógio da empresa no instante. */
export function businessHourOf(instant: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): number {
  return localTimeOf(instant, timeZone).hour;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * O instante em que o relógio da empresa marca `date` às `minutes` minutos do dia (0 = meia-noite local). Serve para
 * "começo do dia" e para a abertura da janela da régua. Sem horário de verão no Brasil, a conta é exata; com
 * horário de verão (fuso estrangeiro), a hora que não existe vira a primeira que existe depois.
 */
export function zonedInstant(date: string, minutes: number, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): Date {
  const match = ISO_DATE.exec(date);
  if (!match || !Number.isInteger(minutes) || minutes < 0 || minutes > 24 * 60) throw new BusinessDateError('BUSINESS_DATE_INVALID');
  formatterFor(timeZone);
  const wanted = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 0, minutes);
  let guess = wanted;
  for (let round = 0; round < 3; round += 1) {
    const local = localTimeOf(new Date(guess), timeZone);
    const [y, m, d] = local.date.split('-').map(Number) as [number, number, number];
    const diff = Date.UTC(y, m - 1, d, local.hour, local.minute) - wanted;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

/** Milissegundos de `now` até a próxima meia-noite do relógio da empresa (sempre ≥ 1). */
export function msUntilNextBusinessDay(now: Date, timeZone: string = DEFAULT_BUSINESS_TIME_ZONE): number {
  const today = businessDateOf(now, timeZone);
  const [year, month, day] = today.split('-').map(Number) as [number, number, number];
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
  return Math.max(1, zonedInstant(tomorrow, 0, timeZone).getTime() - validInstant(now).getTime());
}
