import { z } from 'zod';

import { requireAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { versionSchema } from '../database/row-version.js';
import { transactionalFinanceAuditWriter } from '../finance/pos-finance-ledger.service.js';
import {
  BATCH_PAYMENT_METHODS,
  BATCH_STATUSES,
  createBatchPartnerResolver,
  PaymentBatchError,
  PaymentBatchesService,
  pgErrorOf,
  postgresPaymentBatchesBackend,
} from '../payments/batches/index.js';
import { integrationPaymentConnections, NO_PAYMENT_CONNECTIONS } from '../payments/payment-connections.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';
import { userDisplayNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import { documentQuery, semFiltros, documentParams } from './openapi-request-body.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { FinanceScope } from '../finance/setup/setup.repository.js';
import type { BatchesContext, BatchPartnerResolver, PaymentBatchesBackend, PaymentBatchErrorCode } from '../payments/batches/index.js';
import type { BatchDetail } from '../payments/batches/batches.service.js';
import type { AuditActorNameResolver } from '../routes/audit-trail/audit-trail.handlers.js';
import type { PaymentConnections } from '../payments/payment-connections.js';
import type { PartnerEnv } from '../payments/partner/index.js';

/**
 * F3-E8: pagamento em lote com aprovação por alçada.
 *
 *   GET   /api/finance/payment-batches                    ?status&page&pageSize                     payment_batches: ver
 *   POST  /api/finance/payment-batches                    { bankAccountId, scheduledFor, description?, items[], idempotencyKey }   criar
 *   GET   /api/finance/payment-batches/:id                                                          ver
 *   PATCH /api/finance/payment-batches/:id/items          { items[], scheduledFor? }  (nova revisão; aprovações anteriores sem valor)   criar
 *   POST  /api/finance/payment-batches/:id/submit         {}                                        criar
 *   POST  /api/finance/payment-batches/:id/approve        { itemsHash, reason? }                    aprovar
 *   POST  /api/finance/payment-batches/:id/reject         { reason, itemsHash? }                    aprovar
 *   POST  /api/finance/payment-batches/:id/send           {}                                        editar (envia lote aprovado)
 *   POST  /api/finance/payment-batches/:id/cancel         { reason }                                excluir
 *   POST  /api/finance/payment-batches/:id/items/:line/resolve  { outcome, providerPaymentId?, reason }  aprovar (item "a conferir")
 *   POST  /api/finance/payment-batches/:id/items/:line/cancel-scheduled  { reason }  aprovar (F3-FIX16: cancela no parceiro o
 *         pagamento agendado — ou o item ainda não enviado de lote já enviado — com quem, quando e motivo; libera a parcela)
 *   GET   /api/finance/payment-batches/approval-policies  (F3-FIX11: as mesmas faixas, só leitura)     payment_batches: criar
 *   GET   /api/finance/approval-policies                                                            finance_setup: ver
 *   PUT   /api/finance/approval-policies                  { policies[] }                            finance_setup: editar
 *
 * Ordem (padrão de rota F3): sessão (401) → empresa ativa → RBAC `workspace:data:*` → perfil `<recurso>.<ação>`
 * (403 ACCESS_*) — no `preValidation`, antes de ler o corpo — → zod (400) → serviço. Depois, sobre o LOTE:
 * conta de saída e centro de custo de todo item no escopo do perfil (fora → 404, como inexistente). Quem
 * montou/alterou não aprova (403 PAYMENT_APPROVER_IS_CREATOR). Sem parceiro: 503 PAYMENT_PROVIDER_NOT_CONFIGURED
 * "Pronto, aguardando credencial" e nada sai. Trilha `payment.batch.*` na transação da mudança.
 *
 * F3-FIX11: o lote traz `createdByName`/`itemsUpdatedByName` e cada decisão `approverName` — SÓ o nome de exibição da pessoa
 * (nunca o e-mail: nome que parece e-mail sai null); a lista traz `approvalsCount`; o item, `partyName`.
 *
 * Junção: `app.ts` chama `registerPaymentsBatchesRoutes(app, paymentsBatches)` depois do controle de acesso, da
 * trilha e das conexões de integração; a porta `PaymentExecutionEventsPort` da E5 recebe `paymentBatchesServiceFor(app)`.
 */
export type PaymentsBatchesPluginDependencies = {
  /** Serviço pronto (teste). Sem ele, monta com `backend` + `partner`. */
  service?: PaymentBatchesService<unknown>;
  /** Padrão: Postgres (`app.database`). Teste: `inMemoryPaymentBatchesBackend` sobre o razão em memória dos títulos. */
  backend?: PaymentBatchesBackend<unknown>;
  /** Parceiro dos lotes. Padrão: PAYMENT_BATCH_PROVIDER + conexão `parceiro_asaas` da empresa. */
  partner?: BatchPartnerResolver;
  connections?: PaymentConnections;
  /** Trilha. Padrão: `app.auditTrail`. Sem trilha, toda escrita é recusada (503). */
  audit?: AuditSink;
  now?: () => Date;
  /** F3-FIX11: nome de exibição das pessoas. Padrão: `app.users` (perfil); sem ele, os nomes saem null. */
  actorNames?: AuditActorNameResolver;
};

type Permission = 'workspace:data:read' | 'workspace:data:write';
type Session = { scope: FinanceScope; actorId: string };

const UUID = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.');
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'Use a data no formato AAAA-MM-DD.');
const idParams = z.object({ id: z.string().max(100) }).strict();
const lineParams = z.object({ id: z.string().max(100), line: z.coerce.number().int().min(1).max(100_000) }).strict();
const item = z.object({ installmentId: UUID, method: z.enum(BATCH_PAYMENT_METHODS), target: z.string().trim().min(1).max(200) }).strict();
const items = z.array(item).min(1).max(500);
const createBody = z.object({
  bankAccountId: UUID, scheduledFor: DATE, description: z.string().trim().min(1).max(250).optional(), items, idempotencyKey: z.string().trim().min(8).max(200),
}).strict();
const editBody = z.object({ items, scheduledFor: DATE.optional() }).strict();
const approveBody = z.object({ itemsHash: z.string().regex(/^[0-9a-f]{64}$/u, 'Hash do lote inválido.'), reason: z.string().trim().min(1).max(500).optional() }).strict();
const rejectBody = z.object({ reason: z.string().trim().min(3).max(500), itemsHash: z.string().regex(/^[0-9a-f]{64}$/u).optional() }).strict();
const cancelBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const cancelScheduledBody = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const resolveBody = z.object({ outcome: z.enum(['pago', 'nao_pago']), providerPaymentId: z.string().trim().min(1).max(255).optional(), reason: z.string().trim().min(3).max(500) }).strict();
const policiesBody = z.object({
  policies: z.array(z.object({ minCents: z.number().int().min(0), maxCents: z.number().int().min(0).nullable(), requiredApprovals: z.number().int().min(1).max(3) }).strict()).min(1).max(10),
  version: versionSchema('das alçadas').optional(),
}).strict();
const emptyBody = z.object({}).strict().optional();
const listQuery = z.object({
  status: z.enum(BATCH_STATUSES).optional(),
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
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED', 'PAYMENT_APPROVER_IS_CREATOR'],
  'O perfil não permite a ação, ou quem montou/alterou o lote tenta aprovar');
const E404 = errorEnvelope(404, ['PAYMENT_BATCH_NOT_FOUND', 'FINANCE_INSTALLMENT_NOT_FOUND', 'PAYMENT_BATCH_ITEM_NOT_FOUND'], 'Lote, parcela ou item inexistente, de outra empresa ou fora do escopo de conta/centro do perfil');
const E409 = errorEnvelope(409, ['PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE', 'PAYMENT_BATCH_INSTALLMENT_IN_OTHER_BATCH', 'PAYMENT_BATCH_NOT_EDITABLE', 'PAYMENT_BATCH_NOT_SUBMITTABLE',
  'PAYMENT_BATCH_NOT_AWAITING_APPROVAL', 'PAYMENT_APPROVAL_DUPLICATE', 'PAYMENT_APPROVAL_STALE', 'PAYMENT_BATCH_NOT_APPROVED', 'PAYMENT_BATCH_BOLETO_OVERDUE',
  'PAYMENT_BATCH_NEEDS_REVIEW', 'PAYMENT_BATCH_NOT_CANCELLABLE', 'PAYMENT_BATCH_ITEM_NOT_IN_REVIEW', 'PAYMENT_BATCH_CONFLICT', 'APPROVAL_POLICY_CHANGED', 'PAYMENT_BATCH_ITEM_NOT_CANCELLABLE',
  'PAYMENT_PARTNER_CANCEL_REFUSED', 'PAYMENT_BATCH_ITEM_CHANGED'], 'Situação do lote não permite');
const E502 = errorEnvelope(502, ['PAYMENT_PARTNER_CANCEL_UNCONFIRMED'], 'O parceiro não confirmou o cancelamento (nada mudou no DZ23)');
const E422 = errorEnvelope(422, ['PAYMENT_BATCH_INPUT_INVALID', 'PAYMENT_BATCH_ITEMS_INVALID', 'PAYMENT_BATCH_ACCOUNT_INVALID', 'IDEMPOTENCY_KEY_REUSED', 'APPROVAL_POLICY_INVALID'],
  'Regra do lote (details.items traz o erro de cada item)');
const E503 = errorEnvelope(503, ['PAYMENT_PROVIDER_NOT_CONFIGURED', 'AUDIT_WRITE_FAILED'], 'Pronto, aguardando credencial; ou a trilha não gravou (nada gravado)');
const security = [{ bearerAuth: [] }];
const tags = ['finance'];
const params = { type: 'object', properties: { id: { type: 'string', description: 'UUID' } } } as const;
const lineParamsSchema = { type: 'object', properties: { id: { type: 'string', description: 'UUID' }, line: { type: 'string', description: 'Linha do item' } } } as const;
const write = { 200: ok('{ batch, items, approvals, approvalsCount, previousApprovals }'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409, 422: E422, 503: E503 };
const read = { 200: ok('Dados'), 400: E400, 401: E401, 403: E403, 404: E404 };

const schemas = {
  list: { tags, security, summary: 'Lotes de pagamento (só os visíveis ao perfil)', description: 'Filtros: status, page, pageSize (1–200). Exige payment_batches: ver; escopo de conta/centro do perfil.',
    querystring: { type: 'object', properties: { status: { type: 'string' }, page: { type: 'string' }, pageSize: { type: 'string' } } }, response: read },
  create: { tags, security, summary: 'Monta um lote de pagamento (rascunho), idempotente',
    description: 'Corpo { bankAccountId, scheduledFor (hoje ou depois), description?, items: [{ installmentId, method: boleto|pix_chave, target }], idempotencyKey }. Só parcela a pagar em aberto, '
      + 'uma vez em lote vivo; o valor do item é o aberto do título; linha digitável inválida, com valor diferente do título ou vencida → 422 por item. Exige payment_batches: criar.',
    response: { ...write, 201: ok('{ batch, items, ... }') } },
  get: { tags, security, params, summary: 'Lote com itens e aprovações da revisão atual', description: 'Exige payment_batches: ver.', response: read },
  editItems: { tags, security, params, summary: 'Troca os itens (e a data): nova revisão, aprovações anteriores sem valor',
    description: 'Corpo { items, scheduledFor? }. Só antes do envio; lote aprovado volta a aguardar aprovação. Quem altera não aprova esta revisão. Exige payment_batches: criar.', response: write },
  submit: { tags, security, params, summary: 'Manda o rascunho para aprovação (alçada pelo total)', description: 'Exige payment_batches: criar.', response: write },
  approve: { tags, security, params, summary: 'Aprova a versão atual do lote',
    description: 'Corpo { itemsHash (o que a pessoa viu), reason? }. Quem montou/alterou não aprova (403); a mesma pessoa não aprova duas vezes (409); hash velho → 409. Exige payment_batches: aprovar.', response: write },
  reject: { tags, security, params, summary: 'Recusa o lote (final; as parcelas ficam livres)', description: 'Corpo { reason, itemsHash? }. Exige payment_batches: aprovar.', response: write },
  send: { tags, security, params, summary: 'Envia o lote aprovado ao parceiro (pagamento de boleto e Pix)',
    description: 'Só lote aprovado (ou enviado, para continuar). Boleto vencido → 409 (exige nova aprovação). Cada item vai uma vez (paymentId = id do item). Resposta traz summary '
      + '(sent, scheduled, paid, failed, uncertain, attention). Sem parceiro: 503 "Pronto, aguardando credencial". Exige payment_batches: editar.', response: write },
  cancel: { tags, security, params, summary: 'Cancela o lote antes do envio', description: 'Corpo { reason }. Depois do envio → 409. Exige payment_batches: excluir.', response: write },
  resolve: { tags, security, params: lineParamsSchema, summary: 'Resolve item "a conferir" depois de conferir no parceiro',
    description: 'Corpo { outcome: pago|nao_pago, providerPaymentId (obrigatório se pago), reason }. Pago dá baixa no razão. Exige payment_batches: aprovar.', response: write },
  cancelScheduled: { tags, security, params: lineParamsSchema, summary: 'Cancela no parceiro o pagamento agendado de um item (F3-FIX16)',
    description: 'Corpo { reason } (3 a 500). Item "agendado": o parceiro cancela e só então o item fica "cancelado" com quem, quando e motivo, e a parcela fica livre. '
      + 'Parceiro recusa (já pago, processando) → 409 PAYMENT_PARTNER_CANCEL_REFUSED com o motivo e nada muda; sem confirmação → 502. Item pendente de lote já enviado: '
      + 'cancelado sem chamar o parceiro. Exige payment_batches: aprovar.', response: { ...write, 502: E502 } },
  getPoliciesForCreators: { tags, security, summary: 'Alçadas de aprovação, para quem monta lote (só leitura)',
    description: 'As mesmas faixas de GET /api/finance/approval-policies ({ policies, isDefault }), para a tela dizer "precisa de N aprovações" antes de mandar. '
      + 'Exige payment_batches: criar (não exige finance_setup).', response: read },
  getPolicies: { tags, security, summary: 'Alçadas de aprovação do pagamento em lote', description: 'Sem faixa cadastrada: o padrão (até R$ 5.000,00 → 1; acima → 2). Exige finance_setup: ver.', response: read },
  putPolicies: { tags, security, summary: 'Troca as alçadas (faixas de R$ 0,00 ao infinito, sem sobreposição; 1 a 3 aprovações)',
    description: 'Corpo { policies: [{ minCents, maxCents|null, requiredApprovals }], version? }. Troca o conjunto inteiro; version é o campo version da leitura: se as faixas mudaram desde então, 409 APPROVAL_POLICY_CHANGED (details.changedBy e details.current) e nada é gravado. Exige finance_setup: editar.', response: { ...write, 200: ok('{ policies, isDefault, version }') } },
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

/** Sessão, empresa, RBAC e `<recurso>.<ação>` antes de qualquer leitura do corpo. */
function accessFirst(resource: AccessResource, action: AccessAction, permission: Permission) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, permission);
    await requireAccess(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server?.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

/** Recusa da guarda do banco (gatilhos da 001400) vira o mesmo erro do serviço, nunca 500. */
const DB_HINTS: Partial<Record<string, PaymentBatchErrorCode>> = {
  DZ23_PAYMENT_APPROVER_IS_CREATOR: 'PAYMENT_APPROVER_IS_CREATOR',
  DZ23_PAYMENT_APPROVAL_STALE: 'PAYMENT_APPROVAL_STALE',
  DZ23_PAYMENT_BATCH_APPROVALS_MISSING: 'PAYMENT_BATCH_NOT_APPROVED',
  DZ23_PAYMENT_BATCH_NOT_SENT: 'PAYMENT_BATCH_NOT_APPROVED',
  DZ23_PAYMENT_BATCH_ITEMS_LOCKED: 'PAYMENT_BATCH_NOT_EDITABLE',
  DZ23_PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE: 'PAYMENT_BATCH_INSTALLMENT_NOT_PAYABLE',
};

async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const hint = pgErrorOf(error)?.hint;
    if (hint && hint.startsWith('DZ23_PAYMENT_')) throw new PaymentBatchError(DB_HINTS[hint] ?? 'PAYMENT_BATCH_CONFLICT');
    throw error;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviço (compartilhado com a porta de eventos da E5)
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

const servicesByApp = new WeakMap<FastifyInstance, PaymentBatchesService<unknown>>();

/** O mesmo serviço para as rotas e a porta `PaymentExecutionEventsPort` da E5 (um por app). */
export function paymentBatchesServiceFor(app: FastifyInstance, dependencies: PaymentsBatchesPluginDependencies = {}): PaymentBatchesService<unknown> {
  const cached = servicesByApp.get(app);
  if (cached) return cached;
  const service = dependencies.service ?? (() => {
    const backend = dependencies.backend ?? (postgresPaymentBatchesBackend(app.database) as PaymentBatchesBackend<unknown>);
    const connections = dependencies.connections
      ?? (app.hasDecorator('integrationConnections') ? integrationPaymentConnections(app.integrationConnections) : NO_PAYMENT_CONNECTIONS);
    const partner = dependencies.partner ?? createBatchPartnerResolver({ env: partnerEnv(app), connections });
    const systemAudit = transactionalFinanceAuditWriter();
    return new PaymentBatchesService<unknown>({
      backend,
      partner,
      // Webhook sem pessoa: ator sistema:lote, sempre na transação da mudança (sem transação → recusa).
      systemAudit: async (event, transaction) => {
        if (!transaction) return;
        await systemAudit(event, transaction, { actorId: event.actorId ?? 'sistema:lote', access: 'system', via: 'lote' });
      },
      ...(dependencies.now ? { now: dependencies.now } : {}),
    });
  })();
  servicesByApp.set(app, service);
  return service;
}

export async function registerPaymentsBatchesRoutes(app: FastifyInstance, dependencies: PaymentsBatchesPluginDependencies = {}): Promise<void> {
  const service = paymentBatchesServiceFor(app, dependencies);
  const sink = dependencies.audit ?? auditSinkOf(app);

  const contextOf = async (request: FastifyRequest, session: Session): Promise<BatchesContext> => {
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

  // F3-FIX11: nomes de exibição (lidos na hora: `app.users` pode ser registrado depois deste plugin). E-mail nunca sai.
  const resolveNames: AuditActorNameResolver = dependencies.actorNames
    ?? (async (ids) => userDisplayNameResolver(app.hasDecorator('users') ? app.users : undefined)(ids));
  const displayName = (names: ReadonlyMap<string, string | null>, id: string | null | undefined): string | null => {
    const name = id ? names.get(id) ?? null : null;
    return name && !name.includes('@') ? name : null;
  };
  async function named<T extends BatchDetail>(detail: T): Promise<T & { batch: T['batch'] & { createdByName: string | null; itemsUpdatedByName: string | null } }> {
    const ids = [detail.batch.createdBy, detail.batch.itemsUpdatedBy, ...detail.approvals.map((row) => row.approverId), ...detail.previousApprovals.map((row) => row.approverId)]
      .filter((id): id is string => typeof id === 'string' && id !== '');
    const names = ids.length > 0 ? await resolveNames(ids) : new Map<string, string | null>();
    return {
      ...detail,
      batch: { ...detail.batch, createdByName: displayName(names, detail.batch.createdBy), itemsUpdatedByName: displayName(names, detail.batch.itemsUpdatedBy) },
      approvals: detail.approvals.map((row) => ({ ...row, approverName: displayName(names, row.approverId) })),
      previousApprovals: detail.previousApprovals.map((row) => ({ ...row, approverName: displayName(names, row.approverId) })),
    };
  }

  const view = accessFirst('payment_batches', 'view', 'workspace:data:read');
  const write = (action: AccessAction) => accessFirst('payment_batches', action, 'workspace:data:write');

  app.get('/api/finance/payment-batches', { schema: { ...schemas.list, ...documentQuery(listQuery) }, preValidation: view }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    const query = listQuery.parse(request.query ?? {});
    const result = await service.list(await contextOf(request, session), { page: query.page, pageSize: query.pageSize, ...(query.status ? { status: query.status } : {}) });
    return successResponse(result, request.id);
  });

  app.post('/api/finance/payment-batches', { schema: schemas.create, config, preValidation: write('create') }, async (request, reply) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = createBody.parse(request.body);
    const result = await guarded(async () => service.create(await contextOf(request, session), {
      bankAccountId: body.bankAccountId, scheduledFor: body.scheduledFor, items: body.items, idempotencyKey: body.idempotencyKey,
      ...(body.description !== undefined ? { description: body.description } : {}),
    }));
    return reply.status(result.replayed ? 200 : 201).send(successResponse({ ...(await named(result.detail)), replayed: result.replayed }, request.id));
  });

  // F3-FIX11: caminho fixo (vence o `/:id`); quem monta lote lê as faixas sem precisar ver as configurações do financeiro.
  app.get('/api/finance/payment-batches/approval-policies', { schema: { ...schemas.getPoliciesForCreators, ...semFiltros() }, preValidation: accessFirst('payment_batches', 'create', 'workspace:data:read') },
    async (request) => {
      const session = sessionOf(request, 'workspace:data:read');
      return successResponse(await service.getPolicies(await contextOf(request, session)), request.id);
    });

  app.get('/api/finance/payment-batches/:id', { schema: { ...schemas.get, ...documentParams(idParams) }, preValidation: view }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await named(await service.get(await contextOf(request, session), idOf(request))), request.id);
  });

  app.patch('/api/finance/payment-batches/:id/items', { schema: schemas.editItems, config, preValidation: write('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = editBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.editItems(await contextOf(request, session), id,
      { items: body.items, ...(body.scheduledFor ? { scheduledFor: body.scheduledFor } : {}) }))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/submit', { schema: schemas.submit, config, preValidation: write('create') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    return successResponse(await named(await guarded(async () => service.submit(await contextOf(request, session), id))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/approve', { schema: schemas.approve, config, preValidation: write('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = approveBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.approve(await contextOf(request, session), id,
      { itemsHash: body.itemsHash, ...(body.reason ? { reason: body.reason } : {}) }))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/reject', { schema: schemas.reject, config, preValidation: write('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = rejectBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.reject(await contextOf(request, session), id,
      { reason: body.reason, ...(body.itemsHash ? { itemsHash: body.itemsHash } : {}) }))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/send', { schema: schemas.send, config, preValidation: write('edit') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    emptyBody.parse(request.body ?? undefined);
    const result = await guarded(async () => service.send(await contextOf(request, session), id));
    return successResponse({ ...(await named(result.detail)), summary: result.summary }, request.id);
  });

  app.post('/api/finance/payment-batches/:id/cancel', { schema: schemas.cancel, config, preValidation: write('delete') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const id = idOf(request);
    const body = cancelBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.cancel(await contextOf(request, session), id, { reason: body.reason }))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/items/:line/resolve', { schema: schemas.resolve, config, preValidation: write('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id, line } = lineParams.parse(request.params ?? {});
    const body = resolveBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.resolveItem(await contextOf(request, session), id, line,
      { outcome: body.outcome, reason: body.reason, ...(body.providerPaymentId ? { providerPaymentId: body.providerPaymentId } : {}) }))), request.id);
  });

  app.post('/api/finance/payment-batches/:id/items/:line/cancel-scheduled', { schema: schemas.cancelScheduled, config, preValidation: write('approve') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const { id, line } = lineParams.parse(request.params);
    const body = cancelScheduledBody.parse(request.body);
    return successResponse(await named(await guarded(async () => service.cancelScheduledItem(await contextOf(request, session), id, line, { reason: body.reason }))), request.id);
  });

  app.get('/api/finance/approval-policies', { schema: { ...schemas.getPolicies, ...semFiltros() }, preValidation: accessFirst('finance_setup', 'view', 'workspace:data:read') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:read');
    return successResponse(await service.getPolicies(await contextOf(request, session)), request.id);
  });

  app.put('/api/finance/approval-policies', { schema: schemas.putPolicies, config, preValidation: accessFirst('finance_setup', 'edit', 'workspace:data:write') }, async (request) => {
    const session = sessionOf(request, 'workspace:data:write');
    const body = policiesBody.parse(request.body);
    return successResponse(await guarded(async () => service.putPolicies(await contextOf(request, session), body.policies, body.version)), request.id);
  });
}
