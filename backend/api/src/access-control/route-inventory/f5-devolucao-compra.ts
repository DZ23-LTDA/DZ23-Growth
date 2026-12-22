import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-C5: devolução de compra. Antes do corpo (preValidation): sessão → empresa da sessão → RBAC `workspace:data:*` → perfil
 * no recurso `purchases` (significado da A1: view vê devoluções e faz a prévia; approve CONFIRMA a devolução — confirmação
 * vinculada, regra 6: permissão, prévia e previewHash). Perfil sem a ação recebe 403 ACCESS_* antes de qualquer leitura que
 * revele existência. Depois, com o registro: recebimento ou devolução de outra empresa, de unidade fora do alcance ou de
 * outro dono com "só os seus" → 404 igual ao inexistente, antes de qualquer erro de estado.
 */
export const purchaseReturnsRouteAccess: RouteAccessFragment = {
  name: 'f5-devolucao-compra',
  routes: {
    'GET /api/purchases/returns': deny([['purchases', 'view']], 'F5-C5: lista das devoluções visíveis (unidade de negócio da pessoa e "só os seus"), mais novas primeiro (created_at, id).'),
    'GET /api/purchases/returns/:id': byRecord([['purchases', 'view']], 'F5-C5: devolução fora do que o perfil vê → 404.'),
    'POST /api/purchases/returns/preview': byRecord([['purchases', 'view']],
      'F5-C5: prévia da devolução (valor pelo custo da entrada e diferença ESTIMADOS, fora do hash; abatimento/crédito estimados; nota fiscal pendente); recebimento fora do alcance → 404. Não grava nada.'),
    'POST /api/purchases/returns': byRecord([['purchases', 'approve']],
      'F5-C5: confirma a devolução (T1 devolução → razão → T6 conta do recebimento); idempotente pela idempotencyKey; prévia velha → 409 PURCHASE_RETURN_PREVIEW_STALE; mercadoria que já saiu → 409 INVENTORY_INSUFFICIENT_STOCK.'),
  },
};
