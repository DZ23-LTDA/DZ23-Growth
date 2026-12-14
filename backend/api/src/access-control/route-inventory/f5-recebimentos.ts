import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-C2: recebimento de compra, conferência e entrada no estoque. Antes do corpo (preValidation): sessão → empresa da
 * sessão → RBAC `workspace:data:*` → perfil no recurso `purchases` (significado da A1: view vê recebimentos; create
 * inicia o recebimento; edit registra a conferência e confirma a entrada; approve ACEITA divergência — conferido no
 * serviço quando o confirm traz aceite; delete cancela rascunho/em conferência). Perfil sem a ação recebe 403 ACCESS_*
 * antes de qualquer leitura que revele existência. Depois, com o registro: recebimento ou pedido de outra empresa, de
 * unidade fora do alcance ou de outro dono com "só os seus" → 404 igual ao inexistente, antes de qualquer erro de estado.
 */
export const purchaseReceiptsRouteAccess: RouteAccessFragment = {
  name: 'f5-recebimentos',
  routes: {
    'GET /api/purchases/receipts': deny([['purchases', 'view']], 'F5-C2: lista dos recebimentos visíveis (unidade de negócio da pessoa e "só os seus"), mais novos primeiro (created_at, id).'),
    'POST /api/purchases/receipts': deny([['purchases', 'create']], 'F5-C2: inicia o recebimento (idempotente pela idempotencyKey, de quem envia); pedido fora do alcance → 404 PURCHASE_ORDER_NOT_FOUND igual ao inexistente, antes do 409 de situação.'),
    'GET /api/purchases/receipts/:id': byRecord([['purchases', 'view']], 'F5-C2: recebimento fora do que o perfil vê → 404.'),
    'PUT /api/purchases/receipts/:id/lines': byRecord([['purchases', 'edit']], 'F5-C2: conferência (itens, lote, custo rateado e divergências), com expectedVersion (409 PURCHASE_RECEIPT_CONCURRENT_UPDATE).'),
    'GET /api/purchases/receipts/:id/preview': byRecord([['purchases', 'view']], 'F5-C2: prévia do confirm com o previewHash; custo médio estimado fora do hash (R-F5-04) e só para quem vê custo (R-F5-08).'),
    'POST /api/purchases/receipts/:id/confirm': byRecord([['purchases', 'edit']], 'F5-C2: entrada no estoque na mesma transação (T1 recebimento → razão → T6 pedido); aceitar divergência exige também purchases.approve (403); divergência sem aceite → 409 PURCHASE_DIVERGENCE_NOT_ACCEPTED.'),
    'POST /api/purchases/receipts/:id/cancel': byRecord([['purchases', 'delete']], 'F5-C2: cancela rascunho/em conferência, com motivo; confirmado → 409 (corrige-se pela devolução de compra, C5).'),
  },
};
