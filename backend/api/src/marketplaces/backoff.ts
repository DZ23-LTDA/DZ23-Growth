/**
 * F7-A6 (REQ-F7-046; decisão 19): classificar a falha de uma chamada à loja e decidir quanto esperar.
 *
 * O limite é o que a loja informa na resposta; nenhum número de terceiro fica no código. A espera pedida por ela nunca é
 * encurtada: se passar do teto, o trabalho é adiado (sai da fila de agora e volta depois), em vez de prender o processo.
 */
import { MarketplaceError } from './marketplace.port.js';

export interface BackoffPolicy {
  /** Espera da 1ª repetição quando a loja não informa. Dobra a cada tentativa. */
  baseMs: number;
  /** Maior espera com o trabalho na mão. */
  ceilingMs: number;
  maxAttempts: number;
}

/** Limites NOSSOS (configuração, não regra de loja). */
export const DEFAULT_BACKOFF_POLICY: Readonly<BackoffPolicy> = Object.freeze({ baseMs: 1_000, ceilingMs: 5 * 60_000, maxAttempts: 8 });

/** Onde a loja informa a espera depois do limite. `corpo`: o adaptador calcula e passa em `retryAfterMs`. */
export type RateLimitHint =
  | { in: 'retry_after' }
  | { in: 'cabecalho'; name: string; unit: 'ms' | 's' }
  | { in: 'corpo' }
  | { in: 'nenhum' };

export type BackoffDecision =
  | { action: 'repetir' | 'adiar'; delayMs: number }
  /** Escrita de resultado desconhecido: consulte a loja antes de qualquer repetição. */
  | { action: 'conferir'; delayMs: null }
  | { action: 'parar'; delayMs: null };

const DIGITS = /^\d{1,10}$/u;
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/u;

/** `Retry-After` (RFC 9110): segundos inteiros ou data HTTP. Data no passado = 0; fora do formato = `null`. */
export function parseRetryAfter(value: string | null, now: Date): number | null {
  const text = value?.trim() ?? '';
  if (DIGITS.test(text)) return Number(text) * 1_000;
  if (!HTTP_DATE.test(text)) return null;
  const at = Date.parse(text);
  return Number.isNaN(at) ? null : Math.max(0, at - now.getTime());
}

function requestedWait(headers: Headers, hint: RateLimitHint, now: Date): number | null {
  const standard = parseRetryAfter(headers.get('retry-after'), now);
  if (hint.in !== 'cabecalho') return standard;
  const own = headers.get(hint.name)?.trim() ?? '';
  if (!DIGITS.test(own)) return standard;
  return Math.max(Number(own) * (hint.unit === 's' ? 1_000 : 1), standard ?? 0);
}

/** Resposta HTTP que não é 2xx → falha. O corpo não é lido aqui de propósito: não entra no erro. */
export function classifyHttpFailure(response: { status: number; headers: Headers }, hint: RateLimitHint, now: Date): MarketplaceError {
  const { status } = response;
  if (status === 429) return new MarketplaceError('rate_limited', 'MARKETPLACE_RATE_LIMITED', { retryAfterMs: requestedWait(response.headers, hint, now) });
  if (status >= 500 || status === 408) return new MarketplaceError('uncertain', 'MARKETPLACE_UNAVAILABLE');
  if (status === 401) return new MarketplaceError('rejected', 'MARKETPLACE_TOKEN_REJECTED');
  if (status === 403) return new MarketplaceError('rejected', 'MARKETPLACE_PERMISSION_DENIED');
  if (status === 404) return new MarketplaceError('rejected', 'MARKETPLACE_NOT_FOUND');
  return new MarketplaceError('rejected', 'MARKETPLACE_REJECTED');
}

/** A conexão nem abriu: a loja não recebeu nada. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function errorCodes(error: unknown, depth = 0): string[] {
  if (depth > 4 || typeof error !== 'object' || error === null) return [];
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return [...(typeof code === 'string' ? [code] : []), ...errorCodes(cause, depth + 1)];
}

/**
 * Falha do transporte → falha da loja. Só o que com certeza não saiu é `not_attempted`; o resto é incerto. O erro original
 * não vai junto (nem em `cause`): a mensagem dele pode trazer o endereço com o token.
 */
export function classifyTransportFailure(error: unknown): MarketplaceError {
  const codes = errorCodes(error);
  if (codes.includes('PUBLIC_NETWORK_TARGET_REJECTED')) return new MarketplaceError('not_attempted', 'MARKETPLACE_UNREACHABLE');
  if (codes.some((code) => NEVER_SENT.has(code))) return new MarketplaceError('not_attempted', 'MARKETPLACE_UNREACHABLE', { retryable: true });
  const { name } = (error ?? {}) as { name?: unknown };
  if (name === 'TimeoutError' || name === 'AbortError') return new MarketplaceError('uncertain', 'MARKETPLACE_TIMEOUT');
  return new MarketplaceError('uncertain', 'MARKETPLACE_UNAVAILABLE');
}

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

async function readText(response: Response): Promise<string> {
  if (!response.body) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.byteLength;
    if (size > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Uma chamada à loja, com prazo (inclui ler o corpo), tamanho limitado, sem seguir redirecionamento e com toda falha já
 * classificada. O adaptador real passa um `fetch` que usa `fetchPinnedPublicUrl`; o do simulador, o `fetch` comum em loopback.
 */
export async function requestMarketplaceJson(
  url: URL, init: RequestInit,
  options: { fetch: (url: URL, init: RequestInit) => Promise<Response>; timeoutMs: number; waitHint: RateLimitHint; now: () => Date },
): Promise<{ headers: Headers; body: unknown }> {
  let response: Response;
  let text: string;
  try {
    const deadline = AbortSignal.timeout(options.timeoutMs);
    response = await options.fetch(url, { ...init, redirect: 'manual', signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw classifyHttpFailure(response, options.waitHint, options.now());
    }
    text = await readText(response);
  } catch (error) {
    throw error instanceof MarketplaceError ? error : classifyTransportFailure(error);
  }
  if (text === '') return { headers: response.headers, body: null };
  try {
    return { headers: response.headers, body: JSON.parse(text) as unknown };
  } catch {
    throw new MarketplaceError('uncertain', 'MARKETPLACE_RESPONSE_INVALID');
  }
}

/**
 * O que fazer depois da falha. `attempt` começa em 1 e volta a 1 quando a leitura avança de página. Renovar token é
 * `escrita`: em várias lojas o token de renovação vale uma vez.
 */
export function backoffDecision(input: {
  error: unknown;
  attempt: number;
  operation: 'leitura' | 'escrita';
  policy?: BackoffPolicy;
  /** 0 a 1; espalha as repetições de várias empresas. */
  random?: () => number;
}): BackoffDecision {
  const { error, attempt, operation } = input;
  const policy = input.policy ?? DEFAULT_BACKOFF_POLICY;
  if (!(error instanceof MarketplaceError) || !error.retryable) return { action: 'parar', delayMs: null };
  if (error.kind === 'uncertain' && operation === 'escrita') return { action: 'conferir', delayMs: null };
  if (attempt >= policy.maxAttempts) return { action: 'parar', delayMs: null };
  const random = (input.random ?? Math.random)();
  if (error.retryAfterMs !== null) {
    if (error.retryAfterMs > policy.ceilingMs) return { action: 'adiar', delayMs: error.retryAfterMs };
    return { action: 'repetir', delayMs: Math.min(policy.ceilingMs, Math.ceil(error.retryAfterMs + random * policy.baseMs)) };
  }
  const full = Math.min(policy.ceilingMs, policy.baseMs * 2 ** Math.min(attempt - 1, 30));
  return { action: 'repetir', delayMs: Math.max(1, Math.round(full / 2 + (random * full) / 2)) };
}
