/**
 * F2-D2: adaptador do SGS (Sistema Gerenciador de Séries Temporais) do Banco Central.
 *
 * Contrato público conferido em 2026-12-01 (evidencias/F02/D2/00-contrato-bcb-real.txt; o catálogo
 * Dados Abertos do BCB publica estes mesmos recursos por série):
 *   GET {base}/dados/serie/bcdata.sgs.{serie}/dados?formato=json&dataInicial=dd/MM/aaaa&dataFinal=dd/MM/aaaa
 *   200 → [{ "data": "01/01/2024", "valor": "0.42" }]   valor em TEXTO, pode ser negativo
 *   404 → { "erro": { "statusCode": 404, "detail": "...Value(s) not found" } }
 *   400 → { "erro": "dataInicial invalida. ..." }
 * O 404 é o MESMO para série inexistente e para período sem valor publicado. Por isso:
 * `fetchSeries` (série qualquer) traduz 404 em INDEX_SERIES_NOT_FOUND; `monthly` (só as 3 séries
 * oficiais do DZ23) trata esse 404 como "nenhum mês publicado no período" e devolve lista vazia — o
 * serviço vê os meses como ausentes e nunca assume zero.
 *
 * Rede: `public` (produção e padrão) sai por `fetchPinnedPublicUrl`, só https e só endereço público;
 * `loopback` (simulador local, nunca em produção — o env recusa) só fala com 127.0.0.1/localhost/::1.
 * O valor nunca passa por parseFloat: é validado e normalizado como texto.
 */
import { fetchPinnedPublicUrl } from '../../security/public-network-fetch.js';
import {
  IndexRateProviderError,
  SGS_SERIES,
  isCompetence,
  lastDayOfMonth,
  monthsBetween,
  normalizePercent,
  type IndexCode,
  type IndexRateMonth,
  type IndexRateProvider,
} from './index-rate.port.js';

export const BCB_SGS_DEFAULT_BASE_URL = 'https://api.bcb.gov.br';
export const BCB_SGS_TIMEOUT_MS = 8_000;
/** Uma série mensal tem 12 linhas por ano; 512 KB cobre décadas com folga. */
const MAX_RESPONSE_BYTES = 512 * 1024;
/** Pedido de no máximo 10 anos por vez (o reajuste usa 12 meses; o resto é folga). */
const MAX_MONTHS_PER_REQUEST = 120;
const USER_AGENT = 'DZ23/1.0 (https://dz23.com.br; suporte@dz23.com.br)';

export type BcbSgsNetwork = 'public' | 'loopback';

export interface BcbSgsAdapterOptions {
  baseUrl?: string;
  network: BcbSgsNetwork;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

function isLoopbackHost(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function timeoutError(): IndexRateProviderError {
  return new IndexRateProviderError('INDEX_PROVIDER_TIMEOUT', 'O Banco Central demorou para responder. O reajuste fica para a próxima tentativa; tente de novo mais tarde.', 504);
}

function unavailableError(): IndexRateProviderError {
  return new IndexRateProviderError('INDEX_PROVIDER_UNAVAILABLE', 'O serviço de índices do Banco Central está indisponível agora. O reajuste fica para a próxima tentativa; tente de novo mais tarde.', 502);
}

function invalidResponseError(): IndexRateProviderError {
  return new IndexRateProviderError('INDEX_PROVIDER_INVALID_RESPONSE', 'O Banco Central devolveu um índice em formato inesperado. Nada foi aplicado; avise o suporte do DZ23.', 502);
}

function invalidRequestError(): IndexRateProviderError {
  return new IndexRateProviderError('INDEX_PROVIDER_INVALID_REQUEST', 'Período de índice inválido: use meses AAAA-MM, com o início antes do fim (até 10 anos).', 400);
}

function notFoundError(): IndexRateProviderError {
  return new IndexRateProviderError('INDEX_SERIES_NOT_FOUND', 'O Banco Central não tem valores desta série no período pedido. Confira o índice ou aguarde a publicação do mês.', 404);
}

function brDate(month: string, day: number): string {
  const [year, monthNumber] = month.split('-');
  return `${String(day).padStart(2, '0')}/${monthNumber}/${year}`;
}

/** "01/03/2027" → "2027-03" (o SGS data a variação mensal no dia 1). */
function monthOfBrDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(value.trim());
  if (!match) return null;
  const month = `${match[3]}-${match[2]}`;
  return isCompetence(month) ? month : null;
}

class ResponseTooLargeError extends Error {}

async function readBodyWithLimit(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class BcbSgsAdapter implements IndexRateProvider {
  private readonly baseUrl: string;
  private readonly network: BcbSgsNetwork;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: BcbSgsAdapterOptions) {
    const base = new URL(options.baseUrl ?? BCB_SGS_DEFAULT_BASE_URL);
    if (options.network === 'public' && base.protocol !== 'https:') throw new Error('BCB_SGS_BASE_URL_MUST_USE_HTTPS');
    if (options.network === 'loopback' && !isLoopbackHost(base)) throw new Error('BCB_SGS_SIMULATOR_REQUIRES_LOOPBACK');
    if (base.username || base.password || base.search || base.hash) throw new Error('BCB_SGS_BASE_URL_INVALID');
    this.baseUrl = base.toString().replace(/\/+$/u, '');
    this.network = options.network;
    this.timeoutMs = options.timeoutMs ?? BCB_SGS_TIMEOUT_MS;
    this.fetchImpl = options.fetch;
  }

  async monthly(index: IndexCode, from: string, to: string): Promise<IndexRateMonth[]> {
    const series = SGS_SERIES[index];
    if (series === undefined) throw invalidRequestError();
    try {
      return await this.fetchSeries(series, from, to);
    } catch (error) {
      // Série oficial conhecida: o 404 do SGS aqui só pode ser "nenhum valor publicado no período".
      if (error instanceof IndexRateProviderError && error.code === 'INDEX_SERIES_NOT_FOUND') return [];
      throw error;
    }
  }

  /** Série qualquer do SGS (código numérico); 404 → INDEX_SERIES_NOT_FOUND. */
  async fetchSeries(series: number, from: string, to: string): Promise<IndexRateMonth[]> {
    if (!Number.isInteger(series) || series <= 0 || !isCompetence(from) || !isCompetence(to)) throw invalidRequestError();
    let months: string[];
    try {
      months = monthsBetween(from, to);
    } catch {
      throw invalidRequestError();
    }
    if (months.length > MAX_MONTHS_PER_REQUEST) throw invalidRequestError();

    const url = new URL(`${this.baseUrl}/dados/serie/bcdata.sgs.${series}/dados`);
    url.searchParams.set('formato', 'json');
    url.searchParams.set('dataInicial', brDate(from, 1));
    url.searchParams.set('dataFinal', brDate(to, lastDayOfMonth(to)));
    const raw = await this.request(url);

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw invalidResponseError();
    }
    if (!Array.isArray(parsed)) throw invalidResponseError();
    const wanted = new Set(months);
    const byMonth = new Map<string, string>();
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) throw invalidResponseError();
      const month = monthOfBrDate((item as { data?: unknown }).data);
      const value = (item as { valor?: unknown }).valor;
      const percent = typeof value === 'string' ? normalizePercent(value) : null;
      if (month === null || percent === null) throw invalidResponseError();
      if (byMonth.has(month)) throw invalidResponseError();
      byMonth.set(month, percent);
    }
    return months.filter((month) => wanted.has(month) && byMonth.has(month)).map((month) => ({ month, percent: byMonth.get(month)! }));
  }

  private async request(url: URL): Promise<string> {
    // setTimeout + AbortController (e não AbortSignal.timeout) para o prazo valer também na leitura do corpo.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const init: RequestInit = {
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      redirect: 'error',
      signal: controller.signal,
    };
    try {
      let response: Response;
      try {
        response = this.network === 'public'
          ? await fetchPinnedPublicUrl(url, init, this.fetchImpl)
          : await (this.fetchImpl ?? globalThis.fetch)(url, init);
      } catch {
        if (timedOut) throw timeoutError();
        throw unavailableError();
      }

      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        throw notFoundError();
      }
      if (response.status === 400) {
        await response.body?.cancel().catch(() => undefined);
        throw invalidRequestError();
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw unavailableError();
      }
      const declared = Number(response.headers.get('content-length') ?? '0');
      if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        throw unavailableError();
      }
      try {
        return await readBodyWithLimit(response);
      } catch (error) {
        if (error instanceof ResponseTooLargeError) throw unavailableError();
        if (timedOut) throw timeoutError();
        throw unavailableError();
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
