import { requireCompanyWideAccess } from '../access-control/require-access.js';
import { requireAuthentication, requirePermission } from '../security/index.js';
import { resolveWorkspaceRecordScope } from '../workspace-records/workspace-records.validation.js';

import type { FastifyRequest } from 'fastify';
import type { AccessAction } from '../access-control/access.types.js';

/**
 * FIX-F5-O3b (B4): o bloco de acesso das rotas novas do estoque (depósitos, lotes, reservas e bloqueios, transferências,
 * saldos e movimentos v2), antes copiado em cada plugin. Um lugar só, o MESMO comportamento:
 *
 *   - `inventorySessionOf`: sessão (401) → empresa ativa da sessão → RBAC `workspace:data:read|write` da empresa;
 *   - `inventoryAccessFirst(ação)`: no `preValidation`, ANTES de ler o corpo — sessão → RBAC → perfil (`inventory`, a ação; 403
 *     ACCESS_*; "só os seus" falha fechado). Marca o DONO (FIX-F5-O3, M5: o perfil já foi lido ali, fora de transação);
 *   - `isInventoryOwnerRequest`: a requisição é do dono (vê todas as unidades, mesmo sem linha de vínculo de unidade);
 *   - `inventoryUnitAllowed`: registro sem unidade é da empresa (sempre visível); com unidade, o dono vê todas e os outros só
 *     as do seu acesso (RBAC com a unidade) — fora dele some da lista / dá 404 igual ao inexistente, no chamador.
 */
export type InventoryRoutePermission = 'workspace:data:read' | 'workspace:data:write';
export type InventoryRouteSession = { scope: { tenantId: string; companyId: string }; actorId: string };

export function inventorySessionOf(request: FastifyRequest, permission: InventoryRoutePermission): InventoryRouteSession {
  const actor = requireAuthentication(request);
  const scope = resolveWorkspaceRecordScope(request.membershipContext);
  requirePermission(request, permission, { ...scope, scope: 'company' });
  return { scope, actorId: actor.id };
}

export const inventoryPermissionOf = (action: AccessAction): InventoryRoutePermission => (action === 'view' ? 'workspace:data:read' : 'workspace:data:write');

const ownerRequests = new WeakSet<FastifyRequest>();

export const inventoryAccessFirst = (action: AccessAction) => async (request: FastifyRequest): Promise<void> => {
  inventorySessionOf(request, inventoryPermissionOf(action));
  const access = await requireCompanyWideAccess(request, { resource: 'inventory', action });
  // F7-C2: na chamada de aplicativo ou de chave de API o acesso vem recortado (isOwner falso); a pessoa por trás dela, se for a dona, vê as mesmas unidades.
  if (access.isOwner === true || request.delegated?.personIsOwner === true) ownerRequests.add(request);
};

export const isInventoryOwnerRequest = (request: FastifyRequest): boolean => ownerRequests.has(request);

export function inventoryUnitAllowed(request: FastifyRequest, session: InventoryRouteSession, permission: InventoryRoutePermission, businessUnitId: string | null): boolean {
  if (businessUnitId === null || ownerRequests.has(request)) return true;
  try {
    requirePermission(request, permission, { ...session.scope, businessUnitId, scope: 'company' });
    return true;
  } catch {
    return false;
  }
}
