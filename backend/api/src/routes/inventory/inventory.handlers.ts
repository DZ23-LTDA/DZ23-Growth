import { canViewAllOf, requireAccess } from '../../access-control/require-access.js';
import { successResponse } from '../../core/responses.js';
import { PosError } from '../../pos/index.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { inventoryCompanyQuerySchema, inventoryMovementBodySchema } from './inventory.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

export async function handleListInventoryMovements(request: FastifyRequest, app: FastifyInstance) {
  const query = inventoryCompanyQuerySchema.parse(request.query);
  const scope = resolveScope(request, query.companyId, 'workspace:data:read');
  // F1-FIX13: o perfil de acesso decide antes do módulo e do banco (sem `inventory.view`: 403).
  const access = await requireAccess(request, { resource: 'inventory', action: 'view' });
  await app.workspaceModuleAccess.assertEnabled(scope, 'inventory');
  // Movimento não tem dono: com "só os seus" no estoque, nenhum (falha fechada, como no PDV).
  if (!(await canViewAllOf(request, 'inventory'))) return successResponse([], request.id);
  const unitScope = await resolveInventoryUnitScope(request, app, scope, query.businessUnitId, 'workspace:data:read', access.isOwner === true);
  return successResponse(await app.inventoryStock.listMovements({
    ...scope,
    ...(query.productId ? { productId: query.productId } : {}),
    ...unitScope,
  }), request.id);
}

export async function handleCreateInventoryMovement(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const query = inventoryCompanyQuerySchema.pick({ companyId: true, businessUnitId: true }).parse(request.query);
  const scope = resolveScope(request, query.companyId, 'workspace:data:write');
  // F1-FIX13: sem `inventory.create`, 403 antes de validar o corpo ou tocar o saldo.
  const access = await requireAccess(request, { resource: 'inventory', action: 'create' });
  const owner = access.isOwner === true;
  const body = inventoryMovementBodySchema.parse(request.body);
  const requestedBusinessUnitId = body.businessUnitId ?? query.businessUnitId;
  if (body.businessUnitId && query.businessUnitId && body.businessUnitId !== query.businessUnitId) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_MISMATCH', 'A unidade informada é inconsistente.', 400);
  }
  const businessUnitId = await resolveInventoryWriteUnit(request, app, scope, requestedBusinessUnitId, owner);
  // FIX-F5-O3b (B9): o DONO grava em qualquer unidade da empresa (como nas rotas novas do estoque), mesmo sem vínculo de unidade.
  if (businessUnitId && !owner) {
    requirePermission(request, 'workspace:data:write', { ...scope, businessUnitId, scope: 'company' });
  }
  return successResponse(await app.inventoryStock.recordManualMovement({
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    productId: body.productId,
    type: body.type,
    quantity: body.quantity,
    ...(body.reason ? { reason: body.reason } : {}),
    actorId: actor.id,
    idempotencyKey: readIdempotencyKey(request),
  }), request.id);
}

async function resolveInventoryUnitScope(
  request: FastifyRequest,
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  requestedBusinessUnitId: string | undefined,
  permission: 'workspace:data:read' | 'workspace:data:write',
  owner: boolean,
): Promise<{ businessUnitIds?: string[]; includeLegacy?: boolean; allUnits?: true }> {
  // FIX-F5-O3b (B9): o DONO vê todas as unidades (como nas rotas novas do estoque), mesmo sem linha de vínculo de unidade:
  // sem unidade pedida, todos os movimentos da empresa; com unidade pedida, os dela. Quem não é dono continua como antes.
  if (owner) {
    if (!requestedBusinessUnitId) return { allUnits: true };
    await assertOwnerUnitOfCompany(app, scope, requestedBusinessUnitId);
    return { businessUnitIds: [requestedBusinessUnitId] };
  }
  const ids = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();
  if (requestedBusinessUnitId) {
    requirePermission(request, permission, {
      tenantId: scope.tenantId,
      companyId: scope.companyId,
      businessUnitId: requestedBusinessUnitId,
      scope: 'company',
    });
    return { businessUnitIds: [requestedBusinessUnitId] };
  }
  if (ids.length > 0) return { businessUnitIds: ids };
  return await app.inventoryStock.hasBusinessUnits(scope) ? { businessUnitIds: [] } : { includeLegacy: true };
}

async function resolveInventoryWriteUnit(
  request: FastifyRequest,
  app: FastifyInstance,
  scope: { tenantId: string; companyId: string },
  requestedBusinessUnitId: string | undefined,
  owner: boolean,
): Promise<string | undefined> {
  if (requestedBusinessUnitId) {
    if (owner) await assertOwnerUnitOfCompany(app, scope, requestedBusinessUnitId);
    return requestedBusinessUnitId;
  }
  const ids = [...new Set(request.authContext?.businessUnitIds ?? [])];
  if (ids.length === 1) return ids[0];
  // FIX-F5-O3b (B9): o dono alcança todas as unidades — com unidades na empresa, ele escolhe uma (400), nunca "sem acesso" (403).
  if (ids.length > 1 || (owner && await app.inventoryStock.hasBusinessUnits(scope))) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_REQUIRED', 'Selecione a unidade para movimentar o estoque.', 400);
  }
  if (await app.inventoryStock.hasBusinessUnits(scope)) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_FORBIDDEN', 'Você não possui acesso a uma unidade de estoque.', 403);
  }
  return undefined;
}

/**
 * FIX-F5-O3c (B3): o dono não passa pelo vínculo de unidade (B9), então a unidade pedida é conferida aqui, ANTES de tocar o
 * estoque: de outra empresa ou inexistente → 404 igual nos dois casos (antes caía em 409 "depósito padrão" e podia tentar
 * criar depósito para a unidade). Quem não é dono já é barrado pelo vínculo (403).
 */
async function assertOwnerUnitOfCompany(app: FastifyInstance, scope: { tenantId: string; companyId: string }, businessUnitId: string): Promise<void> {
  if (!(await app.inventoryStock.businessUnitExists(scope, businessUnitId))) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_NOT_FOUND', 'Unidade não encontrada nesta empresa. Escolha uma unidade da lista e tente de novo.', 404);
  }
}

function resolveScope(
  request: FastifyRequest,
  companyId: string | undefined,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const scope = resolveWorkspaceRecordScope(request.membershipContext, companyId);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return scope;
}

function readIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (!value || value.trim().length < 8 || value.length > 200) {
    throw new PosError('INVENTORY_IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required.', 400);
  }
  return value.trim();
}
