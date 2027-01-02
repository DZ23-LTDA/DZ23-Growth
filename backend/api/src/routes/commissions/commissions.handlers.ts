import { decideAccess } from '../../access-control/access-policy.js';
import { requireAccess } from '../../access-control/require-access.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { CommissionError } from '../../commissions/index.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  cancelPayoutBodySchema,
  commissionSummaryQuerySchema,
  companyQuerySchema,
  createPayoutBodySchema,
  listCommissionsQuerySchema,
  payoutIdParamsSchema,
} from './commissions.schemas.js';
import { requireRecordAccess } from '../../access-control/record-access.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { CommissionScope, CommissionWriteContext, CommissionsService } from '../../commissions/index.js';

/**
 * F2-C6: tratadores das rotas de comissões. Ordem (padrão de rota F2): sessão → empresa da sessão
 * → RBAC (workspace:data:read|write) → perfil de acesso (`commissionsAccessFirst`, no
 * `preValidation`, antes do corpo) → zod → serviço numa transação → auditoria na transação →
 * resposta.
 */
export type CommissionsRouteDependencies = {
  service: CommissionsService<unknown>;
  /** Trilha da app; sem ela nenhum pagamento acontece (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): CommissionScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { tenantId: scope.tenantId, companyId: scope.companyId };
}

/** `preValidation`: sessão, empresa, RBAC e a ação em `commissions`, antes de ler o corpo. */
export function commissionsAccessFirst(action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'commissions', action });
  };
}

/**
 * "Só as suas": sem concessão de `view` livre (só `ownOnly`), lista e resumo saem filtrados pelo
 * dono da comissão. Dono do perfil e concessão sem "só os seus" veem todas.
 */
export function commissionOwnerFilter(actorId: string, access: EffectiveAccess): readonly string[] | undefined {
  if (access.isOwner === true) return undefined;
  if (!decideAccess(actorId, access, { resource: 'commissions', action: 'view' }).allowed) return [];
  const free = access.grants.some((grant) => grant.resource === 'commissions' && grant.actions.includes('view') && grant.ownOnly !== true);
  return free ? undefined : [actorId];
}

async function ownerFilter(request: FastifyRequest): Promise<readonly string[] | undefined> {
  const access = await requireAccess(request, { resource: 'commissions', action: 'view' });
  return commissionOwnerFilter(requireAuthentication(request).id, access);
}

function assertPeriod(from: string | undefined, to: string | undefined): void {
  if (from !== undefined && to !== undefined && to < from) throw new CommissionError('COMMISSION_PERIOD_INVALID');
}

function writeContext(request: FastifyRequest, dependencies: CommissionsRouteDependencies, scope: CommissionScope): CommissionWriteContext {
  const sink = dependencies.audit;
  return {
    scope,
    actorId: requireAuthentication(request).id,
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    // F2-FIX1 (achado 2): `commissions.approve` com "só os seus" paga/cancela só o pagamento do
    // próprio vendedor (dono = usuário do vendedor). Decidido na transação, com o vendedor travado.
    authorize: async (ownerUserId, notFound) => {
      await requireRecordAccess(request, { resource: 'commissions', action: 'approve', record: ownerUserId === undefined ? {} : { ownerId: ownerUserId } }, notFound);
    },
  };
}

export async function handleListCommissions(request: FastifyRequest, dependencies: CommissionsRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:read');
  const query = listCommissionsQuerySchema.parse(queryObject(request));
  assertPeriod(query.from, query.to);
  const ownerIds = await ownerFilter(request);
  const result = await dependencies.service.list(scope, {
    ...(query.salespersonId !== undefined ? { salespersonId: query.salespersonId } : {}),
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(ownerIds !== undefined ? { ownerIds } : {}),
    page: query.page,
    pageSize: query.pageSize,
  });
  return successResponse({ items: result.items, total: result.total, page: query.page, pageSize: query.pageSize }, request.id);
}

export async function handleCommissionSummary(request: FastifyRequest, dependencies: CommissionsRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:read');
  const query = commissionSummaryQuerySchema.parse(queryObject(request));
  assertPeriod(query.from, query.to);
  const ownerIds = await ownerFilter(request);
  const summary = await dependencies.service.summary(scope, {
    ...(query.from !== undefined ? { from: query.from } : {}),
    ...(query.to !== undefined ? { to: query.to } : {}),
    ...(ownerIds !== undefined ? { ownerIds } : {}),
  });
  return successResponse({ ...summary, ...(query.from !== undefined ? { from: query.from } : {}), ...(query.to !== undefined ? { to: query.to } : {}) }, request.id);
}

export async function handleCreatePayout(request: FastifyRequest, reply: FastifyReply, dependencies: CommissionsRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  companyQuerySchema.parse(queryObject(request));
  await requireAccess(request, { resource: 'commissions', action: 'approve' });
  const body = createPayoutBodySchema.parse(request.body);
  const { payout } = await dependencies.service.createPayout(writeContext(request, dependencies, scope), body);
  return reply.status(201).send(successResponse({ payout }, request.id));
}

export async function handleCancelPayout(request: FastifyRequest, dependencies: CommissionsRouteDependencies) {
  const scope = sessionScope(request, 'workspace:data:write');
  companyQuerySchema.parse(queryObject(request));
  await requireAccess(request, { resource: 'commissions', action: 'approve' });
  const { id } = payoutIdParamsSchema.parse(request.params);
  const body = cancelPayoutBodySchema.parse(request.body ?? {});
  // Id fora do formato responde como o inexistente (não revela nada antes do banco).
  if (!UUID_PATTERN.test(id)) throw new CommissionError('COMMISSION_PAYOUT_NOT_FOUND');
  const payout = await dependencies.service.cancelPayout(writeContext(request, dependencies, scope), id, body.reason !== undefined ? { reason: body.reason } : {});
  return successResponse({ payout }, request.id);
}
