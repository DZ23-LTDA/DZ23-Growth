/**
 * F7-C2 (REQ-F7-030, 032, 033, 034, 035 e 038; ADR-0011 §3.10): a API REST v1, em `/api/v1/*`, com token de aplicativo ou chave de API.
 *
 * Ordem de cada chamada: credencial e limite (401, 403, 429) → escopo, perfil e módulos (403) → barreira da tela → outra empresa (404) →
 * consulta e corpo (400) → `Idempotency-Key` nas escritas (400, 409) → o manipulador da TELA → só os campos do contrato.
 *
 * Tudo aqui roda num contexto próprio do Fastify: o erro curto (`{ code, message, request_id }`) e os limites não vazam para as outras rotas.
 *
 * Junção: `app.ts` registra depois de TODOS os plugins de tela e do servidor OAuth; as rotas entram em `DELEGATED_ROUTES`.
 */
import { z } from 'zod';

import { runWithAuditOrigin } from '../audit-trail/audit-origin.js';
import { normalizeError } from '../core/errors.js';
import { rowsIn } from '../function-catalog/external-text-guard.js';
import { PublicApiAuthentication } from '../public-api/v1/auth.js';
import { PUBLIC_API_V1_SPECS, publicApiV1Routes } from '../public-api/v1/catalog.js';
import { databaseConnectionUsage, memoryConnectionUsage } from '../public-api/v1/connection-usage.js';
import { PublicApiError, toPublicError } from '../public-api/v1/errors.js';
import { InMemoryIdempotencyStore, PostgresIdempotencyStore, idempotencyIdentity, idempotencyKeyOf, runIdempotent } from '../public-api/v1/idempotency.js';
import { DEFAULT_PUBLIC_API_LIMITS, sharedRateLimiterOf } from '../public-api/v1/rate-limit.js';
import { callOf, logPublicApiCall } from '../public-api/v1/request-log.js';
import { screenHandlersOf } from '../public-api/v1/screen-handlers.js';
import { pageOf, publicView } from '../public-api/v1/serializers.js';
import { responseOf } from '../public-api/v1/spec.js';
import { logHandledRequestError } from './error-handler.js';
import { documentBody } from './openapi-request-body.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { V1ConnectionRef, V1ConnectionUsage } from '../public-api/v1/connection-usage.js';
import type { IdempotencyStore } from '../public-api/v1/idempotency.js';
import type { PublicApiLimits, SharedRateLimiter } from '../public-api/v1/rate-limit.js';
import type { V1Call, V1Route } from '../public-api/v1/routes/route.js';
import type { PublicApiRouteSpec } from '../public-api/v1/spec.js';

export interface PublicApiV1Dependencies {
  /** Padrão: 60 por chave, 300 por empresa e 20 escritas por chave, por minuto (R-F7-02). */
  limits?: Partial<PublicApiLimits>;
  /** Padrão: somado no Redis entre os processos, com reserva local menor. */
  limiter?: SharedRateLimiter;
  /** Padrão: Postgres; memória só no app de teste. */
  idempotency?: IdempotencyStore;
  now?: () => Date;
  /** Origem na trilha e teto de leituras do dia (F7-FIX-K4). Padrão: Postgres; neutro só no app de teste. */
  usage?: V1ConnectionUsage;
}

const PREFIX = '/api/v1';
/**
 * O limite da API é por credencial e por empresa. O limite geral do DZ23, por endereço, juntaria todos os clientes de um mesmo integrador;
 * aqui ele vira só uma trava contra enxurrada, sem os cabeçalhos dele.
 */
const FLOOD = {
  max: 3_000, timeWindow: '1 minute',
  addHeaders: { 'x-ratelimit-limit': false, 'x-ratelimit-remaining': false, 'x-ratelimit-reset': false, 'retry-after': true }, addHeadersOnExceeding: { 'x-ratelimit-limit': false, 'x-ratelimit-remaining': false, 'x-ratelimit-reset': false },
};
const noQuery = z.strictObject({});

export async function registerPublicApiV1(app: FastifyInstance, config: ConfigService, dependencies: PublicApiV1Dependencies = {}): Promise<void> {
  const now = dependencies.now ?? (() => new Date());
  const idempotency = dependencies.idempotency ?? (config.get('NODE_ENV') === 'test' ? new InMemoryIdempotencyStore() : new PostgresIdempotencyStore(app.database));
  const usage = dependencies.usage ?? (config.get('NODE_ENV') === 'test' ? memoryConnectionUsage : databaseConnectionUsage(app.database));
  const authentication = new PublicApiAuthentication({
    app, now, limiter: dependencies.limiter ?? sharedRateLimiterOf(app), limits: { ...DEFAULT_PUBLIC_API_LIMITS, ...dependencies.limits }, sandbox: () => app.companySandbox,
  });
  const routes = publicApiV1Routes(screenHandlersOf(app));
  const missing = PUBLIC_API_V1_SPECS.filter((spec) => !routes.some((route) => route.spec === spec));
  if (missing.length > 0 || routes.length !== PUBLIC_API_V1_SPECS.length) throw new Error(`PUBLIC_API_ROUTE_MISMATCH: ${missing.map(({ method, url }) => `${method} ${url}`).join(', ')}`);

  await app.register(async (api) => {
    const failed = async (error: unknown, request: FastifyRequest, reply: FastifyReply) => {
      let cause = error;
      const spec = specOf(request);
      let answer = toPublicError(error);
      // Endereço que não existe: a conferência geral de sessão recusa a chave antes, com o erro dela. Aqui a resposta é sempre a mesma.
      if (!spec && answer.statusCode < 429) answer = toPublicError(cause = new PublicApiError('PUBLIC_API_ROUTE_NOT_FOUND'));
      const blocked = await authentication.afterRefusal(request, reply, answer.statusCode, spec);
      if (blocked) answer = toPublicError(cause = blocked);
      logHandledRequestError(request.log, normalizeError(cause), cause);
      callOf(request).errorCode = answer.code;
      return reply.code(answer.statusCode).headers(answer.headers).send({ code: answer.code, message: answer.message, request_id: request.id });
    };
    api.setErrorHandler(failed);
    api.setNotFoundHandler((request, reply) => failed(new PublicApiError('PUBLIC_API_ROUTE_NOT_FOUND'), request, reply));
    api.addHook('onResponse', async (request, reply) => logPublicApiCall(request, reply));
    for (const route of routes) register(api, route);
  }, { prefix: PREFIX });

  const specs = new Map(routes.map(({ spec }) => [`${spec.method} ${spec.url}`, spec]));
  function specOf(request: FastifyRequest): PublicApiRouteSpec | undefined {
    return specs.get(`${request.method === 'HEAD' ? 'GET' : request.method} ${request.routeOptions.url}`);
  }

  function register(api: FastifyInstance, { spec, guard, read, write }: V1Route): void {
    const response = responseOf(spec);
    const answer = async (call: V1Call, next: (total: number) => string | null): Promise<unknown> => {
      const found = await read(call);
      if (spec.shape === 'pagina') {
        const { items, total } = found as { items: unknown[]; total: number };
        return publicView(response, { data: items, next_cursor: next(total) });
      }
      if (spec.shape === 'registro_paginado') {
        const { item, total } = found as { item: unknown; total: number };
        return publicView(response, { data: item, next_cursor: next(total) });
      }
      return publicView(response, { data: found });
    };
    api.route({
      method: spec.method,
      url: spec.url.slice(PREFIX.length),
      config: { authentication: 'custom', delegated: { resource: 'api', scope: spec.scope, action: spec.action, apiKey: true }, rateLimit: FLOOD },
      schema: {
        tags: [`API v1: ${spec.tag}`], summary: spec.summary, security: [{ bearerAuth: [] }],
        description: `${spec.description ? `${spec.description} ` : ''}Token de aplicativo ou chave de API com ${[spec.scope, ...(spec.readScope ? [spec.readScope] : [])].join(' e ')}.${write ? ' Idempotency-Key obrigatória.' : ''} Erro: { code, message, request_id }.`,
        ...(spec.body ? documentBody(spec.body) : {}),
      },
      onRequest: (request, reply) => authentication.authenticate(request, reply, spec),
      ...(guard ? { preValidation: guard } : {}),
      handler: async (request, reply) => {
        const parsed = (spec.query ?? noQuery).parse(request.query ?? {}) as Record<string, unknown>;
        const { cursor: _cursor, limit = 1, ...query } = parsed;
        const page = pageOf(spec.url, { ...parsed, limit: limit as number });
        const call: V1Call = { request, query, page, body: {}, serviceKey: '' };
        const { credentialRef, tenantId, companyId, usageKind = 'ia' } = callOf(request);
        const connection: V1ConnectionRef = { tenantId: tenantId!, companyId: companyId!, connectionId: request.delegated!.grantId, usageKind };
        if (!write || !spec.body) {
          const found = await answer(call, page.next);
          await usage.open(connection, request.actor!.id);
          // Conta antes de entregar: a resposta que passaria do teto não sai.
          if (!await usage.read(connection, rowsIn(found))) throw new PublicApiError('PUBLIC_API_DAILY_READS');
          return found;
        }

        const body = spec.body.parse(request.body) as Record<string, unknown>;
        const recordId = (request.params as { id?: string }).id;
        const { serviceKey, ...identity } = idempotencyIdentity({
          tenantId: tenantId!, companyId: companyId!, credentialRef: credentialRef!, actorId: request.actor!.id, key: idempotencyKeyOf(request), route: `${spec.method} ${spec.url}`, ...(recordId ? { recordId } : {}), body,
        });
        const clientName = await usage.open(connection, request.actor!.id);
        const origin = { connectionId: connection.connectionId, clientName: clientName.slice(0, 200), functionKey: `api-v1:${spec.method} ${spec.url}`, operationId: null };
        const status = spec.method === 'POST' ? 201 : 200;
        const done = await runIdempotent(idempotency, identity, status, now, async () => {
          // A resposta traz o registro gravado: sem direito a ler, a gravação nem começa. Só vale para gravação nova: repetir a que deu certo devolve o resultado.
          if (!await usage.read(connection, 1)) throw new PublicApiError('PUBLIC_API_DAILY_READS');
          return runWithAuditOrigin(async (mark) => { mark(origin); return write({ ...call, body, serviceKey }); });
        }, (error) => {
          request.log.error({ event: 'public_api_idempotency_pending', err: error }, 'a chave de idempotência ficou presa até vencer');
        });
        if (done.replayed) {
          callOf(request).replayed = true;
          reply.header('Idempotency-Replayed', 'true');
        }
        request.params = { id: done.id };
        reply.code(done.replayed ? done.responseStatus : status);
        const saved = await answer(call, page.next);
        // Já gravou: o resto das linhas conta até encher o teto, e a resposta sai de qualquer jeito.
        const more = rowsIn(saved) - (done.replayed ? 0 : 1);
        if (more > 0) await usage.read(connection, more, true);
        return saved;
      },
    });
  }
}
