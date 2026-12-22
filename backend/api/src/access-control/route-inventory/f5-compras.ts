import { byRecord, deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-C1: cotações, pedidos de compra e alçada. Antes do corpo (preValidation): sessão → empresa da sessão → RBAC
 * `workspace:data:*` → perfil no recurso `purchases` (significado da A1: view lê; create cria cotação e pedido (inclusive
 * os pedidos da escolha da cotação); edit muda rascunho, registra proposta e envia para aprovação; delete cancela;
 * approve aprova e recusa). Perfil sem a ação recebe 403 ACCESS_* antes de qualquer leitura que revele existência.
 * Depois, com o registro: pedido de unidade de negócio que a pessoa não alcança, de outra empresa ou de outro dono
 * ("só os seus") → 404 igual ao inexistente; alçada → 403 PURCHASE_SELF_APPROVAL_FORBIDDEN.
 */
export const purchasesRouteAccess: RouteAccessFragment = {
  name: 'f5-compras',
  routes: {
    'GET /api/purchases/orders': deny([['purchases', 'view']], 'F5-C1: lista dos pedidos visíveis (unidade de negócio da pessoa e "só os seus"); contadores por situação do mesmo recorte.'),
    'POST /api/purchases/orders': deny([['purchases', 'create']], 'F5-C1: cria pedido em rascunho (idempotente pela idempotencyKey); depósito de unidade que a pessoa não alcança → 422 PURCHASE_LOCATION_INVALID, igual ao inexistente (FIX-F5-O1); a chave é de quem envia.'),
    'GET /api/purchases/orders/:id': byRecord([['purchases', 'view']], 'F5-C1: pedido fora do que o perfil vê → 404.'),
    'PATCH /api/purchases/orders/:id': byRecord([['purchases', 'edit']], 'F5-C1: só rascunho, com expectedVersion (409 PURCHASE_ORDER_CONCURRENT_UPDATE).'),
    'POST /api/purchases/orders/:id/submit': byRecord([['purchases', 'edit']], 'F5-C1: rascunho → aguardando_aprovacao.'),
    'GET /api/purchases/orders/:id/preview': byRecord([['purchases', 'view']], 'F5-C1: prévia da aprovação com o previewHash e a alçada.'),
    'POST /api/purchases/orders/:id/approve': byRecord([['purchases', 'approve']], 'F5-C1: confirmação vinculada ao previewHash (409 PURCHASE_ORDER_PREVIEW_STALE); alçada: quem criou não aprova acima do valor (403 PURCHASE_SELF_APPROVAL_FORBIDDEN).'),
    'POST /api/purchases/orders/:id/reject': byRecord([['purchases', 'approve']], 'F5-C1: aguardando_aprovacao → rascunho, com motivo.'),
    'POST /api/purchases/orders/:id/cancel': byRecord([['purchases', 'delete']], 'F5-C1: cancelar rascunho exige delete; pedido enviado ou aprovado exige também approve; parcialmente recebido → 409.'),
    'GET /api/purchases/orders/:id/timeline': byRecord([['purchases', 'view']], 'F5-C1: linha do tempo do pedido (só inserção, ORDER BY occurred_at, id).'),
    'GET /api/purchases/approval-rule': deny([['purchases', 'view']], 'F5-C1: alçada da empresa (ou null = sem alçada); F5-H2: configuração da empresa inteira, "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'PUT /api/purchases/approval-rule': deny([['settings', 'edit']], 'F5-C1: configurar a alçada é configuração da empresa (settings.edit), não de quem aprova: quem aprova não afrouxa a própria regra; F5-H2: "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'GET /api/purchases/locations': deny([['purchases', 'view']], 'FIX-O7: depósitos ativos para o pedido (id, código, nome, unidade; sem saldo nem custo), sem exigir estoque: ver; o dono vê todas as unidades, os outros só os sem unidade e os das suas unidades (lista vazia = só os sem unidade).'),
    'GET /api/purchases/quotations': deny([['purchases', 'view']], 'F5-C1: lista das cotações visíveis ("só os seus" pelo criador).'),
    'POST /api/purchases/quotations': deny([['purchases', 'create']], 'F5-C1: cria cotação aberta (idempotente pela idempotencyKey).'),
    'GET /api/purchases/quotations/:id': byRecord([['purchases', 'view']], 'F5-C1: cotação fora do que o perfil vê → 404.'),
    'POST /api/purchases/quotations/:id/proposals': byRecord([['purchases', 'edit']], 'F5-C1: registra (regrava) a proposta de um fornecedor convidado.'),
    'GET /api/purchases/quotations/:id/comparison': byRecord([['purchases', 'view']], 'F5-C1: menor preço por item, total e prazo por fornecedor.'),
    'POST /api/purchases/quotations/:id/choose': byRecord([['purchases', 'create']], 'F5-C1: escolha por item gera um pedido por fornecedor (idempotente pela idempotencyKey); concluir a cotação exige também purchases.edit NO registro (FIX-F5-O1: editar só os seus não escolhe a cotação alheia → 403).'),
    'POST /api/purchases/quotations/:id/cancel': byRecord([['purchases', 'delete']], 'F5-C1: cancela a cotação aberta, com motivo.'),
  },
};
