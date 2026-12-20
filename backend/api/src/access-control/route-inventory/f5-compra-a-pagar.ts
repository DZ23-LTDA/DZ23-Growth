import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-C4: conta a pagar do recebimento e custo de compra. Antes do corpo (preValidation): sessão → empresa da sessão → RBAC
 * `workspace:data:*` → perfil no recurso `purchases` (significado da A1: view vê; edit confere o recebimento — ligar a nota
 * que chega depois é conferência). Perfil sem a ação recebe 403 ACCESS_* antes de qualquer leitura que revele existência.
 * Depois, com o registro: recebimento de outra empresa, de unidade fora do alcance ou de outro dono com "só os seus" → 404
 * igual ao inexistente. A conta a pagar do confirm não tem rota própria: nasce no confirm da C2/C3 (porta, mesma transação).
 */
export const purchasePayablesRouteAccess: RouteAccessFragment = {
  name: 'f5-compra-a-pagar',
  routes: {
    'POST /api/purchases/receipt-note-links': deny([['purchases', 'edit']], 'F5-C4: liga a nota recebida ao recebimento manual confirmado (sem nova entrada no estoque, uma conta por compra); recebimento fora do alcance (empresa, unidade, "só os seus") → 404 igual ao inexistente, conferido no serviço com o registro.'),
    'POST /api/purchases/receipt-note-dismissals': deny([['purchases', 'approve']], 'FIX-O10B: marca a nota recebida como outra compra (não é dos recebimentos manuais em aberto do fornecedor), com motivo; decisão da empresa: "só os seus" → 403 ACCESS_OWN_ONLY; recebimento fora do alcance → 404 igual ao inexistente, conferido no serviço.'),
    'GET /api/purchases/products/purchase-costs': deny([['purchases', 'view']], 'F5-C4: último custo de compra e custo médio do razão por produto; valores só para quem vê custo (R-F5-08); F5-H2: custo é da empresa, "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'GET /api/purchases/costs/alerts': deny([['purchases', 'view']], 'F5-C4: alertas de alta do custo de compra (sino), recortados pela unidade de negócio da pessoa (dono: todas); só para quem vê custo (R-F5-08); F5-H2: "só os seus" → 403 ACCESS_OWN_ONLY.'),
  },
};
