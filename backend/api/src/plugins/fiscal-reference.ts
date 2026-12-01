import { successResponse } from '../core/responses.js';
import {
  FiscalReferenceRateLimiter,
  FiscalReferenceService,
  PostgresFiscalReferenceRepository,
  rateLimitedFiscalReferenceError,
  sessionWithoutTenantError,
} from '../fiscal-reference/index.js';
import { requireAuthentication } from '../security/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalReferenceRepository } from '../fiscal-reference/index.js';

export type FiscalReferencePluginDependencies = {
  /** Serviço pronto (testes). Sem ele, monta com o repositório abaixo. */
  service?: FiscalReferenceService;
  /** Sem repositório: Postgres (`app.database`), lendo como dz23_app no escopo do inquilino. */
  repository?: FiscalReferenceRepository;
  rateLimiter?: FiscalReferenceRateLimiter;
  now?: () => Date;
};

/**
 * F2-A5: consulta das tabelas fiscais de referência (dado público, sem empresa).
 *   GET /api/lookups/fiscal-codes?type=ncm&q=arroz   → até 20 { code, description }
 *   GET /api/lookups/fiscal-codes/:type/:code        → { code, description, valid } ou 404
 *
 * Barreiras, nesta ordem: sessão (401) → limite de 30/min por usuário, somando as duas rotas (429)
 * → tipo, termo e código (400) → leitura no escopo do inquilino da sessão. Inventário de acesso:
 * `member` (fragmento f2-tabelas-fiscais). Junção: `app.ts` chama `registerFiscalReferenceRoutes(app)`.
 */
export async function registerFiscalReferenceRoutes(app: FastifyInstance, dependencies: FiscalReferencePluginDependencies = {}): Promise<void> {
  const service = dependencies.service ?? new FiscalReferenceService({
    repository: dependencies.repository ?? new PostgresFiscalReferenceRepository(app.database),
    ...(dependencies.now ? { now: dependencies.now } : {}),
  });
  const rateLimiter = dependencies.rateLimiter ?? new FiscalReferenceRateLimiter();

  const authorize = (request: FastifyRequest) => {
    const actor = requireAuthentication(request);
    // A leitura acontece no escopo do inquilino da sessão (RLS da tabela); sessão sem inquilino não lê.
    if (!actor.tenantId) throw sessionWithoutTenantError();
    if (!rateLimiter.consume(actor.id)) throw rateLimitedFiscalReferenceError(rateLimiter.retryAfterSeconds(actor.id));
    return { tenantId: actor.tenantId };
  };

  app.get('/api/lookups/fiscal-codes', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Busca código fiscal (NCM, CEST, NBS ou cClassTrib) por código ou descrição',
      description: 'Erros { code, message }: 400 tipo/termo inválido, 401 sem sessão, 429 mais de 30 consultas por minuto (Retry-After). Query: type (ncm | cest | nbs | cclasstrib) e q (2 a 80 caracteres: prefixo do código, com ou sem máscara, ou palavras da descrição, sem acento). Até 20 resultados { code, description }.',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const scope = authorize(request);
    const query = (typeof request.query === 'object' && request.query !== null ? request.query : {}) as Record<string, unknown>;
    return successResponse(await service.search(scope, { type: query.type, q: query.q }), request.id);
  });

  app.get('/api/lookups/fiscal-codes/:type/:code', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Consulta um código fiscal exato e diz se vale hoje',
      description: 'type: ncm | cest | nbs | cclasstrib; code com ou sem a máscara oficial. 400 FISCAL_CODE_INVALID (formato), 401 sem sessão, 404 FISCAL_CODE_NOT_FOUND (fora da tabela), 429 limite por minuto.',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'code'],
        properties: { type: { type: 'string' }, code: { type: 'string' } },
      },
    },
  }, async (request) => {
    const scope = authorize(request);
    const params = request.params as { type: string; code: string };
    return successResponse(await service.lookup(scope, { type: params.type, code: params.code }), request.id);
  });
}
