import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C4: API de vendas (orçamentos, pedidos e vendas). Tudo decide pelo perfil em `sales` ANTES do
 * corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Depois, o dono do documento
 * (usuário do vendedor, senão quem criou) decide "só os seus": lista e total filtrados pelo dono;
 * documento de outro dono responde 404 como o inexistente. Desconto acima da alçada e liberar o
 * limite de crédito exigem também `sales.approve`. Escopo de conta/centro de custo não vale para
 * `sales` (só para o título no financeiro).
 */
const OWN = 'F2-C4: depois da ação, confere o dono do documento ("só os seus": de outro dono → 404).';

export const salesRouteAccess: RouteAccessFragment = {
  name: 'f2-vendas',
  routes: {
    'GET /api/sales/documents': deny([['sales', 'view']], 'F2-C4: perfil com "só os seus" em vendas vê só os documentos dele (lista e total).'),
    'GET /api/sales/documents/:id': deny([['sales', 'view']], OWN),
    'POST /api/sales/documents': deny([['sales', 'create']], 'F2-C4: desconto acima da alçada exige sales.approve (403 SALES_DISCOUNT_APPROVAL_REQUIRED); liberar limite de crédito também.'),
    'PATCH /api/sales/documents/:id': deny([['sales', 'edit']], OWN),
    'POST /api/sales/documents/:id/convert': deny([['sales', 'create']], `${OWN} Também precisa editar o orçamento de origem.`),
    'POST /api/sales/documents/:id/invoice': deny([['sales', 'create']], `${OWN} Também precisa editar o pedido de origem.`),
    'POST /api/sales/documents/:id/status': deny([['sales', 'edit']], OWN),
    'POST /api/sales/documents/:id/cancel': deny([['sales', 'edit']], OWN),
    'POST /api/sales/documents/:id/duplicate': deny([['sales', 'create']], `${OWN} Também precisa ver o documento de origem.`),
    'GET /api/sales/late-charges': deny([['reports', 'view'], ['finance_receivables', 'view']], 'R27-B6: juros e multas recebidos em vendas com CBS e IBS, da empresa inteira; perfil "só os seus" ou restrito a centro/conta → 403; só leitura.'),
    'GET /api/sales/uncollected-taxes': deny([['finance_setup', 'approve']], 'R27-B6: prévia das vendas da empresa inteira cobradas sem o IPI e o ICMS-ST; não grava.'),
    'POST /api/sales/uncollected-taxes/charge': deny([['finance_setup', 'approve']], 'R27-B6: cobra a diferença das vendas escolhidas; prévia velha → 409.'),
    'GET /api/sales/pending-stock-outputs': deny([['inventory', 'approve']], 'PEND-278: vendas da empresa inteira sem a baixa de estoque; "só os seus" → 403; não grava.'),
    'POST /api/sales/pending-stock-outputs/:saleId/complete': deny([['inventory', 'approve']], 'PEND-278: completa a baixa de uma venda da empresa inteira; lista velha → 409 INVENTORY_PREVIEW_STALE.'),
    'GET /api/sales/pending-stock-returns': deny([['inventory', 'approve']], 'PEND-328: devoluções de clientes da empresa inteira sem decisão no estoque; "só os seus" → 403; não grava.'),
    'POST /api/sales/pending-stock-returns/:returnId/sales/:saleId/complete': deny([['inventory', 'approve']], 'PEND-328: volta ao estoque a mercadoria devolvida, ou anota que não voltou; lista velha → 409 INVENTORY_PREVIEW_STALE.'),
  },
};
