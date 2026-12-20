import { canViewAllOf, requireAccess } from '../../access-control/require-access.js';
import { blindScopeOf, postgresCompanyBlindCounts, seesBlindCounts, withoutFields } from '../../plugins/inventory-blind-count.js';
import { successResponse } from '../../core/responses.js';
import { RouteMovedError } from '../../core/route-moved.js';
import { PosError } from '../../pos/index.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import { resolveWorkspaceRecordScope } from '../../workspace-records/index.js';
import { inventoryCompanyQuerySchema } from './inventory.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';

/** FIX-O12B (T-O11-01): o que some da linha do movimento em contagem cega (tudo que é número de estoque). */
const BLIND_MOVEMENT_FIELDS = ['quantity', 'previousStock', 'resultingStock'] as const;

export async function handleListInventoryMovements(request: FastifyRequest, app: FastifyInstance) {
  const query = inventoryCompanyQuerySchema.parse(request.query);
  const scope = resolveScope(request, query.companyId, 'workspace:data:read');
  // F1-FIX13: o perfil de acesso decide antes do módulo e do banco (sem `inventory.view`: 403).
  const access = await requireAccess(request, { resource: 'inventory', action: 'view' });
  await app.workspaceModuleAccess.assertEnabled(scope, 'inventory');
  // Movimento não tem dono: com "só os seus" no estoque, nenhum (falha fechada, como no PDV).
  if (!(await canViewAllOf(request, 'inventory'))) return successResponse([], request.id);
  const unitScope = await resolveInventoryUnitScope(request, app, scope, query.businessUnitId, 'workspace:data:read', access.isOwner === true);
  const movements = await app.inventoryStock.listMovements({
    ...scope,
    ...(query.productId ? { productId: query.productId } : {}),
    ...unitScope,
  });
  // FIX-O11A (REQ-F5-025): a rota antiga ainda responde o saldo antes/depois de cada movimento. Com contagem CEGA ativa, quem não
  // aprova inventário recebe o movimento SEM esses saldos (`blindCount: true`) para o produto em contagem (depósito inteiro em
  // contagem: todos). O dono e quem aprova veem tudo.
  // FIX-O12B (T-O11-01): sem a QUANTIDADE também — com o tipo (entrada/saída) e a quantidade, somar as linhas do produto
  // reconstruiria o saldo escondido (o mesmo furo do I1 da O10 no extrato v2). Ficam tipo, motivo, referência e data.
  if (movements.length === 0 || await seesBlindCounts(request)) return successResponse(movements, request.id);
  const blind = blindScopeOf(await app.database.withTenantScope(scope, (tx) => postgresCompanyBlindCounts(tx, scope)));
  return successResponse(blind.active
    ? movements.map((movement) => (blind.hidesCompany(movement.productId) ? withoutFields(movement, BLIND_MOVEMENT_FIELDS) : movement))
    : movements, request.id);
}

/**
 * F5-L1 (ADR-0007 §2.1): o movimento manual pela rota antiga saiu — perfil (inventory.create) e depois 410 RESOURCE_MOVED com
 * o caminho novo (razão v2, com depósito, custo médio e chave de efeito). Nada é lido nem gravado.
 */
export async function handleCreateInventoryMovement(request: FastifyRequest, app: FastifyInstance): Promise<never> {
  void app;
  requireAuthentication(request);
  resolveScope(request, undefined, 'workspace:data:write');
  await requireAccess(request, { resource: 'inventory', action: 'create' });
  throw new RouteMovedError('/api/inventory/v2/movements',
    'Movimentar o estoque pelo caminho antigo foi desligado: o movimento usa o depósito e o custo médio do razão (/api/inventory/v2/movements).');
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

