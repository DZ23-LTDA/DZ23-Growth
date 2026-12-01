/**
 * Feriados nacionais pelo backend (F1-FIX6 item 1).
 *
 * A Agenda chamava a BrasilAPI direto do navegador, expondo o IP do cliente a um provedor externo
 * (a mesma regra que tirou a consulta de CNPJ do navegador na A3). Agora o navegador chama
 * `GET /api/lookups/holidays/:year` e esta função consulta o provedor por `fetchPinnedPublicUrl`
 * (só https, só endereço público), com prazo de 8 s, corpo de até 64 KB e cache em memória por ano.
 * Devolve só data, nome e tipo de cada feriado do ano pedido.
 */
import { PublicLookupError } from './open-food-facts.lookup.js';
import { ProviderFetchError, TtlLruCache, fetchProviderJson, providerText } from './provider-fetch.js';

export const HOLIDAYS_LOOKUP_DEFAULT_BASE_URL = 'https://brasilapi.com.br/api/feriados/v1';
export const HOLIDAYS_LOOKUP_TIMEOUT_MS = 8_000;
const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_HOLIDAYS = 100;
// Feriado de um ano não muda; a semana só limita a memória e pega correções do provedor.
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CACHE_MAX_YEARS = 50;
// Faixa que a BrasilAPI atende.
const MIN_YEAR = 1900;
const MAX_YEAR = 2199;

export interface HolidayInfo {
  date: string;
  name: string;
  type: string;
}

export type HolidaysLookupErrorCode =
  | 'HOLIDAYS_INVALID_YEAR'
  | 'HOLIDAYS_NOT_FOUND'
  | 'HOLIDAYS_PROVIDER_TIMEOUT'
  | 'HOLIDAYS_PROVIDER_UNAVAILABLE'
  | 'HOLIDAYS_RATE_LIMITED';

/** `expose`: a mensagem chega ao cliente também nos 5xx (como na consulta de CNPJ). */
export class HolidaysLookupError extends PublicLookupError {
  readonly expose = true;

  constructor(code: HolidaysLookupErrorCode, message: string, statusCode: number) {
    super(code, message, statusCode);
    this.name = 'HolidaysLookupError';
  }
}

export function invalidYearError(): HolidaysLookupError {
  return new HolidaysLookupError('HOLIDAYS_INVALID_YEAR', `Ano inválido. Use um ano entre ${MIN_YEAR} e ${MAX_YEAR}.`, 400);
}

function failureError(reason: ProviderFetchError['reason']): HolidaysLookupError {
  if (reason === 'not_found') {
    return new HolidaysLookupError('HOLIDAYS_NOT_FOUND', 'Não temos os feriados deste ano. A agenda segue funcionando sem eles.', 404);
  }
  if (reason === 'timeout') {
    return new HolidaysLookupError('HOLIDAYS_PROVIDER_TIMEOUT', 'A lista de feriados demorou para responder. A agenda segue funcionando; tente de novo mais tarde.', 504);
  }
  return new HolidaysLookupError('HOLIDAYS_PROVIDER_UNAVAILABLE', 'A lista de feriados está indisponível agora. A agenda segue funcionando; tente de novo mais tarde.', 502);
}

/** Cache por ano, só de respostas boas. */
export class HolidaysLookupCache extends TtlLruCache<number, HolidayInfo[]> {
  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    super(options.maxEntries ?? CACHE_MAX_YEARS, options.ttlMs ?? CACHE_TTL_MS, options.now);
  }
}

export interface HolidaysLookupOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  cache?: HolidaysLookupCache;
}

export function parseHolidayYear(input: string | number): number | null {
  const text = typeof input === 'number' ? String(input) : input.trim();
  if (!/^\d{4}$/u.test(text)) return null;
  const year = Number(text);
  return year >= MIN_YEAR && year <= MAX_YEAR ? year : null;
}

export async function lookupHolidays(input: string | number, options: HolidaysLookupOptions = {}): Promise<HolidayInfo[]> {
  const year = parseHolidayYear(input);
  if (year === null) throw invalidYearError();

  const cached = options.cache?.get(year);
  if (cached) return cached;

  const baseUrl = (options.baseUrl ?? HOLIDAYS_LOOKUP_DEFAULT_BASE_URL).replace(/\/+$/u, '');
  let payload: unknown;
  try {
    payload = await fetchProviderJson(new URL(`${baseUrl}/${year}`), {
      timeoutMs: options.timeoutMs ?? HOLIDAYS_LOOKUP_TIMEOUT_MS,
      maxBytes: MAX_RESPONSE_BYTES,
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (error instanceof ProviderFetchError) throw failureError(error.reason === 'rate_limited' ? 'unavailable' : error.reason);
    throw failureError('unavailable');
  }
  if (!Array.isArray(payload)) throw failureError('unavailable');

  const result = mapHolidays(year, payload);
  options.cache?.set(year, result);
  return result;
}

function mapHolidays(year: number, payload: unknown[]): HolidayInfo[] {
  const result: HolidayInfo[] = [];
  for (const item of payload.slice(0, MAX_HOLIDAYS)) {
    if (typeof item !== 'object' || item === null) continue;
    const { date, name, type } = item as { date?: unknown; name?: unknown; type?: unknown };
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(date) || !date.startsWith(`${year}-`)) continue;
    const safeName = providerText(name, 120);
    if (!safeName) continue;
    result.push({ date, name: safeName, type: providerText(type, 40) ?? 'national' });
  }
  return result;
}
