/**
 * Endereço por CEP pelo backend (F1-FIX6 item 1).
 *
 * O cadastro da empresa chamava ViaCEP, BrasilAPI e OpenCEP direto do navegador, expondo o IP do
 * cliente. Agora o navegador chama `GET /api/lookups/cep/:cep` e esta função consulta o ViaCEP e,
 * se ele falhar ou não conhecer o CEP, a BrasilAPI — sempre por `fetchPinnedPublicUrl` (só https,
 * só endereço público), com prazo, corpo de até 16 KB e cache em memória. Qualquer falha termina
 * numa mensagem que diz a próxima ação: preencher o endereço na mão.
 */
import { PublicLookupError } from './open-food-facts.lookup.js';
import { ProviderFetchError, TtlLruCache, fetchProviderJson, providerText } from './provider-fetch.js';

export const CEP_LOOKUP_TIMEOUT_MS = 5_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 2_000;
const MANUAL_FILL_HINT = 'Preencha o endereço manualmente.';

export type CepProviderName = 'viacep' | 'brasilapi';

export interface CepProvider {
  name: CepProviderName;
  /** URL com `{cep}` no lugar do CEP (8 dígitos). Só https. */
  urlTemplate: string;
}

export const CEP_LOOKUP_DEFAULT_PROVIDERS: readonly CepProvider[] = Object.freeze([
  { name: 'viacep', urlTemplate: 'https://viacep.com.br/ws/{cep}/json/' },
  { name: 'brasilapi', urlTemplate: 'https://brasilapi.com.br/api/cep/v2/{cep}' },
]);

export interface CepLookupResult {
  cep: string;
  street: string;
  neighborhood: string;
  city: string;
  state: string;
  ibgeCode?: string;
  provider: CepProviderName | 'cache';
}

export type CepLookupErrorCode =
  | 'CEP_INVALID'
  | 'CEP_NOT_FOUND'
  | 'CEP_PROVIDER_TIMEOUT'
  | 'CEP_PROVIDER_UNAVAILABLE'
  | 'CEP_RATE_LIMITED';

/** `expose`: a mensagem chega ao cliente também nos 5xx; `responseHeaders` só leva o `retry-after`. */
export class CepLookupError extends PublicLookupError {
  readonly expose = true;
  readonly responseHeaders?: Record<string, string>;

  constructor(code: CepLookupErrorCode, message: string, statusCode: number, retryAfterSeconds?: number) {
    super(code, message, statusCode);
    this.name = 'CepLookupError';
    if (retryAfterSeconds !== undefined) this.responseHeaders = { 'retry-after': String(retryAfterSeconds) };
  }
}

export function invalidCepError(): CepLookupError {
  return new CepLookupError('CEP_INVALID', 'CEP inválido. Informe os 8 dígitos.', 400);
}

export function cepRateLimitedError(retryAfterSeconds: number): CepLookupError {
  return new CepLookupError('CEP_RATE_LIMITED', `Muitas consultas de CEP em pouco tempo. Aguarde um minuto ou ${MANUAL_FILL_HINT.toLowerCase()}`, 429, retryAfterSeconds);
}

function notFoundError(): CepLookupError {
  return new CepLookupError('CEP_NOT_FOUND', `Não encontramos este CEP. ${MANUAL_FILL_HINT}`, 404);
}

function timeoutError(): CepLookupError {
  return new CepLookupError('CEP_PROVIDER_TIMEOUT', `A consulta de CEP demorou para responder. Tente de novo ou ${MANUAL_FILL_HINT.toLowerCase()}`, 504);
}

function unavailableError(): CepLookupError {
  return new CepLookupError('CEP_PROVIDER_UNAVAILABLE', `A consulta de CEP está indisponível agora. ${MANUAL_FILL_HINT}`, 502);
}

export class CepLookupCache extends TtlLruCache<string, CepLookupResult> {
  constructor(options: { maxEntries?: number; ttlMs?: number; now?: () => number } = {}) {
    super(options.maxEntries ?? CACHE_MAX_ENTRIES, options.ttlMs ?? CACHE_TTL_MS, options.now);
  }
}

export interface CepLookupOptions {
  fetch?: typeof fetch;
  providers?: readonly CepProvider[];
  timeoutMs?: number;
  signal?: AbortSignal;
  cache?: CepLookupCache;
}

export function normalizeCep(input: string): string | null {
  const digits = (input ?? '').replace(/\D/gu, '');
  return /^\d{8}$/u.test(digits) ? digits : null;
}

export async function lookupCep(input: string, options: CepLookupOptions = {}): Promise<CepLookupResult> {
  const cep = normalizeCep(input);
  if (!cep) throw invalidCepError();

  const cached = options.cache?.get(cep);
  if (cached) return { ...cached, provider: 'cache' };

  let sawNotFound = false;
  let sawTimeout = false;
  for (const provider of options.providers ?? CEP_LOOKUP_DEFAULT_PROVIDERS) {
    let payload: unknown;
    try {
      payload = await fetchProviderJson(new URL(provider.urlTemplate.replace('{cep}', cep)), {
        timeoutMs: options.timeoutMs ?? CEP_LOOKUP_TIMEOUT_MS,
        maxBytes: MAX_RESPONSE_BYTES,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      const reason = error instanceof ProviderFetchError ? error.reason : 'unavailable';
      if (reason === 'not_found') sawNotFound = true;
      if (reason === 'timeout') sawTimeout = true;
      continue;
    }
    const result = mapPayload(cep, provider.name, payload);
    if (result === 'not_found') {
      sawNotFound = true;
      continue;
    }
    if (!result) continue;
    options.cache?.set(cep, result);
    return result;
  }
  if (sawNotFound) throw notFoundError();
  if (sawTimeout) throw timeoutError();
  throw unavailableError();
}

function mapPayload(cep: string, provider: CepProviderName, payload: unknown): CepLookupResult | 'not_found' | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const data = payload as Record<string, unknown>;
  // ViaCEP responde 200 com `{ "erro": true }` para CEP que não existe.
  if (data.erro === true || data.erro === 'true') return 'not_found';
  const fields = provider === 'viacep'
    ? { street: data.logradouro, neighborhood: data.bairro, city: data.localidade, state: data.uf, ibge: data.ibge }
    : { street: data.street, neighborhood: data.neighborhood, city: data.city, state: data.state, ibge: undefined };
  const providerCep = typeof data.cep === 'string' ? normalizeCep(data.cep) : null;
  if (typeof data.cep === 'string' && providerCep !== cep) return null;
  const city = providerText(fields.city, 120);
  const state = typeof fields.state === 'string' && /^[A-Za-z]{2}$/u.test(fields.state.trim()) ? fields.state.trim().toUpperCase() : undefined;
  if (!city || !state) return null;
  const ibgeCode = typeof fields.ibge === 'string' && /^\d{7}$/u.test(fields.ibge.trim()) ? fields.ibge.trim() : undefined;
  return {
    cep,
    street: providerText(fields.street, 200) ?? '',
    neighborhood: providerText(fields.neighborhood, 120) ?? '',
    city,
    state,
    ...(ibgeCode ? { ibgeCode } : {}),
    provider,
  };
}
