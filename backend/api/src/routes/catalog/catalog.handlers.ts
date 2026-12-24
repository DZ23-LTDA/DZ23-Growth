import { AccessDeniedError, accessDeniedMessage, canViewAllOf, requireAccess } from '../../access-control/require-access.js';
import { AuditWriteError, auditHook } from '../../audit-trail/audit-writer.js';
import { CatalogError } from '../../catalog/catalog.errors.js';
import { canViewCatalogCost, withoutCatalogCost } from '../../inventory/ledger/cost-visibility.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/workspace-records.validation.js';
import {
  applyPriceAdjustmentBodySchema,
  catalogCategoryBodySchema,
  catalogCategoryPatchSchema,
  catalogListQuerySchema,
  createCatalogItemBodySchema,
  duplicateCatalogItemBodySchema,
  updateCatalogItemBodySchema,
} from './catalog.schemas.js';
import { parsePriceAdjustmentRequest } from './price-adjustment.js';

import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessAction } from '../../access-control/access.types.js';
import type { AuditSink } from '../../audit-trail/audit-trail.service.js';
import type { CatalogBackend, CatalogContext, CatalogService } from '../../catalog/catalog.service.js';
import type { CatalogErrorCode } from '../../catalog/catalog.errors.js';
import type { CatalogItem, CatalogItemInput, CatalogItemPatch, CatalogScope } from '../../catalog/catalog.types.js';

/**
 * F2-B4: rotas `/api/catalog/*`. Ordem (padrão de rota da F2): sessão (401) → empresa ativa da
 * sessão → RBAC `workspace:data:read|write` → perfil de acesso em produtos (403 ACCESS_*) — tudo
 * no `preValidation`, antes de ler o corpo — → zod (400) → serviço numa transação da empresa com a
 * trilha na mesma transação → `successResponse`.
 */
export type CatalogRouteDependencies = {
  service: CatalogService<unknown>;
  backend: CatalogBackend<unknown>;
  /** Trilha da app; sem ela, escrita recusada (falha fechada: nada sem auditoria). */
  audit: AuditSink | undefined;
};

type Session = { scope: CatalogScope; actorId: string };

/** Barreira antes do corpo: sessão → empresa → RBAC → perfil (`products.<ação>`). */
export function catalogAccessFirst(action: AccessAction) {
  return async (request: FastifyRequest): Promise<void> => {
    sessionOf(request, action === 'view' ? 'workspace:data:read' : 'workspace:data:write');
    await requireAccess(request, { resource: 'products', action });
  };
}

function sessionOf(request: FastifyRequest, permission: 'workspace:data:read' | 'workspace:data:write'): Session {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

function contextOf(request: FastifyRequest, dependencies: CatalogRouteDependencies, session: Session): CatalogContext<unknown> {
  const sink = dependencies.audit;
  const hook = auditHook(request, sink);
  return {
    ...session,
    audit: async (events, tx) => {
      if (!sink) throw new AuditWriteError(new Error('trilha de auditoria não registrada'));
      await hook(events, dependencies.backend.auditTransaction(tx));
    },
  };
}

/** Confere o perfil contra o dono do item (perfil com "só os seus" em produtos). */
async function requireItemAccess(request: FastifyRequest, item: CatalogItem, action: AccessAction): Promise<void> {
  await requireAccess(request, { resource: 'products', action, record: { ownerId: item.ownerId, bankAccountId: null, costCenterId: null } });
}

/**
 * F5-J2D (triagem I2, R-F5-08): o custo cadastrado (`costPriceCents` do item e das variantes) só sai para quem pode ver custo
 * (`canViewCatalogCost`): dono, concessões da R-F5-08 ou `products.edit`. Quem só vê produtos (vendedor, operador de caixa,
 * técnico) recebe o item sem a chave. Erro ao ler o acesso: sem custo (falha fechada).
 */
async function catalogCostVisible(request: FastifyRequest): Promise<boolean> {
  try {
    return canViewCatalogCost(await request.server.access.forRequest(request));
  } catch (error) {
    // JUNCAO-O11 (TRIAGEM-J2BE T2): continua fechado (sem custo), mas deixa rastro — sem custo nem dado no log.
    request.log?.warn?.({ event: 'catalog_cost_visibility_failed', errorName: error instanceof Error ? error.name : typeof error }, 'custo oculto: acesso não lido');
    return false;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * F2-FIX7: quem vê o HISTÓRICO de um item (`GET /api/audit/records/catalog_items/:id`). As mesmas
 * barreiras de `GET /api/catalog/items/:id`: sessão, empresa da sessão, `workspace:data:read`,
 * `products.view` (senão 403) e, no item gravado, o dono ("só os seus" → 403 ACCESS_OWN_ONLY).
 * Item excluído (ou que nunca existiu): só quem vê TODOS os produtos; o resto, 404.
 */
export async function authorizeCatalogItemHistory(request: FastifyRequest, dependencies: CatalogRouteDependencies, rawId: string): Promise<CatalogScope & { resource: 'catalog_items'; id: string }> {
  const session = sessionOf(request, 'workspace:data:read');
  await requireAccess(request, { resource: 'products', action: 'view' });
  const id = rawId.trim().toLowerCase();
  const notFound = () => new CatalogHttpError('CATALOG_ITEM_NOT_FOUND', new CatalogError('CATALOG_ITEM_NOT_FOUND').message, 404);
  if (!UUID_PATTERN.test(id)) throw notFound();
  let item: CatalogItem | undefined;
  try {
    item = await dependencies.service.get(session.scope, id);
  } catch (error) {
    if (!(error instanceof CatalogError) || error.code !== 'CATALOG_ITEM_NOT_FOUND') throw error;
  }
  if (item) {
    await requireItemAccess(request, item, 'view');
  } else if (!(await canViewAllOf(request, 'products'))) {
    throw notFound();
  }
  return { ...session.scope, resource: 'catalog_items', id };
}

export async function handleListCatalogItems(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const query = catalogListQuerySchema.parse(request.query ?? {});
  // Quem só vê os seus itens (concessão "só os seus") recebe só os seus — inclusive no total.
  const ownOnly = !(await canViewAllOf(request, 'products'));
  return successResponse(await run(async () => {
    const result = await dependencies.service.list(session.scope, {
      ...(query.type ? { types: query.type } : {}),
      ...(query.q ? { search: query.q } : {}),
      ...(query.code?.trim() ? { code: query.code.trim() } : {}),
      ...(query.categoryId ? { categoryId: query.categoryId } : {}),
      ...(query.active === undefined ? {} : { active: query.active }),
      ...(ownOnly ? { ownerId: session.actorId } : {}),
      page: query.page,
      pageSize: query.pageSize,
    });
    const canViewCost = await catalogCostVisible(request);
    return { items: result.items.map((item) => withoutCatalogCost(item, canViewCost)), total: result.total, page: query.page, pageSize: query.pageSize };
  }), request.id);
}

export async function handleGetCatalogItem(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  const item = await run(() => dependencies.service.get(session.scope, idParam(request)));
  await requireItemAccess(request, item, 'view');
  const warnings = await run(() => dependencies.service.warningsFor(session.scope, item));
  return successResponse({ item: withoutCatalogCost(item, await catalogCostVisible(request)), warnings }, request.id);
}

/** Cria e devolve o item. A tela responde 201 com ele; a API v1 (F7-C2) usa o mesmo caminho. */
export async function createCatalogItemRecord(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const { idempotencyKey, ...body } = createCatalogItemBodySchema.parse(request.body);
  const result = await run(() => dependencies.service.create(contextOf(request, dependencies, session), body as CatalogItemInput, idempotencyKey), 'item');
  return successResponse({ item: withoutCatalogCost(result.item, await catalogCostVisible(request)), warnings: result.warnings }, request.id);
}

export async function handleCreateCatalogItem(request: FastifyRequest, reply: FastifyReply, dependencies: CatalogRouteDependencies) {
  return reply.status(201).send(await createCatalogItemRecord(request, dependencies));
}

export async function handleUpdateCatalogItem(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idParam(request);
  const current = await run(() => dependencies.service.get(session.scope, id));
  await requireItemAccess(request, current, 'edit');
  const patch = updateCatalogItemBodySchema.parse(request.body ?? {});
  // F2-FIX2: o dono é reconferido com o item travado, dentro da transação (dono trocado no meio → 403).
  const result = await run(() => dependencies.service.update(contextOf(request, dependencies, session), id, patch as CatalogItemPatch, (locked) => requireItemAccess(request, locked, 'edit')), 'item');
  // JUNCAO-O11 (TRIAGEM-J2BE T1): o mesmo corte de custo das outras respostas do item (defesa em profundidade: hoje quem edita vê
  // custo, mas a resposta não pode depender de as duas regras ficarem iguais para sempre).
  return successResponse({ ...result, item: withoutCatalogCost(result.item, await catalogCostVisible(request)) }, request.id);
}

export async function handleDeleteCatalogItem(request: FastifyRequest, reply: FastifyReply, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idParam(request);
  const current = await run(() => dependencies.service.get(session.scope, id));
  await requireItemAccess(request, current, 'delete');
  await run(() => dependencies.service.remove(contextOf(request, dependencies, session), id, (locked) => requireItemAccess(request, locked, 'delete')), 'item');
  return reply.status(204).send();
}

export async function handleDuplicateCatalogItem(request: FastifyRequest, reply: FastifyReply, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const id = idParam(request);
  const source = await run(() => dependencies.service.get(session.scope, id));
  await requireItemAccess(request, source, 'view');
  const body = duplicateCatalogItemBodySchema.parse(request.body ?? {});
  const result = await run(() => dependencies.service.duplicate(contextOf(request, dependencies, session), id, body.idempotencyKey), 'item');
  return reply.status(201).send(successResponse({ item: withoutCatalogCost(result.item, await catalogCostVisible(request)), warnings: result.warnings }, request.id));
}

export async function handleListCatalogCategories(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:read');
  return successResponse({ items: await run(() => dependencies.service.listCategories(session.scope)) }, request.id);
}

export async function handleCreateCatalogCategory(request: FastifyRequest, reply: FastifyReply, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const body = catalogCategoryBodySchema.parse(request.body);
  const category = await run(() => dependencies.service.createCategory(contextOf(request, dependencies, session), {
    name: body.name,
    ...(body.parentId ? { parentId: body.parentId } : {}),
  }), 'item');
  return reply.status(201).send(successResponse({ category }, request.id));
}

export async function handleUpdateCatalogCategory(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  const body = catalogCategoryPatchSchema.parse(request.body ?? {});
  const patch = { ...(body.name === undefined ? {} : { name: body.name }), ...(body.parentId === undefined ? {} : { parentId: body.parentId }) };
  const category = await run(() => dependencies.service.updateCategory(contextOf(request, dependencies, session), idParam(request), patch), 'category');
  return successResponse({ category }, request.id);
}

export async function handleDeleteCatalogCategory(request: FastifyRequest, reply: FastifyReply, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await run(() => dependencies.service.deleteCategory(contextOf(request, dependencies, session), idParam(request)), 'category');
  return reply.status(204).send();
}

/** Reajuste em lote mexe em itens de todo mundo: perfil com "só os seus" em produtos não reajusta. */
async function requireEditAll(request: FastifyRequest): Promise<void> {
  const access = await request.server.access.forRequest(request);
  if (access.isOwner) return;
  const grants = access.grants.filter((grant) => grant.resource === 'products' && grant.actions.includes('edit'));
  if (grants.length > 0 && grants.every((grant) => grant.ownOnly)) {
    throw new AccessDeniedError('ACCESS_OWN_ONLY', accessDeniedMessage('ACCESS_OWN_ONLY', { resource: 'products', action: 'edit' }));
  }
}

export async function handlePreviewPriceAdjustment(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await requireEditAll(request);
  const body = parsePriceAdjustmentRequest(request.body ?? {});
  return successResponse(await run(() => dependencies.service.previewPriceAdjustment(session, body)), request.id);
}

export async function handleApplyPriceAdjustment(request: FastifyRequest, dependencies: CatalogRouteDependencies) {
  const session = sessionOf(request, 'workspace:data:write');
  await requireEditAll(request);
  const body = applyPriceAdjustmentBodySchema.parse(request.body ?? {});
  return successResponse(await run(() => dependencies.service.applyPriceAdjustment(contextOf(request, dependencies, session), body)), request.id);
}

function idParam(request: FastifyRequest): string {
  const params = (request.params ?? {}) as { id?: unknown };
  return typeof params.id === 'string' ? params.id : '';
}

/** Erro do catálogo com status HTTP e `details` (issues campo a campo, campo do SKU repetido…). */
export class CatalogHttpError extends Error {
  readonly expose = true;

  constructor(readonly code: string, message: string, readonly statusCode: number, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'CatalogHttpError';
  }
}

const STATUS: Readonly<Record<CatalogErrorCode, number>> = {
  CATALOG_ITEM_INVALID: 422,
  CATALOG_ITEM_NOT_FOUND: 404,
  CATALOG_ITEM_IN_USE: 409,
  CATALOG_ITEM_ID_TAKEN: 409,
  SKU_DUPLICATE: 409,
  TYPE_IMMUTABLE: 422,
  VARIANT_NOT_FOUND: 422,
  VARIANT_IN_USE: 409,
  CATEGORY_INVALID: 422,
  CATEGORY_NOT_FOUND: 404,
  CATEGORY_DUPLICATE: 409,
  CATEGORY_IN_USE: 409,
  CATEGORY_CYCLE: 409,
  CATALOG_QUERY_INVALID: 400,
  CATALOG_SCOPE_REQUIRED: 403,
  LOT_CONTROL_STOCK_WITHOUT_LOT: 409,
  LOT_CONTROL_LOTS_WITH_STOCK: 409,
  EXPIRY_CONTROL_LOTS_WITHOUT_EXPIRY: 409,
};

/**
 * Traduz o erro de domínio para HTTP. Categoria inexistente citada no corpo de um ITEM é 422 (o
 * pedido está errado); na rota da própria categoria, 404.
 */
async function run<T>(work: () => Promise<T>, context: 'item' | 'category' = 'category'): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof CatalogError)) throw error;
    const status = error.code === 'CATEGORY_NOT_FOUND' && context === 'item' ? 422 : STATUS[error.code];
    const details: Record<string, unknown> = { ...(error.details ?? {}) };
    if (error.issues.length > 0) details.issues = error.issues;
    throw new CatalogHttpError(error.code, error.message, status, details);
  }
}
