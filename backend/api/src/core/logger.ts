import { sanitizeLogErrorMessage, serializeLogError } from './log-error-serializer.js';

import { maskSensitiveText, maskStructured } from './sensitive-text.js';

import type { AppEnv } from '../config/env.js';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { LoggerOptions } from 'pino';

const redactPaths = [
  'req.headers.authorization',
  'req.headers.cookie',
  'request.headers.authorization',
  'request.headers.cookie',
  'req.body.password',
  'req.body.certificateBase64',
  'request.body.password',
  'request.body.certificateBase64',
  '*.password',
  '*.certificateBase64',
  '*.arquivo_certificado_base64',
  '*.senha_certificado',
  '*.token',
  '*.secret',
  '*.accessKey',
  '*.secretKey',
  '*.MINIO_ACCESS_KEY',
  '*.MINIO_SECRET_KEY',
  '*.JWT_SECRET',
];

/**
 * A client that closes the connection before the response finishes is a fact of
 * the internet, not a server error. Fastify's stream handling logs it as one:
 * over six hours of production traffic, ERR_STREAM_PREMATURE_CLOSE accounted for
 * every single error-level line. Any genuine error was buried in it, and any
 * alert on the error rate was either always firing or permanently ignored.
 */
function isClientDisconnect(argument: unknown): boolean {
  const error = (argument as { err?: unknown; code?: unknown } | undefined);
  if (!error || typeof error !== 'object') return false;
  const code = (error.code ?? (error.err as { code?: unknown } | undefined)?.code);
  return code === 'ERR_STREAM_PREMATURE_CLOSE';
}

/**
 * F0-G2 item 3: sem mensagem explícita, o pino usa `err.message` CRU como `msg` — fora do
 * serializador (DrizzleQueryError: "Failed query: <sql>
params: <PII>"). Aqui a mensagem
 * derivada do erro passa pelo mesmo filtro.
 */
function withSafeErrorMessage(args: unknown[]): unknown[] {
  const [first, ...rest] = args;
  // F0-G3 item 4: Error como primeiro argumento (`log.error(error)`) vira `{ err: error }`,
  // que passa pelo serializador; sem mensagem explícita, a derivada do erro é filtrada.
  if (first instanceof Error) {
    return rest.length > 0 ? [{ err: first }, ...rest] : [{ err: first }, sanitizeLogErrorMessage(first.message)];
  }
  if (args.length !== 1 || !first || typeof first !== 'object') return args;
  const candidate = (first as { err?: unknown; error?: unknown }).err ?? (first as { error?: unknown }).error;
  if (!(candidate instanceof Error)) return args;
  return [first, sanitizeLogErrorMessage(candidate.message)];
}

/** SEG-13: texto solto no log passa pela mesma máscara da mensagem de erro. */
function withMaskedText(args: unknown[]): unknown[] {
  return args.map((argument) => (typeof argument === 'string' ? maskSensitiveText(argument) : argument));
}

/** Endereço para o log: decodificado (e-mail chega com %40) e mascarado. */
export function maskLogUrl(url: string): string {
  try {
    return maskSensitiveText(decodeURIComponent(url));
  } catch {
    return '[invalid-route]';
  }
}

export function createLoggerOptions(env: Pick<AppEnv, 'LOG_LEVEL' | 'NODE_ENV' | 'SERVICE_NAME'>): LoggerOptions {
  return {
    level: env.LOG_LEVEL,
    // F0-G (M1): erro de banco não grava consulta, parâmetros (PII) nem detail do Postgres.
    // Vale para `err` (padrão do pino/Fastify) e `error` (error-handler, shutdown).
    serializers: {
      err: serializeLogError,
      error: serializeLogError,
      // O formato padrão do Fastify grava o endereço cru, com a consulta.
      req: (request: Pick<FastifyRequest, 'method' | 'url' | 'ip'>) => ({ method: request.method, url: maskLogUrl(request.url), remoteAddress: request.ip }),
    },
    base: {
      service: env.SERVICE_NAME,
      env: env.NODE_ENV,
    },
    // SEG-13: campo sensível e texto em qualquer profundidade; `err`/`error` seguem para o serializador.
    formatters: {
      log: (entry) => maskStructured(entry, maskSensitiveText) as Record<string, unknown>,
    },
    redact: {
      paths: redactPaths,
      censor: '[redacted]',
    },
    hooks: {
      // Recorded, not discarded — just not as a server error.
      logMethod(args, method, level) {
        if (level >= 50 && args.some(isClientDisconnect)) {
          return this.debug(...(args as Parameters<typeof this.debug>));
        }
        return method.apply(this, withMaskedText(withSafeErrorMessage(args)) as typeof args);
      },
    },
  };
}

export function createChildLogger(logger: FastifyBaseLogger, bindings: Record<string, string>): FastifyBaseLogger {
  return logger.child(bindings);
}

export function logStartup(logger: FastifyBaseLogger, env: Pick<AppEnv, 'NODE_ENV' | 'PORT' | 'SERVICE_NAME' | 'SERVICE_VERSION' | 'BUILD_SHA'>): void {
  logger.info({
    event: 'app_startup',
    service: env.SERVICE_NAME,
    version: env.SERVICE_VERSION,
    build: env.BUILD_SHA,
    environment: env.NODE_ENV,
    port: env.PORT,
  });
}

/** Sem o proxy configurado, todos os clientes dividem o endereço dele (limite de uso, trilha e teste grátis). Só avisa: o servidor sobe. */
export function warnMissingTrustProxy(logger: Pick<FastifyBaseLogger, 'warn'>, env: Pick<AppEnv, 'NODE_ENV' | 'TRUST_PROXY_HOPS' | 'TRUST_PROXY_ADDRESSES'>): void {
  if (env.NODE_ENV !== 'production' || (env.TRUST_PROXY_HOPS > 0 && env.TRUST_PROXY_ADDRESSES.length > 0)) return;
  logger.warn({ event: 'trust_proxy_missing' }, 'Defina TRUST_PROXY_HOPS=1 e TRUST_PROXY_ADDRESSES com os endereços do proxy; veja docs/security/waf.md');
}

export function logShutdown(logger: FastifyBaseLogger, signal: string): void {
  logger.info({ event: 'app_shutdown', signal });
}

export function logShutdownError(logger: FastifyBaseLogger, error: unknown): void {
  logger.error({ event: 'app_shutdown_error', error });
}

/**
 * F0-G2 item 3: o motivo de um unhandledRejection vai em `err`, que passa pelo serializador
 * único (sem consulta, parâmetros nem detail do Postgres). Motivo que não é Error (texto,
 * objeto, número, null) é serializado pelo mesmo filtro.
 */
export function logUnhandledRejection(logger: Pick<FastifyBaseLogger, 'error'>, reason: unknown): void {
  logger.error({ event: 'unhandled_rejection', err: reason });
}
