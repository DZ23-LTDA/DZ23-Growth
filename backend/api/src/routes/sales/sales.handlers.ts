import { AccessDeniedError, accessDeniedMessage, requireAccess } from '../../access-control/require-access.js';
import { AuditWriteError, recordAuditMaybeInForeignTransaction } from '../../audit-trail/audit-writer.js';
import { successResponse } from '../../core/responses.js';
import { canApproveSales, decideSalesRecord, salesFinanceScopes, salesListScope } from '../../sales/sales-access.js';
import { salesCostVisible, salesDocumentForViewer } from '../../sales/sales-cost-visibility.js';
import { salesDocumentNotFound } from '../../sales/sales.service.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  cancelSalesDocumentBodySchema,
  companyQuerySchema,
  convertSalesDocumentBodySchema,
  createSalesDocumentBodySchema,
  duplicateSalesDocumentBodySchema,
  invoiceSalesOrderBodySchema,
  listSalesDocumentsQuerySchema,
  quoteStatusBodySchema,
  salesDocumentIdParamsSchema,
  updateSalesDocumentBodySchema,
} from './sales.schemas.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction, EffectiveAccess } from '../../access-control/access.types.js';
import type { AuditSink } from '../../audit-trail/index.js';
import type { SalesDocument, SalesDocumentStatus } from '../../../../shared/src/sales.js';
import type { SalesContext, SalesPatchCommand, SalesService } from '../../sales/sales.service.js';
import type { SalesScope } from '../../sales/sales.types.js';

/**
 * F2-C4: tratadores das rotas de vendas. Ordem (padrão de rota F2): sessão → empresa da sessão →
 * RBAC (workspace:data:read|write) → perfil (`sales.<ação>`, no `preValidation`, antes do corpo) →
 * zod → serviço numa transação → auditoria na transação → resposta. "Só os seus": documento de
 * outro dono responde 404 (não revela que existe); quem vê mas não pode mexer recebe 403.
 */
export type SalesRouteDependencies = {
  service: SalesService<unknown>;
  /** Trilha da app; sem ela nenhuma escrita acontece (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

type DataPermission = 'workspace:data:read' | 'workspace:data:write';

function queryObject(request: FastifyRequest): Record<string, unknown> {
  return typeof request.query === 'object' && request.query !== null ? request.query as Record<string, unknown> : {};
}

/** Empresa ATIVA da sessão (`?companyId` de outra: 403) + RBAC grosso. */
function sessionScope(request: FastifyRequest, permission: DataPermission): SalesScope {
  requireAuthentication(request);
  const requested = queryObject(request).companyId;
  const companyId = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined;
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

/** `preValidation`: sessão, empresa, RBAC e a ação em `sales`, antes do corpo (perfil vazio: 403 sempre). */
export function salesAccessFirst(action: AccessAction) {
  const permission: DataPermission = action === 'view' ? 'workspace:data:read' : 'workspace:data:write';
  return async (request: FastifyRequest): Promise<void> => {
    sessionScope(request, permission);
    await requireAccess(request, { resource: 'sales', action });
  };
}

async function effectiveAccess(request: FastifyRequest): Promise<EffectiveAccess> {
  const service = request.server.access;
  if (!service) throw new Error('ACCESS_SERVICE_NOT_REGISTERED');
  return service.forRequest(request);
}

function actorIdOf(request: FastifyRequest): string {
  return requireAuthentication(request).id;
}

function context(request: FastifyRequest, dependencies: SalesRouteDependencies, scope: SalesScope, actorId: string, access: EffectiveAccess): SalesContext {
  const sink = dependencies.audit;
  return {
    scope,
    actorId,
    canApprove: canApproveSales(actorId, access),
    financeScopes: salesFinanceScopes(access),
    audit: async (event, transaction) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await recordAuditMaybeInForeignTransaction(sink, request, event, transaction);
    },
    authorize: (ownerId, action) => {
      const decision = decideSalesRecord(actorId, access, ownerId, action);
      if (decision.allowed) return;
      // Quem não vê o documento não fica sabendo que ele existe.
      if (action !== 'create' && !decideSalesRecord(actorId, access, ownerId, 'view').allowed) throw salesDocumentNotFound();
      throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'sales', action }));
    },
  };
}

/** O documento gravado, se quem pede pode vê-lo; senão 404 (inexistente e de outro dono respondem igual). */
async function visibleDocument(dependencies: SalesRouteDependencies, scope: SalesScope, id: string, actorId: string, access: EffectiveAccess): Promise<SalesDocument> {
  const doc = await dependencies.service.get(scope, id);
  if (!doc || !decideSalesRecord(actorId, access, doc.ownerId, 'view').allowed) throw salesDocumentNotFound();
  return doc;
}

type Prepared = { scope: SalesScope; actorId: string; access: EffectiveAccess; salesContext: SalesContext; costVisible: boolean };

async function prepare(request: FastifyRequest, dependencies: SalesRouteDependencies, permission: DataPermission): Promise<Prepared> {
  const scope = sessionScope(request, permission);
  const actorId = actorIdOf(request);
  const access = await effectiveAccess(request);
  // FIX-O10A (M-02): custo do catálogo nos itens só para quem vê custo (mesma regra das rotas do catálogo, F5-J2D).
  return { scope, actorId, access, salesContext: context(request, dependencies, scope, actorId, access), costVisible: salesCostVisible(access) };
}

function idOf(request: FastifyRequest): string {
  companyQuerySchema.parse(queryObject(request));
  return salesDocumentIdParamsSchema.parse(request.params).id;
}

export async function handleListSalesDocuments(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, costVisible } = await prepare(request, dependencies, 'workspace:data:read');
  const query = listSalesDocumentsQuerySchema.parse(queryObject(request));
  const reach = salesListScope(actorId, access);
  if (reach.mode === 'denied') throw new AccessDeniedError(reach.code, accessDeniedMessage(reach.code, reach.target));
  const result = await dependencies.service.list(scope, {
    ...(query.kind !== undefined ? { kind: query.kind } : {}),
    ...(query.status !== undefined ? { status: query.status as SalesDocumentStatus[] } : {}),
    ...(query.partyId !== undefined ? { partyId: query.partyId } : {}),
    ...(query.salespersonId !== undefined ? { salespersonId: query.salespersonId } : {}),
    ...(query.from !== undefined ? { issuedFrom: query.from } : {}),
    ...(query.to !== undefined ? { issuedTo: query.to } : {}),
    ...(query.q !== undefined && query.q !== '' ? { search: query.q } : {}),
    ...(reach.mode === 'own' ? { ownerIds: [reach.ownerId] } : {}),
    page: query.page,
    pageSize: query.pageSize,
  });
  return successResponse({ items: result.items.map((doc) => salesDocumentForViewer(doc, costVisible)), total: result.total, page: query.page, pageSize: query.pageSize }, request.id);
}

export async function handleGetSalesDocument(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, costVisible } = await prepare(request, dependencies, 'workspace:data:read');
  const id = idOf(request);
  const doc = await visibleDocument(dependencies, scope, id, actorId, access);
  const receivables = await dependencies.service.receivablesFor(scope, doc);
  return successResponse({ ...salesDocumentForViewer(doc, costVisible), receivables }, request.id);
}

/** Cria e devolve o documento. A tela responde 201 com ele; a API v1 (F7-C2) usa o mesmo caminho. */
export async function createSalesDocumentRecord(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  companyQuerySchema.parse(queryObject(request));
  const body = exact(createSalesDocumentBodySchema.parse(request.body));
  const created = await dependencies.service.create(salesContext, { ...body, items: body.items.map(exact) });
  return successResponse(salesDocumentForViewer(created, costVisible), request.id);
}

export async function handleCreateSalesDocument(request: FastifyRequest, reply: FastifyReply, dependencies: SalesRouteDependencies) {
  return reply.status(201).send(await createSalesDocumentRecord(request, dependencies));
}

export async function handleUpdateSalesDocument(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(updateSalesDocumentBodySchema.parse(request.body));
  await visibleDocument(dependencies, scope, id, actorId, access);
  const patch = (body.items === undefined ? body : { ...body, items: body.items.map(exact) }) as SalesPatchCommand;
  const updated = await dependencies.service.update(salesContext, id, patch);
  return successResponse(salesDocumentForViewer(updated, costVisible), request.id);
}

export async function handleConvertSalesDocument(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(convertSalesDocumentBodySchema.parse(request.body));
  await visibleDocument(dependencies, scope, id, actorId, access);
  const converted = await dependencies.service.convert(salesContext, id, body);
  return successResponse(salesDocumentForViewer(converted, costVisible), request.id);
}

export async function handleInvoiceSalesOrder(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(invoiceSalesOrderBodySchema.parse(request.body));
  await visibleDocument(dependencies, scope, id, actorId, access);
  const sale = await dependencies.service.invoiceOrder(salesContext, id, body);
  return successResponse(salesDocumentForViewer(sale, costVisible), request.id);
}

export async function handleQuoteStatus(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = quoteStatusBodySchema.parse(request.body);
  await visibleDocument(dependencies, scope, id, actorId, access);
  const updated = await dependencies.service.setQuoteStatus(salesContext, id, body.status, body.reason, body.version);
  return successResponse(salesDocumentForViewer(updated, costVisible), request.id);
}

export async function handleCancelSalesDocument(request: FastifyRequest, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = cancelSalesDocumentBodySchema.parse(request.body);
  await visibleDocument(dependencies, scope, id, actorId, access);
  const cancelled = await dependencies.service.cancel(salesContext, id, body);
  return successResponse(salesDocumentForViewer(cancelled, costVisible), request.id);
}

export async function handleDuplicateSalesDocument(request: FastifyRequest, reply: FastifyReply, dependencies: SalesRouteDependencies) {
  const { scope, actorId, access, salesContext, costVisible } = await prepare(request, dependencies, 'workspace:data:write');
  const id = idOf(request);
  const body = exact(duplicateSalesDocumentBodySchema.parse(request.body ?? {}));
  await visibleDocument(dependencies, scope, id, actorId, access);
  const created = await dependencies.service.duplicate(salesContext, id, body);
  return reply.status(201).send(successResponse(salesDocumentForViewer(created, costVisible), request.id));
}

/** O zod devolve `campo?: T | undefined`; o domínio usa opcional exato (campo ausente ≠ undefined). */
type Exact<T> = { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> }
  & { [K in keyof T as undefined extends T[K] ? never : K]: T[K] };

function exact<T extends object>(value: T): Exact<T> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as Exact<T>;
}
