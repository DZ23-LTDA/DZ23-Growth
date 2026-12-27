import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { ChargeError, ChargesService, DrizzleChargesRepository, CHARGE_STATUSES } from '../payments/charges/index.js';
import { integrationPaymentConnections, NO_PAYMENT_CONNECTIONS } from '../payments/payment-connections.js';
import { createPaymentProviderRouter } from '../payments/payment-router.js';
import { ledgerProviderFeeReader } from '../payments/webhooks/provider-fee.js';
import { fiscalActorNames } from '../fiscal/actor-names.js';
import { DrizzleFinanceLedgerRepository } from '../finance/ledger/ledger.repository.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { documentQuery, semFiltros, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { FiscalActorNameResolver } from '../fiscal/actor-names.js';
import type { ChargeAction, ChargeContext, ChargesBackend, ChargeView, ChargeVisibility } from '../payments/charges/index.js';
import type { PaymentConnections } from '../payments/payment-connections.js';
import type { PaymentProviderRouter, PaymentRouterEnv } from '../payments/payment-router.js';

/**
 * F3-E1: cobranças de parcela a receber (boleto híbrido com Pix, Pix e link de cartão em até 12x).
 *
 *   POST /api/finance/installments/:id/charges   { kind, maxInstallments?, idempotencyKey }   charges: criar
 *   GET  /api/finance/charges                    ?status&kind&from&to&partyId&installmentId&page&pageSize   charges: ver
 *   GET  /api/finance/charges/:id                                                             charges: ver
 *   POST /api/finance/charges/:id/cancel         { reason }                                   charges: excluir
 *   POST /api/finance/charges/:id/reissue        { dueDate, idempotencyKey }                  charges: editar
 *   POST /api/finance/charges/:id/refresh        {}                                           charges: ver
 *   GET  /api/finance/charges/availability                                                    charges: ver (F3-FIX11)
 *
 * F3-FIX11: a cobrança traz `viewedAt` (primeira abertura da página pública) e, se paga, `providerFeeCents` e `netCents`
 * (lista e detalhe). `availability` diz, por tipo, se o provedor da empresa está configurado — sem nome de provedor,
 * credencial ou detalhe (para quem não tem `settings.view` saber antes de tentar).
 *
 * Ordem (padrão de rota F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil `charges.<ação>`
 * (403 ACCESS_*) — no `preValidation`, antes de ler o corpo — → zod (400) → serviço. Depois, sobre a
 * PARCELA: escopo de centro de custo (todo o rateio) e de conta esperada do perfil (fora → 404, como
 * inexistente) e "só os seus" pelo dono da parcela (403 ACCESS_OWN_ONLY). A lista filtra igual.
 * F7-FILA-EXTERNA: a cobrança traz `sending` (o último pedido ao provedor: enviando, enviado, não saiu ou incerto, e de quem é a
 * pendência) e, na lista, `needsAction`. Dois pedidos ao mesmo tempo sobre a mesma cobrança: 409 CHARGE_SEND_IN_PROGRESS.
 *
 * Sem provedor: 503 PAYMENT_PROVIDER_NOT_CONFIGURED "Pronto, aguardando credencial" e nada é gravado.
 * Trilha `charge.create|cancel|reissue|fail|expire` na transação da mudança.
 *
 * Junção: `app.ts` chama `registerPaymentsChargesRoutes(app, paymentsCharges)` e
 * `registerPublicChargesRoutes(app, paymentsCharges)` depois do controle de acesso, da trilha e das
 * conexões de integração (usa `app.access`, `app.auditTrail`, `app.config`, `app.integrationConnections`).
 */
export type PaymentsChargesPluginDependencies = {
  /** Repositório + transação + resolução pública. Padrão: Postgres (`app.database`). Teste: `InMemoryChargesRepository`. */
  backend?: ChargesBackend<unknown>;
  /** Roteador de provedores. Padrão: ambiente (`PAYMENT_*_PROVIDER`) + conexões cifradas da empresa. */
  router?: PaymentProviderRouter;
  /** Conexões da empresa (só quando o roteador é o padrão). Padrão: `app.integrationConnections`. */
  connections?: PaymentConnections;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  /** Segredo (≥ 32 bytes) do token público. Padrão: JWT_SECRET (o token é derivado por HKDF com rótulo próprio). */
  tokenSecret?: string;
  /** Raiz pública do app. Padrão: APP_PUBLIC_URL. */
  publicBaseUrl?: string;
  /** Nome de quem pediu o envio. Padrão: `app.users` (só o nome de exibição). */
  actorNames?: FiscalActorNameResolver;
  now?: () => Date;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FinanceScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idempotencyKey = z.string().trim().min(8).max(200);
const idParams = z.object({ id: z.string().max(100) }).strict();
const createBody = z.object({
  kind: z.enum(['boleto_pix', 'pix', 'cartao_link', 'pix_automatico']),
  maxInstallments: z.number().int().optional(),
  idempotencyKey,
}).strict();
const cancelBody = z.object({ reason: z.string().trim().min(3).max(500), leftoverId: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/u, 'Use o id informado em leftovers.').optional() }).strict();
const reissueBody = z.object({ dueDate: DATE, idempotencyKey }).strict();
const emptyBody = z.object({}).strict().optional();
const listQuery = z.object({
  status: z.enum(CHARGE_STATUSES).optional(),
  kind: z.enum(['boleto_pix', 'pix', 'pix_automatico', 'cartao_link']).optional(),
  from: DATE.optional(),
  to: DATE.optional(),
  partyId: UUID.optional(),
  installmentId: UUID.optional(),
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
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil não permite a ação, ou a parcela é de outro dono ("só os seus")');
const E404 = errorEnvelope(404, ['CHARGE_NOT_FOUND', 'FINANCE_INSTALLMENT_NOT_FOUND'], 'Cobrança ou parcela inexistente, de outra empresa ou fora do escopo de centro de custo/conta do perfil');
const E409 = errorEnvelope(409, ['INSTALLMENT_NOT_CHARGEABLE', 'CHARGE_ALREADY_ACTIVE', 'CHARGE_CREATION_IN_PROGRESS', 'CHARGE_ALREADY_PAID', 'CHARGE_NOT_CANCELLABLE', 'CHARGE_NOT_REISSUABLE', 'CHARGE_SEND_IN_PROGRESS', 'CHARGE_PAID_IN_REVIEW', 'CHARGE_LEFTOVER_NOT_FOUND', 'CHARGE_LEFTOVER_PAID'], 'Situação da parcela ou da cobrança não permite');
const E422 = errorEnvelope(422, ['CHARGE_KIND_NOT_SUPPORTED', 'CHARGE_MAX_INSTALLMENTS_INVALID', 'CHARGE_PAYER_DATA_REQUIRED', 'IDEMPOTENCY_KEY_REUSED', 'CHARGE_REISSUE_DATE_INVALID', 'CHARGE_PROVIDER_ERROR'], 'Regra da cobrança (details.missing traz os dados do pagador que faltam)');
const E503 = errorEnvelope(503, ['PAYMENT_PROVIDER_NOT_CONFIGURED', 'CHARGE_PREVIOUS_ATTEMPT_UNRESOLVED', 'CHARGE_PROVIDER_ERROR', 'AUDIT_WRITE_FAILED'], 'Pronto, aguardando credencial; provedor sem resposta; ou a trilha não gravou (nada gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;
const write = { 200: ok('{ charge } (repetição com a mesma chave)'), 201: ok('{ charge }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };

const schemas = {
  create: {
    tags, security, params,
    summary: 'Gera a cobrança da parcela (boleto híbrido com Pix, Pix ou link de cartão em até 12x), idempotente',
    description: 'Corpo { kind: boleto_pix|pix|cartao_link, maxInstallments? (1–12, só cartão), idempotencyKey }. Só parcela a receber aberta ou parcial de título ativo; '
      + 'uma cobrança viva por parcela (409 CHARGE_ALREADY_ACTIVE). Falha do provedor devolve a cobrança com status falhou e a mensagem. Sem provedor: 503 PAYMENT_PROVIDER_NOT_CONFIGURED '
      + '("Pronto, aguardando credencial"). Exige charges: criar; vendedor só das próprias vendas.',
    response: { ...write, 404: E404 },
  },
  list: {
    tags, security, summary: 'Lista as cobranças (só as visíveis ao perfil)',
    description: 'Filtros: status, kind, from/to (AAAA-MM-DD, criação), partyId, installmentId, page, pageSize (1–200). Exige charges: ver; "só os seus" e escopo de centro de custo/conta.',
    querystring: { type: 'object', properties: { status: { type: 'string' }, kind: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, partyId: { type: 'string' },
      installmentId: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } },
    response: read,
  },
  availability: {
    tags, security, summary: 'Que tipos de cobrança dá para gerar agora (provedor configurado por tipo)',
    description: 'Resposta { boleto_pix, pix, cartao_link } (true/false). Só confere a configuração da empresa: não chama o provedor e não diz qual é. '
      + 'false = "Pronto, aguardando credencial". Exige charges: ver.',
    response: read,
  },
  get: { tags, security, params, summary: 'Cobrança', description: 'Exige charges: ver (e a parcela visível ao perfil).', response: read },
  cancel: { tags, security, params, summary: 'Cancela a cobrança no provedor e no DZ23', description: 'Corpo { reason, leftoverId? }. Paga → 409. leftoverId: um dos providerChargeId de leftovers; cancela só essa segunda cobrança da mesma parcela, e a que vale fica como está. Exige charges: excluir.', response: write },
  reissue: {
    tags, security, params, summary: 'Reemite a cobrança com novo vencimento (cancela a ativa e gera outra ligada a ela)',
    description: 'Corpo { dueDate (hoje ou depois; dia sem expediente vai ao próximo dia útil), idempotencyKey }. Link de cartão gera-se de novo. Exige charges: editar.', response: write,
  },
  refresh: {
    tags, security, params, summary: 'Consulta o provedor e atualiza (expirada/cancelada lá)',
    description: 'Paga no provedor NÃO dá baixa aqui (a baixa vem do webhook, E5): a resposta traz providerStatus. Exige charges: ver. Tentativa sem confirmação: procura no provedor, sem criar cobrança (exige também charges: criar); cancela lá a que achar, ou leva o pagamento à conferência; sem resposta, ou cedo demais para o provedor mostrar → 503, com a mensagem dizendo quando conferir de novo.', response: { ...write, 200: ok('{ charge }') },
  },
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

const ACTION_PERMISSION: Record<ChargeAction, Permission> = { view: 'workspace:data:read', create: 'workspace:data:write', edit: 'workspace:data:write', delete: 'workspace:data:write' };

/** Sessão, empresa, RBAC e `charges.<ação>` antes de qualquer leitura do corpo. */
function accessFirst(action: ChargeAction, permission: Permission = ACTION_PERMISSION[action]) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    await requireAccess(request, { resource: 'charges', action: action as AccessAction });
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

/** O que o perfil enxerga: dono → tudo; senão "só os seus" (se toda concessão de ver for só os seus) e os escopos. */
export function chargeVisibility(actorId: string, access: EffectiveAccess): ChargeVisibility {
  if (access.isOwner === true) return { costCenterIds: 'all', bankAccountIds: 'all' };
  const grants = Array.isArray(access.grants) ? access.grants.filter((grant) => grant.resource === 'charges' && grant.actions.includes('view')) : [];
  const ownOnly = grants.length > 0 && grants.every((grant) => grant.ownOnly === true);
  return {
    ...(ownOnly ? { ownerId: actorId } : {}),
    costCenterIds: scopeList(access.scopes?.costCenterIds),
    bankAccountIds: scopeList(access.scopes?.bankAccountIds),
  };
}

export function authorizer(actorId: string, access: EffectiveAccess): ChargeContext['authorize'] {
  return (installment, action) => {
    if (access.isOwner !== true) {
      const centers = scopeList(access.scopes?.costCenterIds);
      const accounts = scopeList(access.scopes?.bankAccountIds);
      const centersOk = centers === 'all' || (installment.costCenterIds.length > 0 && installment.costCenterIds.every((id) => id !== null && centers.includes(id)));
      const accountOk = accounts === 'all' || installment.expectedBankAccountId === null || accounts.includes(installment.expectedBankAccountId);
      if (!centersOk || !accountOk) throw new ChargeError(action === 'create' ? 'FINANCE_INSTALLMENT_NOT_FOUND' : 'CHARGE_NOT_FOUND');
    }
    const decision = decideAccess(actorId, access, { resource: 'charges', action, record: { ownerId: installment.ownerId } });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'charges', action }));
  };
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (compartilhado com a rota pública)
 * ---------------------------------------------------------------------------------------------- */

function routerEnv(app: FastifyInstance): PaymentRouterEnv {
  const config = app.config;
  const partnerWebhookSecret = config.get('PARTNER_WEBHOOK_SECRET');
  return {
    NODE_ENV: config.get('NODE_ENV'),
    APP_PUBLIC_URL: config.get('APP_PUBLIC_URL'),
    PAYMENT_PIX_PROVIDER: config.get('PAYMENT_PIX_PROVIDER'),
    PIX_SIMULATOR_URL: config.get('PIX_SIMULATOR_URL'),
    PAYMENT_BOLETO_PROVIDER: config.get('PAYMENT_BOLETO_PROVIDER'),
    PAYMENT_BATCH_PROVIDER: config.get('PAYMENT_BATCH_PROVIDER'),
    PARTNER_API_BASE_URL: config.get('PARTNER_API_BASE_URL'),
    PARTNER_SIMULATOR_URL: config.get('PARTNER_SIMULATOR_URL'),
    ...(partnerWebhookSecret ? { PARTNER_WEBHOOK_SECRET: partnerWebhookSecret } : {}),
    PAYMENT_CARD_PROVIDER: config.get('PAYMENT_CARD_PROVIDER'),
    STRIPE_SECRET_KEY: config.get('STRIPE_SECRET_KEY'),
    STRIPE_CONNECT_WEBHOOK_SECRET: config.get('STRIPE_CONNECT_WEBHOOK_SECRET'),
    STRIPE_CARD_SIMULATOR_URL: config.get('STRIPE_CARD_SIMULATOR_URL'),
  };
}

const servicesByApp = new WeakMap<FastifyInstance, ChargesService<unknown>>();

/** O mesmo serviço para as rotas internas e a pública (um por app). */
export function chargesServiceFor(app: FastifyInstance, dependencies: PaymentsChargesPluginDependencies = {}): ChargesService<unknown> {
  const cached = servicesByApp.get(app);
  if (cached) return cached;
  const service = new ChargesService<unknown>(chargesServiceOptions(app, dependencies));
  servicesByApp.set(app, service);
  return service;
}

/** F7-B2: as peças do serviço; a conversa usa as mesmas, com o vínculo gravado na transação da cobrança. */
export function chargesServiceOptions(app: FastifyInstance, dependencies: PaymentsChargesPluginDependencies = {}): ConstructorParameters<typeof ChargesService<unknown>>[0] {
  const config = app.hasDecorator('config') ? app.config : undefined;
  const backend = dependencies.backend ?? (() => {
    const repository = new DrizzleChargesRepository(app.database);
    // F3-FIX11: tarifa do provedor (título da F3-TARIFA) para o líquido da cobrança paga, na mesma transação.
    return { repository, publicScope: repository, transaction: (scope, work) => app.database.withTenantScope(scope, work),
      providerFees: ledgerProviderFeeReader(new DrizzleFinanceLedgerRepository()) } as ChargesBackend<unknown>;
  })();
  const connections = dependencies.connections
    ?? (app.hasDecorator('integrationConnections') ? integrationPaymentConnections(app.integrationConnections) : NO_PAYMENT_CONNECTIONS);
  const router = dependencies.router ?? createPaymentProviderRouter({ env: routerEnv(app), connections });
  const tokenSecret = dependencies.tokenSecret ?? config?.get('JWT_SECRET');
  const publicBaseUrl = dependencies.publicBaseUrl ?? config?.get('APP_PUBLIC_URL');
  if (!tokenSecret || !publicBaseUrl) throw new Error('CHARGES_PUBLIC_CONFIG_REQUIRED');
  return { backend, router, tokenSecret, publicBaseUrl, ...(dependencies.now ? { now: dependencies.now } : {}) };
}

export async function registerPaymentsChargesRoutes(app: FastifyInstance, dependencies: PaymentsChargesPluginDependencies = {}): Promise<void> {
  const service = chargesServiceFor(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<ChargeContext> => {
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
  const actorNames: FiscalActorNameResolver = dependencies.actorNames ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  /** O nome de quem ficou com a pendência, para a tela. */
  const withResponsible = async <T extends ChargeView>(charges: T[]) => {
    const pending = (charge: T) => (charge.sending?.state === 'nao_saiu' || charge.sending?.state === 'incerto' ? charge.sending : null);
    const nameOf = await fiscalActorNames(actorNames, charges.flatMap((charge) => { const sending = pending(charge); return sending ? [{ actorId: sending.responsibleId }] : []; }));
    return charges.map((charge) => { const sending = pending(charge); return sending ? { ...charge, sending: { ...sending, responsibleName: nameOf({ actorId: sending.responsibleId }) } } : charge; });
  };
  const idOf = (request: FastifyRequest) => idParams.parse(request.params ?? {}).id;
  const config = { rateLimit: { max: 60, timeWindow: '1 minute' } };

  app.post('/api/finance/installments/:id/charges', { schema: schemas.create, config, preValidation: accessFirst('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const installmentId = idOf(request);
    const body = createBody.parse(request.body);
    if (!UUID.safeParse(installmentId).success) throw new ChargeError('FINANCE_INSTALLMENT_NOT_FOUND');
    const result = await service.create(await contextOf(request, session), session.scope, {
      installmentId, kind: body.kind, idempotencyKey: body.idempotencyKey, ...(body.maxInstallments !== undefined ? { maxInstallments: body.maxInstallments } : {}),
    });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ charge: result.charge }, request.id));
  });

  app.get('/api/finance/charges', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const visibility = chargeVisibility(session.actorId, await effectiveAccess(request));
    const { page, pageSize, ...filters } = query;
    const result = await service.list(session.scope, { page, pageSize, ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined)) }, visibility);
    return successResponse({ ...result, items: await withResponsible(result.items) }, request.id);
  });

  // F3-FIX11: caminho fixo (vence o `/:id` no roteador).
  app.get('/api/finance/charges/availability', { schema: { ...schemas.availability, ...semFiltros() }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await service.availability(session.scope), request.id);
  });

  app.get('/api/finance/charges/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: accessFirst('view') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const [charge] = await withResponsible([await service.get(await contextOf(request, session), session.scope, idOf(request))]);
    return successResponse({ charge }, request.id);
  });

  app.post('/api/finance/charges/:id/cancel', { schema: schemas.cancel, config, preValidation: accessFirst('delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const chargeId = idOf(request);
    const body = cancelBody.parse(request.body);
    return successResponse({ charge: await service.cancel(await contextOf(request, session), session.scope, { chargeId, reason: body.reason, ...(body.leftoverId === undefined ? {} : { leftoverId: body.leftoverId }) }) }, request.id);
  });

  app.post('/api/finance/charges/:id/reissue', { schema: schemas.reissue, config, preValidation: accessFirst('edit') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const chargeId = idOf(request);
    const body = reissueBody.parse(request.body);
    const result = await service.reissue(await contextOf(request, session), session.scope, { chargeId, dueDate: body.dueDate, idempotencyKey: body.idempotencyKey });
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ charge: result.charge }, request.id));
  });

  app.post('/api/finance/charges/:id/refresh', { schema: schemas.refresh, config, preValidation: accessFirst('view', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const chargeId = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    return successResponse({ charge: await service.refresh(await contextOf(request, session), session.scope, chargeId) }, request.id);
  });
}
