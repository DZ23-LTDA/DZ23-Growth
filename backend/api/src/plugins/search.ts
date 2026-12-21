import { successResponse } from '../core/responses.js';
import { PostgresSearchRepository } from '../search/search.repository.js';
import { SearchService, failClosedSearchAccess } from '../search/search.service.js';
import { parseSearchTypes } from '../search/search-text.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SearchBlindCountsPort, SearchRepository } from '../search/search.repository.js';
import type { SearchAccessPort } from '../search/search.service.js';

export type SearchPluginDependencies = {
  /** Serviço pronto (testes). Sem ele, monta com o repositório e a porta abaixo. */
  service?: SearchService;
  repository?: SearchRepository;
  /**
   * Acesso efetivo do usuário. Sem porta, `failClosedSearchAccess`: a rota responde 200 com
   * `results: []` para todos (falha fechada) até a C3 passar
   * `requestScopedSearchAccess(accessService)` aqui.
   */
  access?: SearchAccessPort;
  /**
   * FIX-O15A (R4-M-01): contagens cegas ativas da empresa. Ausente = Postgres (`PostgresSearchRepository.companyBlindCounts`);
   * `null` = sem porta (quem não aprova inventário não recebe saldo de produto: falha fechada).
   */
  blindCounts?: SearchBlindCountsPort | null;
};

/**
 * F1-G1: `GET /api/search?q=&types=`. Junção: `app.ts` chama `registerSearchRoutes(app, { access })`
 * depois do plugin de banco e da política de rotas.
 *
 * Barreiras, nesta ordem: sessão (401) → empresa da sessão (`?companyId` diferente dela: 403) →
 * RBAC `workspace:data:read` (403) → termo e tipos (400) → acesso fino por registro no serviço.
 */
export async function registerSearchRoutes(app: FastifyInstance, dependencies: SearchPluginDependencies = {}): Promise<void> {
  const postgres = dependencies.repository ? null : new PostgresSearchRepository(app.database);
  const service = dependencies.service ?? new SearchService({
    repository: dependencies.repository ?? postgres!,
    access: dependencies.access ?? failClosedSearchAccess,
    // FIX-O15A (R4-M-01): contagens cegas ativas da empresa (padrão: o repositório do Postgres). Repositório de fora sem a
    // porta, ou `null` explícito: sem porta (falha fechada).
    blindCounts: dependencies.blindCounts !== undefined ? dependencies.blindCounts : postgres,
  });

  app.get('/api/search', {
    schema: {
      tags: ['workspace'],
      summary: 'Busca registros da empresa (até 5 por tipo), só os que o usuário pode ver',
      description: 'Query: q (termo) e types (opcional). Cada item de results traz type, id, title, subtitle e href. FIX-O15A (R4-M-01, '
        + 'contagem cega): para quem não é dono nem tem inventory.approve, o produto em contagem cega ativa (aberta, contando ou em revisão) '
        + 'em qualquer depósito da empresa sai sem o saldo (subtitle só com o SKU, sem "Saldo N") e com blindCount: true; serviço e produto '
        + 'fora da contagem não mudam e não trazem o campo. Sem a porta das contagens, ninguém sem a aprovação recebe saldo (falha fechada).',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => handleSearch(request, service));
}

export class SearchCompanyMismatchError extends Error {
  readonly statusCode = 403;
  readonly code = 'SEARCH_COMPANY_NOT_IN_SESSION';

  constructor() {
    super('A busca vale só para a empresa aberta. Troque de empresa e busque de novo.');
    this.name = 'SearchCompanyMismatchError';
  }
}

async function handleSearch(request: FastifyRequest, service: SearchService) {
  const actor = requireAuthentication(request);
  const query = (typeof request.query === 'object' && request.query !== null ? request.query : {}) as Record<string, unknown>;
  // A busca vale só na empresa da sessão (a mesma do acesso efetivo). Outra empresa: troque a
  // sessão (POST /api/auth/session/company); aqui é 403, nunca uma busca com o acesso errado.
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  const requestedCompanyId = typeof query.companyId === 'string' ? query.companyId.trim() : '';
  if (requestedCompanyId !== '' && requestedCompanyId !== scope.companyId) throw new SearchCompanyMismatchError();
  requirePermission(request, 'workspace:data:read', { tenantId: scope.tenantId, companyId: scope.companyId, scope: 'company' });

  const types = parseSearchTypes(query.types);
  const response = await service.search({
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    actorId: actor.id,
    query: query.q,
    types,
    businessUnitIds: request.authContext?.businessUnitIds ?? [],
    request,
  });
  return successResponse(response, request.id);
}
