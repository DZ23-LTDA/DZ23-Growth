import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../../access-control/require-access.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { successResponse } from '../../core/responses.js';
import { CrmApiError } from '../../crm/crm.types.js';
import { canApproveSales, decideSalesRecord, salesListScope } from '../../sales/sales-access.js';
import { salesCostVisible, salesDocumentForViewer } from '../../sales/sales-cost-visibility.js';
import { salesDocumentNotFound } from '../../sales/sales.service.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  companyQuerySchema,
  createOpportunityBodySchema,
  createPipelineBodySchema,
  createStageBodySchema,
  idParamsSchema,
  listOpportunitiesQuerySchema,
  loseOpportunityBodySchema,
  moveOpportunityBodySchema,
  quoteOpportunityBodySchema,
  reorderStagesBodySchema,
  updateOpportunityBodySchema,
  updatePipelineBodySchema,
  updateStageBodySchema,
} from './crm.schemas.js';
import { assertRecordDecision } from '../../access-control/record-access.js';
import { reachWithOwnRecord } from '../../parties/own-record-party.js';
import { partyReach } from '../../parties/party-reach.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, AccessResource, EffectiveAccess } from '../../access-control/access.types.js';
import type { DatabaseService } from '../../database/index.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { CrmContext, CrmOpportunityUpdate, CrmService } from '../../crm/crm.service.js';
import type { CrmScope } from '../../crm/crm.types.js';
import type { SalesContext, SalesItemCommand } from '../../sales/sales.service.js';

/**
 * F2-C7: tratadores das rotas do funil. Ordem (padrão de rota F2): sessão → empresa da sessão →
 * RBAC (workspace:data:read|write) → perfil (no `preValidation`, antes do corpo) → zod → serviço
 * numa transação → auditoria na transação → resposta. Oportunidade no recurso `sales`: "só os seus"
 * filtra lista e total; ler a de outro dono responde 404; mexer nela, 403 ACCESS_OWN_ONLY.
 */
export type CrmRouteDependencies = {
  service: CrmService<unknown>;
  /** Trilha da app; sem ela nenhuma escrita acontece (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
  /** Banco para o passo que continua um registro da pessoa (`reachWithOwnRecord`); ausente no app em memória. */
  database?: Pick<DatabaseService, 'withTenantCompanyScope'>;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): CrmScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e a ação no recurso, antes do corpo (perfil vazio: 403 sempre). */
export function crmAccessFirst(resource: Extract<AccessResource, 'sales' | 'settings'>, action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource, action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

type Prepared = { scope: CrmScope; actorId: string; access: EffectiveAccess; context: CrmContext };

async function prepare(request: FastifyRequest, dependencies: CrmRouteDependencies, permission: DataPermission): Promise<Prepared> {
  const scope = sessionScope(request, permission);
  const actorId = requireAuthentication(request).id;
  const access = await effectiveAccess(request);
  const sink = dependencies.audit;
  const audit: CrmContext['audit'] = async (event, transaction) => {
    if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
    await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
  };
  const sales: SalesContext = {
    scope,
    actorId,
    canApprove: canApproveSales(actorId, access),
    audit,
    authorize: (ownerId, action) => {
      assertRecordDecision({
        decision: decideSalesRecord(actorId, access, ownerId, action),
        target: { resource: 'sales', action },
        visible: () => action === 'create' || decideSalesRecord(actorId, access, ownerId, 'view').allowed,
        notFound: salesDocumentNotFound,
      });
    },
  };
  const context: CrmContext = {
    scope,
    actorId,
    audit,
    reachesParty: partyReach(actorId, access, scope),
    sales,
    authorize: (ownerId, action, destination = false) => {
      assertRecordDecision({
        decision: decideAccess(actorId, access, { resource: 'sales', action, record: { ownerId } }),
        target: { resource: 'sales', action },
        // Criar e passar a oportunidade a alguém não são pedidos sobre um registro alheio: a recusa diz o motivo.
        visible: () => destination || action === 'create' || decideAccess(actorId, access, { resource: 'sales', action: 'view', record: { ownerId } }).allowed,
        notFound: () => new CrmApiError('OPPORTUNITY_NOT_FOUND'),
      });
    },
  };
  return { scope, actorId, access, context };
}

function idOf(request: FastifyRequest): string {
  companyQuerySchema.parse(queryObject(request));
  return idParamsSchema.parse(request.params).id;
}

function noQuery(request: FastifyRequest): void {
  companyQuerySchema.parse(queryObject(request));
}

/* ----------------------------------------- Funis -------------------------------------------- */

export async function handleListPipelines(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:read');
  noQuery(request);
  const items = await dependencies.service.listPipelines(context);
  return successResponse({ items }, request.id);
}

export async function handleCreatePipeline(request: FastifyRequest, reply: FastifyReply, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  noQuery(request);
  const body = createPipelineBodySchema.parse(request.body);
  const created = await dependencies.service.createPipeline(context, {
    name: body.name,
    ...(body.stages ? { stages: body.stages.map((stage) => exact(stage)) } : {}),
  });
  return reply.status(201).send(successResponse(created, request.id));
}

export async function handleUpdatePipeline(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(updatePipelineBodySchema.parse(request.body ?? {}));
  return successResponse(await dependencies.service.updatePipeline(context, id, body), request.id);
}

export async function handleDeletePipeline(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  await dependencies.service.deletePipeline(context, id);
  return successResponse({ deleted: true }, request.id);
}

export async function handleReorderStages(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = reorderStagesBodySchema.parse(request.body);
  return successResponse(await dependencies.service.reorderStages(context, id, body.positions), request.id);
}

/* ----------------------------------------- Etapas ------------------------------------------- */

export async function handleCreateStage(request: FastifyRequest, reply: FastifyReply, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  noQuery(request);
  const body = exact(createStageBodySchema.parse(request.body));
  return reply.status(201).send(successResponse(await dependencies.service.createStage(context, body), request.id));
}

export async function handleUpdateStage(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(updateStageBodySchema.parse(request.body ?? {}));
  return successResponse(await dependencies.service.updateStage(context, id, body), request.id);
}

export async function handleDeleteStage(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  await dependencies.service.deleteStage(context, id);
  return successResponse({ deleted: true }, request.id);
}

/* ------------------------------------- Oportunidades ---------------------------------------- */

export async function handleListOpportunities(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { actorId, access, context } = await prepare(request, dependencies, 'workspace:data:read');
  const query = listOpportunitiesQuerySchema.parse(queryObject(request));
  const reach = salesListScope(actorId, access);
  if (reach.mode === 'denied') throw new AccessDeniedError(reach.code, accessDeniedMessage(reach.code, reach.target));
  const result = await dependencies.service.listOpportunities(context, {
    ...(query.pipelineId !== undefined ? { pipelineId: query.pipelineId } : {}),
    ...(query.stageId !== undefined ? { stageId: query.stageId } : {}),
    ...(query.salespersonId !== undefined ? { salespersonId: query.salespersonId } : {}),
    ...(query.partyId !== undefined ? { partyId: query.partyId } : {}),
    ...(query.status !== undefined ? { status: query.status } : {}),
    ...(query.q !== undefined && query.q.trim() !== '' ? { search: query.q } : {}),
    ...(reach.mode === 'own' ? { ownerIds: [reach.ownerId] } : {}),
    page: query.page,
    pageSize: query.pageSize,
  });
  return successResponse({ items: result.items, total: result.total, page: query.page, pageSize: query.pageSize }, request.id);
}

export async function handleGetOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:read');
  const id = idOf(request);
  return successResponse(await dependencies.service.getOpportunity(context, id), request.id);
}

export async function handleCreateOpportunity(request: FastifyRequest, reply: FastifyReply, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  noQuery(request);
  const body = exact(createOpportunityBodySchema.parse(request.body));
  // O agendamento da pessoa vira oportunidade com o cliente que já está nele.
  const reachesParty = context.reachesParty && await reachWithOwnRecord(dependencies.database, context.reachesParty,
    { from: 'agendamento', scope: context.scope, actorId: context.actorId, partyId: body.partyId });
  return reply.status(201).send(successResponse(await dependencies.service.createOpportunity({ ...context, ...(reachesParty ? { reachesParty } : {}) }, body), request.id));
}

export async function handleUpdateOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(updateOpportunityBodySchema.parse(request.body ?? {})) as CrmOpportunityUpdate;
  return successResponse(await dependencies.service.updateOpportunity(context, id, body), request.id);
}

export async function handleDeleteOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  await dependencies.service.deleteOpportunity(context, id);
  return successResponse({ deleted: true }, request.id);
}

export async function handleMoveOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(moveOpportunityBodySchema.parse(request.body));
  return successResponse(await dependencies.service.moveOpportunity(context, id, body), request.id);
}

export async function handleQuoteOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context, access } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = quoteOpportunityBodySchema.parse(request.body);
  const result = await dependencies.service.createQuote(context, id, {
    idempotencyKey: body.idempotencyKey,
    items: body.items.map((item) => exact(item) as SalesItemCommand),
    ...(body.priceListId !== undefined ? { priceListId: body.priceListId } : {}),
    ...(body.validUntil !== undefined ? { validUntil: body.validUntil } : {}),
    ...(body.notes !== undefined ? { notes: body.notes } : {}),
  });
  // FIX-O10A (M-02): o orçamento é documento de venda — custo do catálogo nos itens só para quem vê custo.
  return successResponse({ ...result, quote: salesDocumentForViewer(result.quote, salesCostVisible(access)) }, request.id);
}

export async function handleWinOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  return successResponse(await dependencies.service.win(context, id), request.id);
}

export async function handleLoseOpportunity(request: FastifyRequest, dependencies: CrmRouteDependencies) {
  const { context } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = loseOpportunityBodySchema.parse(request.body ?? {});
  return successResponse(await dependencies.service.lose(context, id, body.reason === undefined ? {} : { reason: body.reason }), request.id);
}

/** O zod devolve `campo?: T | undefined`; o domínio usa opcional exato (campo ausente ≠ undefined). */
type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };

function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}
