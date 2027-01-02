import { z } from 'zod';

import { decideAccess } from '../access-control/access-policy.js';
import { requireAccess, requireAnyAccess } from '../access-control/require-access.js';
import { AuditWriteError, auditHook, auditSinkOf } from '../audit-trail/audit-writer.js';
import { successResponse } from '../core/responses.js';
import { titleVisibilityFor } from '../finance/ledger/title-visibility.js';
import { FinancePeriodService, postgresFinancePeriodBackend } from '../finance/period-lock/period-lock.service.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ActionTarget } from '../access-control/require-access.js';
import type { AccessAction, EffectiveAccess } from '../access-control/access.types.js';
import type { AuditSink } from '../audit-trail/audit-trail.service.js';
import type { FinanceScope } from '../finance/ledger/ledger.types.js';
import type { FinancePeriodBackend, FinancePeriodContext } from '../finance/period-lock/period-lock.service.js';
import type { LateFactView, LateFactViews, PeriodAction } from '../finance/period-lock/period-lock.types.js';

/**
 * R27 DIN-1 (REQ-F8-140): fechar e reabrir o mês no financeiro, e as pendências do que chegou com data de mês fechado.
 *
 *   GET   /api/finance/period-lock                  configurações do financeiro: ver
 *   POST  /api/finance/period-lock/preview          configurações do financeiro: editar OU aprovar (não grava nada)
 *   POST  /api/finance/period-lock/close            configurações do financeiro: editar
 *   POST  /api/finance/period-lock/reopen           configurações do financeiro: aprovar (com motivo)
 *   GET   /api/finance/late-facts                   configurações do financeiro: ver, só o que o perfil vê em contas a receber e a pagar
 *   POST  /api/finance/late-facts/:id/resolve       configurações do financeiro: editar, com a observação do que foi conferido
 *
 * Sessão → empresa → RBAC → perfil antes do corpo; zod; serviço numa transação da empresa com a trilha na mesma transação.
 */
export type FinancePeriodLockPluginDependencies = { backend?: FinancePeriodBackend<unknown>; audit?: AuditSink; now?: () => Date };

const DATE = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u, 'Use a data no formato AAAA-MM-DD.');
const REASON = z.string().trim().min(3, 'Escreva o motivo (pelo menos 3 letras).').max(500);
const idempotencyKey = z.string().trim().min(8).max(200);
const previewHash = z.string().regex(/^[0-9a-f]{64}$/u);
const previewBody = z.object({ action: z.enum(['fechar', 'reabrir']), closedThrough: DATE.nullable() }).strict();
const closeBody = z.object({ closedThrough: DATE, previewHash, idempotencyKey, reason: REASON.optional() }).strict();
const reopenBody = z.object({ closedThrough: DATE.nullable(), previewHash, idempotencyKey, reason: REASON }).strict();
const lateFactsQuery = z.object({ status: z.enum(['aberta', 'resolvida']).default('aberta'), page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20) }).strict();
const resolveBody = z.object({ note: REASON }).strict();
const idParams = z.object({ id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, 'Use um id no formato UUID.') }).strict();

function errorEnvelope(status: number, codes: readonly string[], description: string) {
  return {
    description: `${status}: ${description}`,
    type: 'object',
    required: ['success', 'error'],
    properties: {
      success: { type: 'boolean', enum: [false] },
      data: { nullable: true },
      error: { type: 'object', required: ['code', 'message'], additionalProperties: true, properties: {
        code: { type: 'string', enum: [...codes] }, message: { type: 'string' }, details: { type: 'object', additionalProperties: true } } },
      requestId: { type: 'string' },
      timestamp: { type: 'string', format: 'date-time' },
    },
  } as const;
}
const ok = (description: string) => ({ description, type: 'object', additionalProperties: true } as const);
const E400 = errorEnvelope(400, ['VALIDATION_ERROR'], 'Pedido inválido');
const E401 = errorEnvelope(401, ['AUTH_REQUIRED'], 'Sem sessão');
const E403 = errorEnvelope(403, ['ACCESS_ACTION_DENIED', 'ACCESS_OWN_ONLY', 'AUTH_PERMISSION_DENIED', 'WORKSPACE_RECORD_COMPANY_DENIED'], 'O perfil de acesso não permite a ação');
const E404 = errorEnvelope(404, ['FINANCE_LATE_FACT_NOT_FOUND'], 'Pendência não encontrada nesta empresa (ou fora do que o perfil vê)');
const E409 = errorEnvelope(409, ['FINANCE_PERIOD_CHANGED', 'FINANCE_PERIOD_BUSY'], 'A prévia ficou velha ou há lançamentos sendo gravados; confira de novo');
const E409_FACT = errorEnvelope(409, ['FINANCE_LATE_FACT_RESOLVED'], 'Pendência já resolvida');
const E422 = errorEnvelope(422, ['FINANCE_PERIOD_INVALID', 'IDEMPOTENCY_KEY_REUSED'], 'Mês que não pode ser fechado ou reaberto, ou chave usada com outros dados');
const E503 = errorEnvelope(503, ['AUDIT_WRITE_FAILED'], 'A trilha de auditoria não respondeu; nada foi gravado');
const security = [{ bearerAuth: [] }];
const tags = ['Finance'];
/** Corpos para quem lê o contrato (pessoas e IAs). Quem recusa é o zod, com `attachValidation`: os mesmos erros de sempre. */
const bodyOf = (required: readonly string[], properties: Record<string, object>) => ({ type: 'object', required: [...required], properties });
const DAY_DOC = { type: 'string', format: 'date', description: 'Último dia do último mês fechado (AAAA-MM-DD)' };
const DAY_OR_NONE_DOC = { ...DAY_DOC, nullable: true, description: 'Até onde continua fechado (último dia do mês, AAAA-MM-DD), ou null para reabrir tudo' };
const HASH_DOC = { type: 'string', pattern: '^[0-9a-f]{64}$', description: 'previewHash da prévia que a pessoa viu' };
const KEY_DOC = { type: 'string', minLength: 8, maxLength: 200, description: 'Chave que você cria por pedido; repetir a mesma devolve o mesmo registro' };
const NOTE_DOC = { type: 'string', minLength: 3, maxLength: 500 };
const change = { 200: ok('O mesmo registro de antes, com a mesma chave'), 201: ok('Fechamento gravado no histórico'), 400: E400, 401: E401, 403: E403, 409: E409, 422: E422, 503: E503 };

const schemas = {
  state: { tags, security, summary: 'Até que dia o financeiro está fechado e o histórico', description: 'Exige configurações do financeiro: ver.', response: { 200: ok('Situação'), 401: E401, 403: E403 } },
  preview: {
    tags, security, summary: 'Prévia de fechar ou reabrir o mês (não grava)',
    description: 'Corpo { action (fechar|reabrir), closedThrough (último dia do mês, ou null para reabrir tudo) }. Devolve o que há no intervalo e o previewHash. Exige configurações do financeiro: editar OU aprovar.',
    body: bodyOf(['action', 'closedThrough'], { action: { type: 'string', enum: ['fechar', 'reabrir'] }, closedThrough: { ...DAY_OR_NONE_DOC, description: 'Último dia do mês (AAAA-MM-DD); null só para reabrir tudo' } }),
    response: { 200: ok('Prévia'), 400: E400, 401: E401, 403: E403, 422: E422 },
  },
  close: {
    tags, security, summary: 'Fecha o financeiro até o fim de um mês (idempotente)',
    description: 'Corpo { closedThrough, previewHash, idempotencyKey, reason? }. Depois de fechado, nada com data até esse dia é gravado, alterado ou apagado. Exige configurações do financeiro: editar.',
    body: bodyOf(['closedThrough', 'previewHash', 'idempotencyKey'], { closedThrough: DAY_DOC, previewHash: HASH_DOC, idempotencyKey: KEY_DOC, reason: { ...NOTE_DOC, description: 'Observação (opcional)' } }),
    response: change,
  },
  reopen: {
    tags, security, summary: 'Reabre meses do financeiro (idempotente)',
    description: 'Corpo { closedThrough (até onde continua fechado, ou null), previewHash, idempotencyKey, reason }. O motivo fica no histórico. Exige configurações do financeiro: aprovar.',
    body: bodyOf(['closedThrough', 'previewHash', 'idempotencyKey', 'reason'], { closedThrough: DAY_OR_NONE_DOC, previewHash: HASH_DOC, idempotencyKey: KEY_DOC, reason: { ...NOTE_DOC, description: 'Por que o mês precisa ser reaberto (fica no histórico)' } }),
    response: change,
  },
  lateFacts: {
    tags, security, summary: 'Pendências de fatos com data de mês fechado',
    description: 'Query: status (aberta|resolvida), page, pageSize. Só o que o perfil vê em contas a receber e a pagar. Exige configurações do financeiro: ver.',
    response: { 200: ok('Pendências'), 400: E400, 401: E401, 403: E403 },
  },
  resolve: {
    tags, security, summary: 'Marca a pendência como resolvida', params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
    body: bodyOf(['note'], { note: { ...NOTE_DOC, description: 'O que foi conferido' } }),
    description: 'Corpo { note }. Não lança nem altera valores: registra quem conferiu e o que concluiu. Exige configurações do financeiro: editar.',
    response: { 200: ok('Pendência resolvida'), 400: E400, 401: E401, 403: E403, 404: E404, 409: E409_FACT, 503: E503 },
  },
} as const;

type Permission = 'workspace:data:read' | 'workspace:data:write';
function sessionOf(request: FastifyRequest, permission: Permission): { scope: FinanceScope; actorId: string } {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

const SETUP = (action: AccessAction): ActionTarget => ({ resource: 'finance_setup', action });
const accessFirst = (action: AccessAction) => async (request: FastifyRequest) => {
  sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
  await requireAccess(request, SETUP(action));
};
const previewAccess = async (request: FastifyRequest) => {
  sessionOf(request, 'workspace:data:read');
  await requireAnyAccess(request, [SETUP('edit'), SETUP('approve')]);
};

/** Perfil limitado a centros ou contas não vê a pendência (o registro não diz o centro; falha fechada). */
function lateFactViews(actorId: string, access: EffectiveAccess): LateFactViews {
  const of = (direction: 'receber' | 'pagar'): LateFactView => {
    const visibility = titleVisibilityFor(actorId, access, direction);
    if (visibility === null || visibility.costCenterIds !== 'all' || visibility.bankAccountIds !== 'all') return null;
    return visibility.ownerId === undefined ? 'all' : { ownerId: visibility.ownerId };
  };
  const accounts = access.isOwner || (access.scopes?.bankAccountIds === 'all' && decideAccess(actorId, access, { resource: 'bank_accounts', action: 'view' }).allowed);
  return { receber: of('receber'), pagar: of('pagar'), other: accounts ? 'all' : null };
}

export async function registerFinancePeriodLockRoutes(app: FastifyInstance, dependencies: FinancePeriodLockPluginDependencies = {}): Promise<void> {
  const service = new FinancePeriodService(dependencies.backend ?? (postgresFinancePeriodBackend(app.database) as FinancePeriodBackend<unknown>), dependencies.now);
  const sink = dependencies.audit ?? auditSinkOf(app);
  const contextOf = (request: FastifyRequest): FinancePeriodContext => {
    const hook = auditHook(request, sink);
    return { ...sessionOf(request, 'workspace:data:write'), audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook([event], transaction);
    } };
  };
  const viewsOf = async (request: FastifyRequest, actorId: string): Promise<LateFactViews> => {
    if (!request.server?.access) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
    return lateFactViews(actorId, await request.server.access.forRequest(request));
  };
  const changed = async (request: FastifyRequest, reply: FastifyReply, action: PeriodAction, body: z.infer<typeof closeBody> | z.infer<typeof reopenBody>) => {
    const { reason, ...input } = body;
    const { event, replayed } = await service.change(contextOf(request), action, { ...input, ...(reason === undefined ? {} : { reason }) });
    return reply.status(replayed ? 200 : 201).send(successResponse({ event }, request.id));
  };

  app.get('/api/finance/period-lock', { schema: schemas.state, preValidation: accessFirst('view') }, async (request) =>
    successResponse(await service.state(sessionOf(request, 'workspace:data:read').scope), request.id));
  app.post('/api/finance/period-lock/preview', { schema: schemas.preview, attachValidation: true, preValidation: previewAccess }, async (request) => {
    const { scope } = sessionOf(request, 'workspace:data:read');
    const body = previewBody.parse(request.body ?? {});
    return successResponse({ preview: await service.preview(scope, body.action, body.closedThrough) }, request.id);
  });
  app.post('/api/finance/period-lock/close', { schema: schemas.close, attachValidation: true, preValidation: accessFirst('edit') }, async (request, reply) =>
    changed(request, reply, 'fechar', closeBody.parse(request.body ?? {})));
  app.post('/api/finance/period-lock/reopen', { schema: schemas.reopen, attachValidation: true, preValidation: accessFirst('approve') }, async (request, reply) =>
    changed(request, reply, 'reabrir', reopenBody.parse(request.body ?? {})));
  app.get('/api/finance/late-facts', { schema: schemas.lateFacts, preValidation: accessFirst('view') }, async (request) => {
    const { scope, actorId } = sessionOf(request, 'workspace:data:read');
    const filter = lateFactsQuery.parse(request.query ?? {});
    return successResponse({ ...(await service.lateFacts(scope, await viewsOf(request, actorId), filter)), page: filter.page, pageSize: filter.pageSize }, request.id);
  });
  app.post('/api/finance/late-facts/:id/resolve', { schema: schemas.resolve, attachValidation: true, preValidation: accessFirst('edit') }, async (request) => {
    const context = contextOf(request);
    const { id } = idParams.parse(request.params ?? {});
    const { note } = resolveBody.parse(request.body ?? {});
    return successResponse({ lateFact: await service.resolveLateFact(context, await viewsOf(request, context.actorId), id, note) }, request.id);
  });
}
