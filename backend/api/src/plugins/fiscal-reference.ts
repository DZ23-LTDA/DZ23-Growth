import { businessToday, DEFAULT_BUSINESS_TIME_ZONE } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { successResponse } from '../core/responses.js';
import {
  FiscalReferenceRateLimiter,
  FiscalReferenceService,
  PostgresFiscalReferenceRepository,
  dateRequiredError,
  rateLimitedFiscalReferenceError,
  sessionWithoutTenantError,
} from '../fiscal-reference/index.js';
import { requireAuthentication } from '../security/index.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FiscalReferenceRepository } from '../fiscal-reference/index.js';

export type FiscalReferenceCompanyScope = { tenantId: string; companyId: string };

export type FiscalReferencePluginDependencies = {
  /** Serviço pronto (testes). Sem ele, monta com o repositório abaixo. */
  service?: FiscalReferenceService;
  /** Sem repositório: Postgres (`app.database`), lendo como dz23_app no escopo do inquilino. */
  repository?: FiscalReferenceRepository;
  rateLimiter?: FiscalReferenceRateLimiter;
  /** Relógio: só decide o "hoje" da empresa quando a consulta não traz `on`. */
  now?: () => Date;
  /**
   * Fuso da empresa da sessão (nome IANA). Sem ele: Postgres (`companies.timezone`, dentro do escopo da empresa) e,
   * em app sem banco (teste e desenvolvimento), `America/Sao_Paulo`.
   */
  timeZoneOf?: (scope: FiscalReferenceCompanyScope) => Promise<string>;
};

/**
 * F2-A5 / F4-B6: consulta das tabelas fiscais de referência (dado público, sem empresa), pela data do fato.
 *   GET /api/lookups/fiscal-codes?type=ncm&q=arroz&on=2026-12-31
 *       → { validOn, items: [{ code, description, validFrom, validTo, sourceVersion }] } (até 20, só os que valem em `on`)
 *   GET /api/lookups/fiscal-codes/:type/:code?on=2026-12-31
 *       → { code, description, valid, validOn, validFrom, validTo, sourceVersion } ou 404
 * `type` aceita os 15 tipos da tabela (NCM, CEST, NBS, cClassTrib, CFOP, CSTs, CSOSN, IBGE, UF, LC 116, TIPI, indOp).
 * `on` (AAAA-MM-DD) é a data do fato gerador. Sem `on`, vale HOJE NO FUSO DA EMPRESA da sessão (nunca o dia do
 * servidor); sessão sem empresa e sem `on` recebe 400 FISCAL_CODE_DATE_REQUIRED.
 *
 * Barreiras, nesta ordem: sessão (401) → limite de 30/min por usuário, somando as duas rotas (429)
 * → tipo, termo, código e data (400) → leitura no escopo do inquilino da sessão. Inventário de acesso:
 * `member` (fragmento f2-tabelas-fiscais). Junção: `app.ts` chama `registerFiscalReferenceRoutes(app)`.
 */
export async function registerFiscalReferenceRoutes(app: FastifyInstance, dependencies: FiscalReferencePluginDependencies = {}): Promise<void> {
  const service = dependencies.service ?? new FiscalReferenceService({
    repository: dependencies.repository ?? new PostgresFiscalReferenceRepository(app.database),
  });
  const rateLimiter = dependencies.rateLimiter ?? new FiscalReferenceRateLimiter();
  const now = dependencies.now ?? (() => new Date());
  const timeZoneOf = dependencies.timeZoneOf ?? (app.hasDecorator('database')
    ? (scope: FiscalReferenceCompanyScope) => app.database.withTenantScope(scope, (transaction) => readCompanyTimeZone(transaction, scope))
    : async () => DEFAULT_BUSINESS_TIME_ZONE);

  const authorize = (request: FastifyRequest) => {
    const actor = requireAuthentication(request);
    // A leitura acontece no escopo do inquilino da sessão (RLS da tabela); sessão sem inquilino não lê.
    if (!actor.tenantId) throw sessionWithoutTenantError();
    if (!rateLimiter.consume(actor.id)) throw rateLimitedFiscalReferenceError(rateLimiter.retryAfterSeconds(actor.id));
    return { tenantId: actor.tenantId, companyId: actor.companyId };
  };

  /** `on` da consulta: o informado (o serviço confere) ou o dia da empresa da sessão. */
  const factDate = async (session: { tenantId: string; companyId: string | undefined }, requested: unknown): Promise<unknown> => {
    if (requested !== undefined) return requested;
    if (!session.companyId) throw dateRequiredError();
    return businessToday(now(), await timeZoneOf({ tenantId: session.tenantId, companyId: session.companyId }));
  };

  app.get('/api/lookups/fiscal-codes', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Busca código fiscal (NCM, CEST, NBS, cClassTrib, CFOP, CST, IBGE...) por código ou descrição, na data do fato',
      description: 'Erros { code, message }: 400 tipo/termo/data inválidos (FISCAL_CODE_DATE_INVALID; FISCAL_CODE_DATE_REQUIRED se a sessão não tem empresa e não há on), 401 sem sessão, 429 mais de 30 consultas por minuto (Retry-After). Query: type (ncm | cest | nbs | cclasstrib | cfop | cst_icms | csosn | cst_ipi | cst_pis_cofins | cst_ibscbs | ibge_municipio | uf | lc116 | tipi | ind_op | ctribnac), q (2 a 80 caracteres: prefixo do código, com ou sem máscara, ou palavras da descrição, sem acento; 1 dígito basta nos tipos novos) e on (AAAA-MM-DD, data do fato gerador; sem ela, hoje no fuso da empresa da sessão). Resposta { validOn, items }: até 20 { code, description, validFrom, validTo, sourceVersion } que valem em `on`.',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const session = authorize(request);
    const query = (typeof request.query === 'object' && request.query !== null ? request.query : {}) as Record<string, unknown>;
    const on = await factDate(session, query.on);
    return successResponse(await service.search({ tenantId: session.tenantId }, { type: query.type, q: query.q, on }), request.id);
  });

  app.get('/api/lookups/fiscal-codes/:type/:code', {
    schema: {
      tags: ['Public lookups'],
      summary: 'Consulta um código fiscal exato e diz se vale na data do fato',
      description: 'type: ncm | cest | nbs | cclasstrib | cfop | cst_icms | csosn | cst_ipi | cst_pis_cofins | cst_ibscbs | ibge_municipio | uf | lc116 | tipi | ind_op | ctribnac; code com ou sem a máscara oficial; query on (AAAA-MM-DD, data do fato gerador; sem ela, hoje no fuso da empresa da sessão). Resposta { code, description, valid, validOn, validFrom, validTo, sourceVersion }: `valid` diz se vale em `on`; as datas e a versão são da vigência que representa o código. 400 FISCAL_CODE_INVALID (formato) ou FISCAL_CODE_DATE_INVALID/FISCAL_CODE_DATE_REQUIRED, 401 sem sessão, 404 FISCAL_CODE_NOT_FOUND (fora da tabela), 429 limite por minuto.',
      security: [{ bearerAuth: [] }],
      params: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'code'],
        properties: { type: { type: 'string' }, code: { type: 'string' } },
      },
    },
  }, async (request) => {
    const session = authorize(request);
    const params = request.params as { type: string; code: string };
    const query = (typeof request.query === 'object' && request.query !== null ? request.query : {}) as Record<string, unknown>;
    const on = await factDate(session, query.on);
    return successResponse(await service.lookup({ tenantId: session.tenantId }, { type: params.type, code: params.code, on }), request.id);
  });
}
