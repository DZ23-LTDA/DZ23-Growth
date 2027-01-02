import { hiddenRecordReason, recordHiddenRecordReason } from '../access-control/record-access.js';
import { auditSinkOf } from '../audit-trail/audit-writer.js';
import { errorResponse } from '../core/responses.js';
import { normalizeError } from '../core/errors.js';

import type { FastifyBaseLogger, FastifyInstance, HTTPMethods } from 'fastify';

function routeKey(url: string): string {
  return url.split('?')[0] ?? url;
}

/** Códigos do PostgreSQL (SQLSTATE), da rede, do Node, do Fastify e das bibliotecas: servem ao log, não a quem usa o sistema. Os do produto têm outro formato. */
const INTERNAL_CODE = new RegExp(`^(?:${[
  '(?=[A-Z]*\\d)[0-9A-Z]{5}', 'E[A-Z]+', '(?:EAI|CERT|(?:UND_)?ERR|FST|HPE|NR|AVV|DEP)_[A-Z0-9_]+', '[A-Z]+_ERR',
  // Certificado que a conexão segura não aceitou (nomes do OpenSSL).
  'UNABLE_TO_[A-Z_]+', '(?:DEPTH_ZERO_)?SELF_SIGNED_CERT[A-Z_]*', '(?:CRL|INVALID|PATH_LENGTH|HOSTNAME)_[A-Z_]*(?:CRL|CA|PURPOSE|EXCEEDED|MISMATCH|EXPIRED|YET_VALID)', 'OUT_OF_MEM',
].join('|')})$`, 'u');

export async function registerErrorHandlerPlugin(app: FastifyInstance): Promise<void> {
  // Per app instance, not per module. As module state this map accumulated the
  // routes of every app built in the same process, so a test that constructs a
  // second instance answered 405 based on routes belonging to the first — and
  // could pass for that reason alone.
  const routeMethods = new Map<string, Set<string>>();

  const registerRouteMethod = (url: string, method: HTTPMethods | HTTPMethods[]): void => {
    const methods = Array.isArray(method) ? method : [method];
    const key = routeKey(url);
    const current = routeMethods.get(key) ?? new Set<string>();

    for (const item of methods) {
      current.add(item);
    }

    routeMethods.set(key, current);
  };

  app.addHook('onRoute', (route) => {
    registerRouteMethod(route.url, route.method);
  });

  app.setNotFoundHandler(async (request, reply) => {
    const allowedMethods = routeMethods.get(routeKey(request.url));

    if (allowedMethods && !allowedMethods.has(request.method as HTTPMethods)) {
      reply.header('Allow', Array.from(allowedMethods).join(', '));
      return reply.status(405).send(errorResponse({
        code: 'METHOD_NOT_ALLOWED',
        message: 'Method not allowed.',
        requestId: request.id,
      }));
    }

    return reply.status(404).send(errorResponse({
      code: 'ROUTE_NOT_FOUND',
      message: 'Route not found.',
      requestId: request.id,
    }));
  });

  app.setErrorHandler(async (error, request, reply) => {
    const normalized = normalizeError(error);

    logHandledRequestError(request.log, normalized, error);
    // Sem esperar: a demora da resposta é a mesma de um registro inexistente.
    const hiddenReason = hiddenRecordReason(error);
    if (hiddenReason) void recordHiddenRecordReason(request, auditSinkOf(app), hiddenReason);

    for (const [name, value] of Object.entries(normalized.headers ?? {})) {
      reply.header(name, value);
    }

    // Em produção, falha interna não conta de que peça veio; o log acima guarda o código original.
    const hidden = normalized.statusCode >= 500 && INTERNAL_CODE.test(normalized.code) && app.config.get('NODE_ENV') === 'production';

    return reply.status(normalized.statusCode).send(errorResponse({
      code: hidden ? 'INTERNAL_SERVER_ERROR' : normalized.code,
      message: normalized.message,
      requestId: request.id,
      details: normalized.details,
    }));
  });
}

export function logHandledRequestError(
  logger: Pick<FastifyBaseLogger, 'warn' | 'error'>,
  normalized: ReturnType<typeof normalizeError>,
  error: unknown,
): void {
  const context = {
    event: 'request_failed',
    code: normalized.code,
    statusCode: normalized.statusCode,
  };

  if (normalized.statusCode >= 500) {
    logger.error({ ...context, error });
    return;
  }

  logger.warn(context);
}
