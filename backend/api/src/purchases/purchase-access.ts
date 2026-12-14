import { decideAccess } from '../access-control/access-policy.js';

import type { PurchaseReadContext } from './purchases.types.js';

/**
 * FIX-F5-O1: "só os seus" das LISTAS de compras pela MESMA decisão que vale para cada registro (`decideAccess`), em vez de
 * recontar as concessões à mão: a pessoa vê só os seus quando o acesso a um registro de OUTRA pessoa é negado. Assim a
 * lista (recorte `createdBy` no repositório) e o 404 do registro nunca divergem.
 */
export function purchaseViewIsOwnOnly(ctx: PurchaseReadContext): boolean {
  return !decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action: 'view', record: {} }).allowed;
}
