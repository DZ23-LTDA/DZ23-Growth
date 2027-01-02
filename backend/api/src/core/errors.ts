import { ZodError } from 'zod';
import { databaseFailure } from '../database/transient-error.js';
import { RequestSecurityContextError } from '../security/index.js';
import { sanitizeErrorText } from './log-error-serializer.js';
import { maskStructured } from './sensitive-text.js';

import type { FastifyError } from 'fastify';
import type { DatabaseFailure } from '../database/transient-error.js';

export type NormalizedError = {
  statusCode: number;
  code: string;
  message: string;
  details: Record<string, unknown>;
  /** Headers the error itself asks for, e.g. `Retry-After` on a 503. */
  headers?: Record<string, string>;
};

/** Código que não é texto (o número da operação abortada, por exemplo) não é do Fastify nem do domínio: segue como erro comum. */
function isFastifyError(error: unknown): error is FastifyError {
  return typeof error === 'object' && error !== null && 'code' in error && (typeof error.code === 'string' || error.code === undefined);
}

function hasStatusCode(error: unknown): error is { statusCode: number; message?: string; code?: string } {
  return typeof error === 'object'
    && error !== null
    && 'statusCode' in error
    && typeof error.statusCode === 'number';
}

/** SEG-13: o que chega à tela passa pelo mesmo filtro do log (o texto pode ter vindo do provedor ou do banco). */
export function normalizeError(error: unknown): NormalizedError {
  const normalized = normalize(error);
  return {
    ...normalized,
    message: sanitizeErrorText(normalized.message),
    details: maskStructured(normalized.details, sanitizeErrorText) as Record<string, unknown>,
  };
}

function normalize(error: unknown): NormalizedError {
  if (error instanceof RequestSecurityContextError) {
    return {
      statusCode: 400,
      code: error.code,
      message: error.message,
      details: {},
    };
  }

  if (error instanceof ZodError) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Request validation failed.',
      details: { issues: error.issues },
    };
  }

  const gaveUp = databaseGaveUp(error);
  if (gaveUp) {
    return {
      statusCode: 503,
      ...(gaveUp === 'ocupado'
        ? { code: 'DATABASE_BUSY', message: 'O sistema demorou mais do que devia e o pedido não foi concluído. Espere um instante e tente de novo.' }
        // A conexão pode ter caído na hora da confirmação: a resposta não promete que nada foi gravado.
        : { code: 'REQUEST_INTERRUPTED', message: 'O pedido foi interrompido antes de terminar. Tente de novo; se ele já aparecer na lista, não precisa repetir.' }),
      details: {},
      headers: { 'Retry-After': '5' },
    };
  }

  if (isFastifyError(error)) {
    if (error.validation) {
      return {
        statusCode: 400,
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed.',
        details: { validation: error.validation },
      };
    }

    if (error.code?.startsWith('FST_JWT') || error.name?.includes('JWT')) {
      return {
        statusCode: error.statusCode ?? 401,
        code: 'JWT_ERROR',
        message: 'Invalid authentication token.',
        details: {},
      };
    }

    const statusCode = error.statusCode ?? 500;

    return withHeaders({
      statusCode,
      code: error.code ?? 'FASTIFY_ERROR',
      message: statusCode < 500 || exposesMessage(error) ? error.message : 'Internal server error.',
      // isFastifyError matches anything carrying a `code`, so domain errors land
      // here too and their details would be dropped before the branch below.
      details: statusCode < 500 ? detailsOf(error) : {},
    }, error);
  }

  if (hasStatusCode(error)) {
    return withHeaders({
      statusCode: error.statusCode,
      code: typeof error.code === 'string' ? error.code : (error.statusCode === 429 ? 'RATE_LIMIT_EXCEEDED' : 'HTTP_ERROR'),
      message: (error.statusCode < 500 || exposesMessage(error)) && error.message
        ? error.message
        : 'Internal server error.',
      // Only for answered client errors: a 5xx must not leak internal state.
      details: error.statusCode < 500 ? detailsOf(error) : {},
    }, error);
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_SERVER_ERROR',
    message: 'Internal server error.',
    details: {},
  };
}

/** Só o erro do próprio banco. O do produto, que já tem situação e texto, continua como veio, mesmo com o do banco na causa. */
function databaseGaveUp(error: unknown): DatabaseFailure | null {
  let current = error as { statusCode?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < 5; depth += 1) {
    if (current.statusCode !== undefined) return null;
    current = current.cause as typeof current;
  }
  return databaseFailure(error);
}

function detailsOf(error: unknown): Record<string, unknown> {
  if (typeof error !== 'object' || error === null) return {};
  const candidate = (error as { details?: unknown }).details;
  const providerCode = (error as { providerCode?: unknown }).providerCode;
  const details = typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate)
    ? candidate as Record<string, unknown>
    : {};
  // FIX-O9 (item 6): erro de provedor (código do contrato do emissor, ex.: OpenNotasV2Error) leva o `providerCode` à tela; a
  // lista de detalhes dele (campo/item/tag, nunca segredo) vai em `items`.
  if (typeof providerCode !== 'string' || providerCode === '' || 'providerCode' in details) return details;
  return {
    ...details,
    providerCode,
    ...(Array.isArray(candidate) && candidate.length > 0 ? { items: candidate } : {}),
  };
}

/** A 5xx message reaches the client only when the error was built for it. */
function exposesMessage(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { expose?: unknown }).expose === true;
}

/** Cabeçalhos que um erro pode pedir para a resposta (F0-B7). */
const ALLOWED_ERROR_RESPONSE_HEADERS: ReadonlySet<string> = new Set(['retry-after']);

function withHeaders(normalized: NormalizedError, error: unknown): NormalizedError {
  if (typeof error !== 'object' || error === null) return normalized;
  // Dedicated name: `headers` on third-party errors (Stripe, fetch) carries the
  // upstream response headers, which must never be echoed to our client.
  const candidate = (error as { responseHeaders?: unknown }).responseHeaders;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return normalized;

  // F0-B7: só cabeçalhos da lista permitida chegam ao cliente (nada de Set-Cookie, Location etc.).
  const headers = Object.fromEntries(
    Object.entries(candidate).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string' && ALLOWED_ERROR_RESPONSE_HEADERS.has(entry[0].toLowerCase())),
  );
  return Object.keys(headers).length > 0 ? { ...normalized, headers } : normalized;
}
