import { createChildLogger } from '../core/logger.js';

import type { FastifyInstance } from 'fastify';
import type { FastifyRequest } from 'fastify';

const SAFE_OPERATION_ID = /^[A-Za-z0-9._:-]{1,160}$/u;

export function resolveLogRoute(request: Pick<FastifyRequest, 'url' | 'routeOptions'>): string {
  const routeTemplate = request.routeOptions.url;
  if (routeTemplate && routeTemplate !== '*') return routeTemplate;

  try {
    return new URL(request.url, 'http://dz23.invalid').pathname;
  } catch {
    return '[invalid-route]';
  }
}

function requestScope(request: FastifyRequest): Record<string, string> {
  // Nas rotas que aceitam credencial de terceiros (F7-C2), a chave é escolhida pelo cliente e pode trazer dado pessoal: fica fora do log.
  const operationHeader = request.routeOptions.config?.delegated ? undefined : request.headers['idempotency-key'];
  const operationId = typeof operationHeader === 'string' && SAFE_OPERATION_ID.test(operationHeader)
    ? operationHeader
    : undefined;
  const tenantId = request.authContext?.tenantId ?? request.actor?.tenantId;
  const companyId = request.actor?.companyId ?? request.membershipContext?.companyId;

  return {
    ...(tenantId ? { tenantId } : {}),
    ...(companyId ? { companyId } : {}),
    ...(operationId ? { operationId } : {}),
  };
}

export async function registerLoggerPlugin(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (request) => {
    request.log = createChildLogger(app.log, {
      requestId: request.id,
    });
    request.log.info({
      event: 'request_started',
      method: request.method,
      route: resolveLogRoute(request),
    });
  });

  app.addHook('onResponse', async (request, reply) => {
    const entry = {
      event: 'request_completed',
      method: request.method,
      route: resolveLogRoute(request),
      statusCode: reply.statusCode,
      durationMs: Math.round(reply.elapsedTime * 100) / 100,
      ...requestScope(request),
    };

    if (reply.statusCode >= 500) request.log.error(entry);
    else if (reply.statusCode >= 400) request.log.warn(entry);
    else request.log.info(entry);
  });

  app.addHook('onRequestAbort', async (request) => {
    request.log.debug({ event: 'request_aborted' }, 'Client aborted request');
  });

}
