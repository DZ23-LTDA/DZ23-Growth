/**
 * F3-D2: auxiliares HTTP dos adaptadores de Open Finance (prazo único por chamada, corpo com teto,
 * rede pública fixada ou só loopback). Sem segredo em mensagem de erro.
 */
import { businessToday } from '../../../../shared/src/finance.js';
import { fetchPinnedPublicUrl } from '../../security/public-network-fetch.js';
import { BankingProviderError } from './banking-provider.port.js';

/** Prazo de cada chamada ao provedor (link, troca, contas, uma página de transações, revogação). */
export const OPEN_FINANCE_TIMEOUT_MS = 10_000;
/** Uma página de 500 transações cabe com folga em 4 MB. */
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Corpo bruto máximo de um aviso (webhook) — regra global da F3. */
export const MAX_WEBHOOK_BYTES = 256 * 1024;

export type OpenFinanceNetwork = 'public' | 'loopback';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isLoopbackHost(url: URL): boolean {
  const hostname = url.hostname.replace(/^\[|\]$/gu, '');
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Normaliza a base (sem barra final) e confere a rede: público só https; loopback só 127.0.0.1/localhost/::1. */
export function normalizeBaseUrl(raw: string, network: OpenFinanceNetwork, prefix: string): string {
  let base: URL;
  try {
    base = new URL(raw);
  } catch {
    throw new Error(`${prefix}_BASE_URL_INVALID`);
  }
  if (base.username || base.password || base.search || base.hash) throw new Error(`${prefix}_BASE_URL_INVALID`);
  if (network === 'public' && base.protocol !== 'https:') throw new Error('OPEN_FINANCE_BASE_URL_MUST_USE_HTTPS');
  if (network === 'loopback' && !isLoopbackHost(base)) throw new Error('OPEN_FINANCE_SIMULATOR_REQUIRES_LOOPBACK');
  return base.toString().replace(/\/+$/u, '');
}

export type Deadline = { signal: AbortSignal; timedOut: () => boolean };

/** Um prazo só para a chamada inteira (pedido + leitura do corpo). Aborto vira BANKING_TIMEOUT. */
export async function withDeadline<T>(timeoutMs: number, work: (deadline: Deadline) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await work({ signal: controller.signal, timedOut: () => timedOut });
  } catch (error) {
    if (error instanceof BankingProviderError) throw error;
    if (timedOut) throw new BankingProviderError('BANKING_TIMEOUT');
    throw new BankingProviderError('BANKING_UNAVAILABLE');
  } finally {
    clearTimeout(timer);
  }
}

export async function sendRequest(options: {
  network: OpenFinanceNetwork;
  fetchImpl: typeof fetch | undefined;
  url: URL;
  init: { method: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string };
  deadline: Deadline;
}): Promise<Response> {
  const request: RequestInit = { ...options.init, redirect: 'error', signal: options.deadline.signal };
  try {
    return options.network === 'public'
      ? await fetchPinnedPublicUrl(options.url, request, options.fetchImpl)
      : await (options.fetchImpl ?? globalThis.fetch)(options.url, request);
  } catch {
    if (options.deadline.timedOut()) throw new BankingProviderError('BANKING_TIMEOUT');
    throw new BankingProviderError('BANKING_UNAVAILABLE');
  }
}

export async function readBodyWithLimit(response: Response, deadline: Deadline): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new BankingProviderError('BANKING_INVALID_RESPONSE');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof BankingProviderError) throw error;
    if (deadline.timedOut()) throw new BankingProviderError('BANKING_TIMEOUT');
    throw new BankingProviderError('BANKING_UNAVAILABLE');
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Instante ISO 8601 → texto ISO normalizado (milissegundos, UTC). A Polp manda frações de 6 dígitos
 * e, nos parâmetros do aviso, sem fuso: sem fuso é lido como UTC (padrão do Open Finance Brasil).
 */
export function normalizeInstant(value: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/u.exec(value.trim());
  if (!match) return null;
  const [, date, time, fraction, zone] = match;
  // A data tem de existir por si só, com ou sem hora: o Date "ajustaria" 2027-02-30 para 2 de março.
  const day = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== date) return null;
  const iso = time
    ? `${date}T${time.length === 5 ? `${time}:00` : time}.${(fraction ?? '0').slice(0, 3).padEnd(3, '0')}${zone ?? 'Z'}`
    : `${date}T00:00:00.000Z`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

/** Data de lançamento: só a data vale como está; com hora, o dia de São Paulo daquele instante. */
export function postedOnFrom(value: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/u.test(value)) return normalizeInstant(value) ? value : null;
  const instant = normalizeInstant(value);
  return instant ? businessToday(new Date(instant)) : null;
}

export function isIsoDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) && normalizeInstant(value) !== null;
}

/** Só dígitos (CPF/CNPJ); vazio → null. */
export function digitsOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const digits = value.replace(/\D/gu, '');
  return digits.length === 11 || digits.length === 14 ? digits : null;
}

export function textOrNull(value: unknown, max = 200): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text.length === 0 ? null : text.slice(0, max);
}
