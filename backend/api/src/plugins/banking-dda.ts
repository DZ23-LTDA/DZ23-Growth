import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { createDdaPartnerResolver, DDA_STATUSES, DdaError, DdaService, ddaPgErrorOf, postgresDdaBackend } from '../banking/dda/index.js';
import { successResponse } from '../core/responses.js';
import { integrationPaymentConnections, NO_PAYMENT_CONNECTIONS } from '../payments/payment-connections.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DdaBackend, DdaContext, DdaErrorCode, DdaPartnerResolver } from '../banking/dda/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { PaymentConnections } from '../payments/payment-connections.js';
import type { PartnerEnv } from '../payments/partner/index.js';

/**
 * F3-D6: DDA — boletos emitidos contra a empresa viram contas a pagar sugeridas.
 *
 *   GET  /api/finance/dda                ?status&page&pageSize                                  payment_batches: ver
 *   POST /api/finance/dda/sync           {}  (busca no parceiro; também roda na rotina dda-sync, 7h)   criar
 *   POST /api/finance/dda/:id/launch     { categoryId, costCenterId?, partyId?, competenceDate?, description? }   criar
 *   POST /api/finance/dda/:id/link       { installmentId }                                      criar
 *   POST /api/finance/dda/:id/ignore     { reason }                                             criar
 *
 * Ordem (padrão de rota F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil
 * `payment_batches.<ação>` (403 ACCESS_*) — no `preValidation`, antes de ler o corpo — → zod (400) → serviço
 * numa transação `withTenantScope` → trilha `payment.dda.*` na mesma transação. Escopo de centro de custo e
 * conta do perfil no serviço (falha fechado). Sem parceiro: 503 PAYMENT_PARTNER_NOT_CONFIGURED "Pronto,
 * aguardando credencial".
 *
 * Junção: `app.ts` chama `registerBankingDdaRoutes(app, bankingDda)` depois do controle de acesso, da trilha
 * e das conexões de integração.
 */
export type BankingDdaPluginDependencies = {
  /** Serviço pronto (teste). Sem ele, monta com `backend` + `partner`. */
  service?: DdaService<unknown>;
  /** Padrão: Postgres (`app.database`). Teste: `inMemoryDdaBackend` sobre o razão em memória dos títulos. */
  backend?: DdaBackend<unknown>;
  /** Parceiro do DDA. Padrão: PAYMENT_BATCH_PROVIDER + conexão `parceiro_asaas` da empresa. */
  partner?: DdaPartnerResolver;
  connections?: PaymentConnections;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FinanceScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: z.string().max(100) }).strict();
const launchBody = z.object({
  categoryId: UUID, costCenterId: UUID.optional(), partyId: UUID.optional(), competenceDate: DATE.optional(), description: z.string().trim().min(1).max(250).optional(),
}).strict();
const linkBody = z.object({ installmentId: UUID }).strict();
const ignoreBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const emptyBody = z.object({}).strict().optional();
const listQuery = z.object({
  status: z.enum(DDA_STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
}).strict();

/* ------------------------------------------------------------------------------------------------
 * OpenAPI (só documentação; quem valida é o zod, depois do acesso)
 * ---------------------------------------------------------------------------------------------- */

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: {
        type: 'object', required: ['code', 'message'], additionalProperties: true,
        properties: { code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } },
      },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}

const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido (campo fora do formato ou desconhecido)');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'FINANCE_SCOPE_DENIED'],
  'O perfil não permite a ação, ou o centro de custo/conta está fora do escopo do perfil');
const E404 = errorEnvelope(404, ['DDA_BOLETO_NOT_FOUND', 'FINANCE_INSTALLMENT_NOT_FOUND'], 'Boleto ou parcela inexistente, de outra empresa ou fora do escopo do perfil');
const E409 = errorEnvelope(409, ['DDA_ALREADY_DECIDED', 'DDA_INSTALLMENT_NOT_LINKABLE', 'DDA_INSTALLMENT_ALREADY_LINKED', 'DDA_CONFLICT'], 'Situação do boleto ou da parcela não permite');
const E422 = errorEnvelope(422, ['DDA_INPUT_INVALID', 'DDA_LINHA_INVALIDA', 'DDA_BENEFICIARY_DOCUMENT_INVALID', 'DDA_PARTY_NOT_FOUND', 'DDA_SUPPLIER_MISMATCH',
  'DDA_LINK_AMOUNT_MISMATCH', 'DDA_LINK_SUPPLIER_MISMATCH', 'FINANCE_INPUT_INVALID', 'IDEMPOTENCY_KEY_REUSED'], 'Regra do DDA (linha inválida, valor ou fornecedor diferente)');
const E503 = errorEnvelope(503, ['PAYMENT_PARTNER_NOT_CONFIGURED', 'PAYMENT_PROVIDER_UNAVAILABLE', 'AUDIT_WRITE_FAILED'],
  'Pronto, aguardando credencial; o parceiro não respondeu; ou a trilha não gravou (nada gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID do boleto do DDA' } } } as const;
const write = { 200: ok('{ boleto, replayed }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };

const schemas = {
  list: { tags, security, summary: 'Boletos do DDA (emitidos contra a empresa), com sugestão de vínculo',
    description: 'Filtros: status (novo|lancado|vinculado|ignorado|pago), page, pageSize (1–200). Cada boleto traz canLaunch, warning (linha inválida, valor diferente) e, nos novos, '
      + 'suggestion (título a pagar aberto do mesmo CNPJ e valor, vencimento ±5 dias). Exige payment_batches: ver. Sem parceiro: 503 "Pronto, aguardando credencial".',
    querystring: { type: 'object', properties: { status: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } },
    response: { 200: ok('{ items, total, page, pageSize, partial }'), 400: E400, 401: E401, 403: E403, 503: E503 } },
  sync: { tags, security, summary: 'Busca no parceiro os boletos do DDA e guarda os novos (não duplica)',
    description: 'Janela: últimos 35 dias. Também marca como pago o boleto cuja parcela ligada foi paga. Exige payment_batches: criar. Sem parceiro: 503.',
    response: { 200: ok('{ fetched, created, existing, skipped, paid }'), 401: E401, 403: E403, 503: E503 } },
  launch: { tags, security, params, summary: 'Lança o boleto como conta a pagar (origem dda) e acha/cria o fornecedor pelo documento',
    description: 'Corpo { categoryId (despesa), costCenterId?, partyId?, competenceDate? (padrão: vencimento), description? }. Uma parcela com o vencimento e o valor do boleto, '
      + 'forma boleto, linha digitável nas observações. Linha inválida → 422. Repetir com o mesmo corpo devolve o mesmo título (200). Exige payment_batches: criar.',
    response: { ...write, 201: ok('{ boleto, documentId, installmentId, replayed }') } },
  link: { tags, security, params, summary: 'Vincula o boleto a um título a pagar já lançado (mesmo fornecedor e valor)',
    description: 'Corpo { installmentId }. Parcela a pagar em aberto, do fornecedor com o documento do beneficiário e com o valor aberto igual ao do boleto. Não cria título. '
      + 'Exige payment_batches: criar.', response: write },
  ignore: { tags, security, params, summary: 'Ignora o boleto (com motivo)', description: 'Corpo { reason }. Exige payment_batches: criar.', response: write },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso
 * ---------------------------------------------------------------------------------------------- */

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

/** Sessão, empresa, RBAC e `payment_batches.<ação>` antes de qualquer leitura do corpo. */
function accessFirst(action: AccessAction, permission: Permission) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    await requireAccess(request, { resource: 'payment_batches', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Recusa da guarda do banco (gatilho da 001500) vira o mesmo erro do serviço, nunca 500. */
const DB_HINTS: Partial<Record<string, DdaErrorCode>> = {
  DZ23_DDA_LINHA_INVALIDA: 'DDA_LINHA_INVALIDA',
  DZ23_DDA_INSTALLMENT_MISMATCH: 'DDA_LINK_AMOUNT_MISMATCH',
  DZ23_DDA_TRANSITION: 'DDA_ALREADY_DECIDED',
  DZ23_DDA_IMMUTABLE: 'DDA_ALREADY_DECIDED',
};

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const hint = ddaPgErrorOf(error)?.hint;
    if (hint && hint.startsWith('DZ23_DDA_')) throw new DdaError(DB_HINTS[hint] ?? 'DDA_CONFLICT');
    throw error;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (compartilhado com a rotina dda-sync)
 * ---------------------------------------------------------------------------------------------- */

function partnerEnv(app: FastifyInstance): PartnerEnv {
  const config = app.config;
  const secret = config.get('PARTNER_WEBHOOK_SECRET');
  return {
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(secret ? { PARTNER_WEBHOOK_SECRET: secret } : {}),
  };
}

function buildService(app: FastifyInstance, dependencies: BankingDdaPluginDependencies): DdaService<unknown> {
  if (dependencies.service) return dependencies.service;
  const backend = dependencies.backend ?? (postgresDdaBackend(app.database) as DdaBackend<unknown>);
  const connections = dependencies.connections
    ?? (app.hasDecorator('integrationConnections') ? integrationPaymentConnections(app.integrationConnections) : NO_PAYMENT_CONNECTIONS);
  const partner = dependencies.partner ?? createDdaPartnerResolver({ env: partnerEnv(app), connections });
  return new DdaService<unknown>({ backend, partner, ...(dependencies.now ? { now: dependencies.now } : {}) });
}

export async function registerBankingDdaRoutes(app: FastifyInstance, dependencies: BankingDdaPluginDependencies = {}): Promise<void> {
  const service = buildService(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<DdaContext> => {
    const hook = auditHook(request, sink);
    return {
      scope: session.scope,
      actorId: session.actorId,
      access: await effectiveAccess(request),
      audit: async (event, transaction: DatabaseTransaction | undefined) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        // exactOptionalPropertyTypes: `scope` só vai quando o serviço o define (sem ele, vale o da requisição).
        const { scope, ...rest } = event;
        await hook([scope ? { ...rest, scope } : rest], transaction);
      },
    };
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;
  const config = { rateLimit: { max: 60, timeWindow: '1 minute' } };
  const view = accessFirst('view', 'workspace:data:read');
  const create = accessFirst('create', 'workspace:data:write');

  app.get('/api/finance/dda', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: view }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const result = await service.list(await contextOf(request, session), { page: query.page, pageSize: query.pageSize, ...(query.status ? { status: query.status } : {}) });
    return successResponse(result, request.id);
  });

  app.post('/api/finance/dda/sync', { schema: schemas.sync, config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, preValidation: create }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    emptyBody.parse(request.body ?? undefined);
    return successResponse(await guarded(async () => service.sync(await contextOf(request, session))), request.id);
  });

  app.post('/api/finance/dda/:id/launch', { schema: schemas.launch, config, preValidation: create }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = launchBody.parse(request.body);
    const result = await guarded(async () => service.launch(await contextOf(request, session), id, {
      categoryId: body.categoryId,
      ...(body.costCenterId !== undefined ? { costCenterId: body.costCenterId } : {}),
      ...(body.partyId !== undefined ? { partyId: body.partyId } : {}),
      ...(body.competenceDate !== undefined ? { competenceDate: body.competenceDate } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
    }));
    return reply.status(result.replayed ? 200 : 201).send(successResponse(result, request.id));
  });

  app.post('/api/finance/dda/:id/link', { schema: schemas.link, config, preValidation: create }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = linkBody.parse(request.body);
    return successResponse(await guarded(async () => service.link(await contextOf(request, session), id, { installmentId: body.installmentId })), request.id);
  });

  app.post('/api/finance/dda/:id/ignore', { schema: schemas.ignore, config, preValidation: create }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = ignoreBody.parse(request.body);
    return successResponse(await guarded(async () => service.ignore(await contextOf(request, session), id, { reason: body.reason })), request.id);
  });
}
