import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf, recordAuditMaybeInForeignTransaction } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { DrizzlePixMandatesRepository, PixMandateError, PixMandatesService } from '../payments/mandates/index.js';
import { integrationPaymentConnections, NO_PAYMENT_CONNECTIONS } from '../payments/payment-connections.js';
import { createPaymentProviderRouter } from '../payments/payment-router.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { semFiltros, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { MandateAction, MandateContext, MandateEventsPort, PixMandatesBackend, SystemAudit } from '../payments/mandates/index.js';
import type { PaymentConnections } from '../payments/payment-connections.js';
import type { PaymentProviderRouter, PaymentRouterEnv } from '../payments/payment-router.js';

/**
 * F3-E6: Pix Automático do contrato recorrente.
 *
 *   POST /api/sales/contracts/:id/pix-mandate   { maxAmountCents?, idempotencyKey }   contratos: editar + cobranças: criar
 *   GET  /api/sales/contracts/:id/pix-mandate                                         contratos: ver + cobranças: ver
 *   POST /api/finance/pix-mandates/:id/cancel   { reason }                            contratos: editar + cobranças: excluir
 *
 * Ordem (padrão de rota F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil (os dois
 * recursos, 403 ACCESS_*) — no `preValidation`, antes de ler o corpo — → zod (400) → serviço. Depois, sobre
 * o CONTRATO: escopo de centro de custo e conta do perfil (fora → 404, como inexistente) e "só os seus"
 * pelo dono do contrato (403 ACCESS_OWN_ONLY). Sem PSP: 503 PAYMENT_PROVIDER_NOT_CONFIGURED "Pronto,
 * aguardando credencial" e nada gravado. Trilha `charge.mandate.*` na transação da mudança.
 *
 * Junção (`app.ts`), depois do controle de acesso, da trilha e das conexões de integração:
 *   await registerPaymentsMandatesRoutes(app);
 * e a porta de eventos de mandato da E5 (`mandateEvents`) recebe `pixMandateEventsFor(app)`.
 */
export type PaymentsMandatesPluginDependencies = {
  /** Repositório + resolução do dono + transação. Padrão: Postgres (`app.database`). Teste: `InMemoryPixMandatesRepository`. */
  backend?: PixMandatesBackend<unknown>;
  /** Roteador de provedores (só o atalho do Pix Automático é usado). Padrão: ambiente + conexões cifradas da empresa. */
  router?: Pick<PaymentProviderRouter, 'pixAutomatico'>;
  connections?: PaymentConnections;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** O provedor do Pix é o simulador. Padrão: PAYMENT_PIX_PROVIDER === 'simulador'. */
  simulated?: boolean;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FinanceScope; actorId: string };

const idempotencyKey = z.string().trim().min(8).max(200);
const idParams = z.object({ id: z.string().max(100) }).strict();
const requestBody = z.object({
  maxAmountCents: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  idempotencyKey,
}).strict();
const cancelBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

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
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não permite a ação, ou o contrato é de outro dono ("só os seus")');
const E404 = errorEnvelope(404, ['PIX_MANDATE_CONTRACT_NOT_FOUND', 'PIX_MANDATE_NOT_FOUND'], 'Contrato ou autorização inexistente, de outra empresa ou fora do escopo de centro de custo/conta do perfil');
const E409 = errorEnvelope(409, ['PIX_MANDATE_CONTRACT_NOT_ACTIVE', 'PIX_MANDATE_ALREADY_ACTIVE', 'PIX_MANDATE_IN_PROGRESS', 'PIX_MANDATE_NOT_CANCELLABLE'], 'Situação do contrato ou da autorização não permite');
const E422 = errorEnvelope(422, ['PIX_MANDATE_FREQUENCY_UNSUPPORTED', 'PIX_MANDATE_PAYER_DOCUMENT_REQUIRED', 'PIX_MANDATE_MAX_AMOUNT_INVALID', 'IDEMPOTENCY_KEY_REUSED', 'PIX_MANDATE_PROVIDER_ERROR'], 'Regra do Pix Automático');
const E503 = errorEnvelope(503, ['PAYMENT_PROVIDER_NOT_CONFIGURED', 'PIX_MANDATE_PROVIDER_ERROR', 'AUDIT_WRITE_FAILED'], 'Pronto, aguardando credencial; PSP sem resposta; ou a trilha não gravou (nada gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;

const schemas = {
  request: {
    tags, security, params,
    summary: 'Pede o Pix Automático do contrato (recorrência no PSP) e devolve o BR Code de autorização, idempotente',
    description: 'Corpo { maxAmountCents? (teto do DZ23: a rotina não agenda parcela acima dele e avisa; NÃO vai ao PSP), idempotencyKey }. Só contrato ativo, '
      + 'com CPF/CNPJ do cliente e periodicidade do Pix Automático; um vivo por contrato (409). Falha do PSP devolve a autorização com status falhou. Sem PSP: 503 '
      + 'PAYMENT_PROVIDER_NOT_CONFIGURED ("Pronto, aguardando credencial"). Exige contratos: editar e cobranças: criar.',
    response: { 200: ok('{ mandate } (repetição com a mesma chave)'), 201: ok('{ mandate }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
  get: {
    tags, security, params, summary: 'Pix Automático do contrato (o vivo, senão o mais recente; null sem nenhum), com os avisos da rotina',
    description: 'Exige contratos: ver e cobranças: ver.', response: { 200: ok('{ mandate | null }'), 400: E400, 401: E401, 403: E403, 404: E404 },
  },
  cancel: {
    tags, security, params, summary: 'Cancela o Pix Automático no PSP e no DZ23',
    description: 'Corpo { reason }. Só ativo ou aguardando autorização. Exige contratos: editar e cobranças: excluir.',
    response: { 200: ok('{ mandate }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 },
  },
} as const;

/* ------------------------------------------------------------------------------------------------
 * Acesso
 * ---------------------------------------------------------------------------------------------- */

const CHECKS: Record<MandateAction, ReadonlyArray<readonly [AccessResource, AccessAction]>> = {
  view: [['contracts', 'view'], ['charges', 'view']],
  create: [['contracts', 'edit'], ['charges', 'create']],
  delete: [['contracts', 'edit'], ['charges', 'delete']],
};
const PERMISSION: Record<MandateAction, Permission> = { view: 'workspace:data:read', create: 'workspace:data:write', delete: 'workspace:data:write' };

function sessionOf(request: FastifyRequest, permission: Permission): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope: { tenantId: scope.tenantId, companyId: scope.companyId }, actorId: actor.id };
}

/** Sessão, empresa, RBAC e os dois recursos antes de qualquer leitura do corpo. */
function accessFirst(action: MandateAction) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, PERMISSION[action]);
    for (const [resource, check] of CHECKS[action]) await requireAccess(request, { resource, action: check });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function scopeList(value: unknown): 'all' | string[] {
  if (value === 'all') return 'all';
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];
}

function authorizer(actorId: string, access: EffectiveAccess): MandateContext['authorize'] {
  return (contract, action) => {
    if (access.isOwner !== true) {
      const centers = scopeList(access.scopes?.costCenterIds);
      const accounts = scopeList(access.scopes?.bankAccountIds);
      const centersOk = centers === 'all' || (contract.costCenterId !== null && centers.includes(contract.costCenterId));
      const accountOk = accounts === 'all' || contract.bankAccountId === null || accounts.includes(contract.bankAccountId);
      if (!centersOk || !accountOk) throw new PixMandateError('PIX_MANDATE_CONTRACT_NOT_FOUND');
    }
    for (const [resource, check] of CHECKS[action]) {
      const decision = decideAccess(actorId, access, { resource, action: check, record: { ownerId: contract.ownerId } });
      if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource, action: check }));
    }
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (compartilhado com a porta de eventos da E5)
 * ---------------------------------------------------------------------------------------------- */

function routerEnv(app: FastifyInstance): PaymentRouterEnv {
  const config = app.config;
  return {
    NODE_ENV: config.get('NODE_ENV'),
    APP_PUBLIC_URL: config.get('APP_PUBLIC_URL'),
    PAYMENT_PIX_PROVIDER: config.get('PAYMENT_PIX_PROVIDER'),
    PIX_SIMULATOR_URL: config.get('PIX_SIMULATOR_URL'),
    PAYMENT_BOLETO_PROVIDER: 'none',
    PAYMENT_CARD_PROVIDER: 'none',
  };
}

const servicesByApp = new WeakMap<FastifyInstance, PixMandatesService<unknown>>();

/** O mesmo serviço para as rotas e para a porta de eventos da E5 (um por app). */
export function pixMandatesServiceFor(app: FastifyInstance, dependencies: PaymentsMandatesPluginDependencies = {}): PixMandatesService<unknown> {
  const cached = servicesByApp.get(app);
  if (cached) return cached;
  const backend = dependencies.backend ?? (() => {
    const repository = new DrizzlePixMandatesRepository(app.database);
    return { repository, owners: repository, transaction: (scope, work) => app.database.withTenantScope(scope, work) } as PixMandatesBackend<unknown>;
  })();
  const connections = dependencies.connections
    ?? (app.hasDecorator('integrationConnections') ? integrationPaymentConnections(app.integrationConnections) : NO_PAYMENT_CONNECTIONS);
  const router = dependencies.router ?? createPaymentProviderRouter({ env: routerEnv(app), connections });
  const simulated = dependencies.simulated ?? (app.hasDecorator('config') && app.config.get('PAYMENT_PIX_PROVIDER') === 'simulador');
  const sink = dependencies.audit ?? auditSinkOf(app);
  // Eventos do webhook (sem sessão): trilha do sistema na transação da E5, com a empresa do mandato.
  const systemRequest = { id: 'webhook:pix-automatico', ip: undefined, authenticated: false } as unknown as FastifyRequest;
  const systemAudit: SystemAudit = async (scope, event, transaction) => {
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(sink, systemRequest, { ...event, scope }, transaction as DatabaseTransaction | undefined);
  };
  const service = new PixMandatesService<unknown>({ backend, router, simulated, systemAudit, ...(dependencies.now ? { now: dependencies.now } : {}) });
  servicesByApp.set(app, service);
  return service;
}

/** A porta `MandateEventsPort` que a E5 chama para `mandate.*` (o coordenador liga em `app.ts`). */
export function pixMandateEventsFor(app: FastifyInstance, dependencies: PaymentsMandatesPluginDependencies = {}): MandateEventsPort<unknown> {
  return pixMandatesServiceFor(app, dependencies);
}

export async function registerPaymentsMandatesRoutes(app: FastifyInstance, dependencies: PaymentsMandatesPluginDependencies = {}): Promise<void> {
  const service = pixMandatesServiceFor(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<MandateContext> => {
    const hook = auditHook(request, sink);
    const access = await effectiveAccess(request);
    return {
      actorId: session.actorId,
      authorize: authorizer(session.actorId, access),
      audit: async (event, transaction) => {
        if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
        await hook([event], transaction as Parameters<typeof hook>[1]);
      },
    };
  };
  const idOf = (request: FastifyRequest, notFound: 'PIX_MANDATE_CONTRACT_NOT_FOUND' | 'PIX_MANDATE_NOT_FOUND') => {
    const id = idParams.parse(request.params ?? {}).id;
    if (!UUID.test(id)) throw new PixMandateError(notFound);
    return id;
  };
  const config = { rateLimit: { max: 30, timeWindow: '1 minute' } };

  app.post('/api/sales/contracts/:id/pix-mandate', { schema: schemas.request, config, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = requestBody.parse(request.body);
    const contractId = idOf(request, 'PIX_MANDATE_CONTRACT_NOT_FOUND');
    const result = await service.request(await contextOf(request, session), session.scope, {
      contractId, idempotencyKey: body.idempotencyKey, ...(body.maxAmountCents !== undefined ? { maxAmountCents: body.maxAmountCents } : {}),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ mandate: result.mandate }, request.id));
  });

  app.get('/api/sales/contracts/:id/pix-mandate', { schema: { ...schemas.get, ...semFiltros(), ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const contractId = idOf(request, 'PIX_MANDATE_CONTRACT_NOT_FOUND');
    return successResponse({ mandate: await service.getForContract(await contextOf(request, session), session.scope, contractId) }, request.id);
  });

  app.post('/api/finance/pix-mandates/:id/cancel', { schema: schemas.cancel, config, preValidation: accessFirst('delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = cancelBody.parse(request.body);
    const mandateId = idOf(request, 'PIX_MANDATE_NOT_FOUND');
    return successResponse({ mandate: await service.cancel(await contextOf(request, session), session.scope, { mandateId, reason: body.reason }) }, request.id);
  });
}
