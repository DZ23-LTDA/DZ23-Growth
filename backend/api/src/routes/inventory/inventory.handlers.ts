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
  await requireAccess(request, { resource: 'inventory', action: 'view' });
  await app.workspaceModuleAccess.assertEnabled(scope, 'inventory');
  // Movimento não tem dono: com "só os seus" no estoque, nenhum (falha fechada, como no PDV).
  if (!(await canViewAllOf(request, 'inventory'))) return successResponse([], request.id);
  const unitScope = await resolveInventoryUnitScope(request, app, scope, query.businessUnitId, 'workspace:data:read');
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
  await requireAccess(request, { resource: 'inventory', action: 'create' });
  const body = inventoryMovementBodySchema.parse(request.body);
  const requestedBusinessUnitId = body.businessUnitId ?? query.businessUnitId;
  if (body.businessUnitId && query.businessUnitId && body.businessUnitId !== query.businessUnitId) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_MISMATCH', 'A unidade informada é inconsistente.', 400);
  }
  const businessUnitId = await resolveInventoryWriteUnit(request, app, scope, requestedBusinessUnitId);
  if (businessUnitId) {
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
): Promise<{ businessUnitIds?: string[]; includeLegacy?: boolean }> {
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
): Promise<string | undefined> {
  if (requestedBusinessUnitId) return requestedBusinessUnitId;
  const ids = [...new Set(request.authContext?.businessUnitIds ?? [])];
  if (ids.length === 1) return ids[0];
  if (ids.length > 1) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_REQUIRED', 'Selecione a unidade para movimentar o estoque.', 400);
  }
  if (await app.inventoryStock.hasBusinessUnits(scope)) {
    throw new PosError('INVENTORY_BUSINESS_UNIT_FORBIDDEN', 'Você não possui acesso a uma unidade de estoque.', 403);
  }
  return undefined;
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
