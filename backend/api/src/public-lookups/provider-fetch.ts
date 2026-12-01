/**
 * F1-FIX6 item 1: saída de rede comum das consultas públicas feitas pelo backend (feriados, CEP),
 * no padrão da consulta de CNPJ (F1-A3): só https, só endereços públicos (`fetchPinnedPublicUrl`),
 * sem seguir redirecionamento, com prazo e com o corpo lido em stream até um limite de tamanho.
 * O chamador transforma a falha (`ProviderFetchError.reason`) na mensagem para o usuário.
 */
import { fetchPinnedPublicUrl } from '../security/public-network-fetch.js';

export type ProviderFetchFailure = 'not_found' | 'timeout' | 'unavailable' | 'rate_limited';

export class ProviderFetchError extends Error {
  constructor(readonly reason: ProviderFetchFailure) {
    super(`PUBLIC_PROVIDER_${reason.toUpperCase()}`);
    this.name = 'ProviderFetchError';
  }
}

export interface ProviderFetchOptions {
  fetch?: typeof fetch;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
}

const USER_AGENT = 'DZ23/1.0 (https://dz23.com.br; suporte@dz23.com.br)';

class ResponseTooLargeError extends Error {}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ResponseTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Busca e interpreta o JSON do provedor. 404 (e 400) viram `not_found`; o resto, `unavailable`. */
export async function fetchProviderJson(url: URL, options: ProviderFetchOptions): Promise<unknown> {
  if (url.protocol !== 'https:') throw new ProviderFetchError('unavailable');

  // `setTimeout` + AbortController (e não AbortSignal.timeout) para o prazo ser testável com relógio falso.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;

  try {
    let response: Response;
    try {
      response = await fetchPinnedPublicUrl(url, {
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        redirect: 'error',
        signal,
      }, options.fetch);
    } catch {
      throw new ProviderFetchError(timedOut ? 'timeout' : 'unavailable');
    }

    if (response.status === 404 || response.status === 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderFetchError('not_found');
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderFetchError('rate_limited');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderFetchError('unavailable');
    }
    const declaredLength = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declaredLength) && declaredLength > options.maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new ProviderFetchError('unavailable');
    }

    let raw: string;
    try {
      raw = await readBodyWithLimit(response, options.maxBytes);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) throw new ProviderFetchError('unavailable');
      throw new ProviderFetchError(timedOut ? 'timeout' : 'unavailable');
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      throw new ProviderFetchError('unavailable');
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Texto do provedor sem caracteres de controle, espaços colapsados e tamanho limitado. */
export function providerText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = Array.from(value, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || code === 127 ? ' ' : character;
  }).join('').replace(/\s+/gu, ' ').trim();
  return normalized ? normalized.slice(0, maxLength) : undefined;
}

/** Cache LRU em memória com prazo, só de respostas boas. */
export class TtlLruCache<K, V> {
  private readonly entries = new Map<K, { value: V; expiresAt: number }>();

  constructor(
    private readonly maxEntries: number,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get(key: K): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    if (entry.expiresAt <= this.now()) return undefined;
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: K, value: V): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}
