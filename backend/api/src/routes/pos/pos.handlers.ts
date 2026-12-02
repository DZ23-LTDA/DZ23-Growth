import { canViewAllOf, requireAccess } from '../../access-control/require-access.js';
import { successResponse } from '../../core/responses.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { PosError } from '../../pos/index.js';
import { reprocessPendingSalesSync, syncSaleToSalesDomain } from '../../pos/pos-sales-sync.js';
import {
  cancelSaleBodySchema,
  cashMovementBodySchema,
  closeRegisterBodySchema,
  finalizeSaleBodySchema,
  openRegisterBodySchema,
  posCompanyQuerySchema,
  posIdParamsSchema,
} from './pos.schemas.js';
import { cancelSaleInSalesDomain, createCommissionForSale } from './pos-advanced.handlers.js';
import { requirePosModule } from './pos-module.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { PosSalesSyncDeps } from '../../pos/pos-sales-sync.js';
import type {
  PosCashMovement,
  PosCashRegister,
  PosSale,
  PosFinalizeSaleInput,
} from '../../pos/index.js';

/*
 * F1-FIX13: abrir/fechar/reabrir caixa, vender, cancelar, sangria/suprimento e o caixa atual
 * decidem pelo perfil de acesso (`pos`) logo depois do RBAC, antes do corpo e do banco.
 * F1-FIX16: logo depois do perfil, o módulo PDV ligado na empresa e a licença com o PDV
 * (requirePosModule), como no estoque e nas notas fiscais: autenticação → perfil → módulo/licença
 * → corpo/banco.
 */
export async function handleGetCurrentRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashRegister | null>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  return successResponse(await app.pos.getCurrentRegister(scope), request.id);
}

export async function handleOpenRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashRegister>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const body = openRegisterBodySchema.parse(request.body);
  const businessUnitId = resolveRequestedBusinessUnitId(request, body.businessUnitId, scope, 'workspace:data:write');

  return successResponse(await app.pos.openRegister(scope, {
    operator: body.operator,
    initialAmount: body.initialAmount,
    actorId: actor.id,
    ...(businessUnitId ? { businessUnitId } : {}),
  }), request.id);
}

export async function handleCloseRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashRegister>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'edit' });
  await requirePosModule(app, scope);
  const { id } = posIdParamsSchema.parse(request.params);
  const body = closeRegisterBodySchema.parse(request.body);

  const register = await app.pos.closeRegister(scope, {
    registerId: id,
    informedAmount: body.informedAmount,
    ...(body.notes ? { notes: body.notes } : {}),
    actorId: actor.id,
  });
  // F2-FIX13: o fechamento do caixa refaz o que ficou pendente para Vendas (espelho/comissão).
  await reprocessPendingSalesSync(salesSyncDeps(request, app, scope, actor.id), scope, actor.id);
  return successResponse(register, request.id);
}

export async function handleReopenRegister(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashRegister>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'edit' });
  await requirePosModule(app, scope);
  const { id } = posIdParamsSchema.parse(request.params);

  return successResponse(await app.pos.reopenRegister(scope, {
    registerId: id,
    actorId: actor.id,
  }), request.id);
}

export async function handleListSales(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosSale[]>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  // F2-F1 (dívida da F1): sem `pos.view` → 403 ACCESS_ACTION_DENIED (era lista vazia), antes do módulo e do banco.
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  // F1-FIX3 item 7 (risco 2): vê só as suas (venda do PDV não tem dono) → nenhuma venda (falha fechada).
  if (!(await canViewAllOf(request, 'pos'))) return successResponse([], request.id);
  return successResponse(await app.pos.listSales(scope), request.id);
}

export async function handleFinalizeSale(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosSale>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const idempotencyKey = readIdempotencyKey(request);
  const body = finalizeSaleBodySchema.parse(request.body);
  const { businessUnitId: requestedBusinessUnitId, ...saleBody } = body;
  const businessUnitId = resolveRequestedBusinessUnitId(request, requestedBusinessUnitId, scope, 'workspace:data:write');
  const finalizeSaleInput: PosFinalizeSaleInput = businessUnitId
    ? { ...saleBody, idempotencyKey, actorId: actor.id, businessUnitId }
    : { ...saleBody, idempotencyKey, actorId: actor.id };

  const sale = await app.pos.finalizeSale(scope, finalizeSaleInput);

  const lowStockProductIds = await app.pos.lowStockProductsForSale(scope, sale.id, sale.businessUnitId);
  for (const productId of lowStockProductIds) {
    try {
      await app.automation.executeEvent(scope, {
        event: 'inventory.low_stock',
        idempotencyKey: `pos:inventory.low_stock:${sale.id}:${productId}`,
        payload: { entityId: productId, saleId: sale.id },
        actorId: actor.id,
      });
    } catch (error) {
      app.log.error({ err: error, requestId: request.id, ...scope, saleId: sale.id, productId }, 'POS low-stock automation dispatch failed after sale commit');
    }
  }

  // F2-F1: a venda vai para o domínio de vendas e a comissão sai da C6, depois do commit do caixa.
  // F2-FIX13: a pendência nasceu na transação da venda; falhou → fica pendente, com tarefa para quem
  // opera, e é refeita (idempotente). Deu certo → aproveita para refazer as pendências anteriores.
  const sync = salesSyncDeps(request, app, scope, actor.id);
  if (await syncSaleToSalesDomain(sync, scope, sale, 'espelhar', actor.id)) {
    await reprocessPendingSalesSync(sync, scope, actor.id);
  }

  return successResponse(sale, request.id);
}

export async function handleCancelSale(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosSale>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'edit' });
  await requirePosModule(app, scope);
  const { id } = posIdParamsSchema.parse(request.params);
  const body = cancelSaleBodySchema.parse(request.body);

  const sale = await app.pos.cancelSale(scope, {
    id,
    reason: body.reason,
    operator: body.operator,
    actorId: actor.id,
  });
  // F2-F1: espelho em Vendas cancelado e comissão estornada, depois do commit do caixa.
  // F2-FIX13: com pendência gravada na transação do cancelamento (mesma regra da venda).
  const sync = salesSyncDeps(request, app, scope, actor.id);
  if (await syncSaleToSalesDomain(sync, scope, sale, 'cancelar', actor.id)) {
    await reprocessPendingSalesSync(sync, scope, actor.id);
  }
  return successResponse(sale, request.id);
}

export async function handleListCashMovements(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashMovement[]>> {
  const scope = resolvePosScope(request, 'workspace:data:read');
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  if (!(await canViewAllOf(request, 'pos'))) return successResponse([], request.id);
  return successResponse(await app.pos.listCashMovements(scope), request.id);
}

export async function handleCreateCashMovement(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PosCashMovement>> {
  const actor = requireAuthentication(request);
  const scope = resolvePosScope(request, 'workspace:data:write');
  await requireAccess(request, { resource: 'pos', action: 'create' });
  await requirePosModule(app, scope);
  const body = cashMovementBodySchema.parse(request.body);
  const businessUnitId = resolveRequestedBusinessUnitId(request, body.businessUnitId, scope, 'workspace:data:write');

  return successResponse(await app.pos.createCashMovement(scope, {
    type: body.type,
    amount: body.amount,
    ...(body.reason ? { reason: body.reason } : {}),
    operator: body.operator,
    actorId: actor.id,
    ...(businessUnitId ? { businessUnitId } : {}),
  }), request.id);
}

export async function handleGetIntegrationOutboxStatus(
  request: FastifyRequest,
  app: FastifyInstance,
) {
  const scope = resolvePosScope(request, 'workspace:data:read');
  await requireAccess(request, { resource: 'pos', action: 'view' });
  await requirePosModule(app, scope);
  return successResponse(await app.pos.getIntegrationOutboxStatus(scope), request.id);
}

/** F2-FIX13: como levar a venda do PDV para Vendas (espelho + comissão) ou cancelar o espelho. */
function salesSyncDeps(
  request: FastifyRequest,
  app: FastifyInstance,
  scope: ReturnType<typeof resolvePosScope>,
  actorId: string,
): PosSalesSyncDeps {
  return {
    store: app.pos,
    run: (sale, action) => (action === 'espelhar'
      ? createCommissionForSale(request, app, scope, sale, actorId)
      : cancelSaleInSalesDomain(request, app, scope, sale, actorId)),
    log: { error: (payload, message) => app.log.error({ ...payload, requestId: request.id }, message) },
  };
}

function resolvePosScope(
  request: FastifyRequest,
  permission: 'workspace:data:read' | 'workspace:data:write',
) {
  const query = posCompanyQuerySchema.parse(request.query);
  const scope = resolveWorkspaceRecordScope(request.membershipContext, query.companyId);
  const businessUnitIds = [...new Set(request.authContext?.businessUnitIds ?? [])].sort();

  requirePermission(request, permission, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    ...(query.businessUnitId ? { businessUnitId: query.businessUnitId } : {}),
    scope: 'company',
  });

  return {
    ...scope,
    businessUnitIds,
    ...(query.businessUnitId ? { businessUnitId: query.businessUnitId } : {}),
  };
}

function resolveRequestedBusinessUnitId(
  request: FastifyRequest,
  requestedBusinessUnitId: string | undefined,
  scope: ReturnType<typeof resolvePosScope>,
  permission: 'workspace:data:read' | 'workspace:data:write',
): string | undefined {
  if (!requestedBusinessUnitId) return undefined;
  requirePermission(request, permission, {
    tenantId: scope.tenantId,
    companyId: scope.companyId,
    businessUnitId: requestedBusinessUnitId,
    scope: 'company',
  });
  return requestedBusinessUnitId;
}

function readIdempotencyKey(request: FastifyRequest): string {
  const raw = request.headers['idempotency-key'];
  const key = Array.isArray(raw) ? raw[0] : raw;

  if (!key || key.trim().length < 8 || key.length > 200) {
    throw new PosError(
      'POS_IDEMPOTENCY_KEY_REQUIRED',
      'Idempotency-Key header is required to finalize POS sales.',
      400,
    );
  }

  return key.trim();
}
