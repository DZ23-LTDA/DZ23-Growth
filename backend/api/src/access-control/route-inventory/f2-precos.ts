import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C3: preços, vendedores, regras de comissão e configurações de venda. Tudo decide pelo perfil
 * ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - tabelas de preço, vendedores e preço unitário: ler com vendas OU produtos (ver) — perfil sem
 *     nenhum dos dois recebe 403; gravar com configurações: editar;
 *   - regras de comissão: ler com comissões: ver ("só os seus" filtra pelo vendedor ligado ao
 *     usuário + regras de todos; detalhe de regra de colega → 403 ACCESS_OWN_ONLY); gravar com
 *     comissões: aprovar;
 *   - configurações de venda e numeração: configurações: editar (ler e gravar);
 *   - regras de venda (R-F6-73): vendas: ver; só os campos que o formulário de venda e o PDF usam.
 */
const LISTS_READ = 'F2-C3: vendas: ver OU produtos: ver (uma das duas basta).';
const RULES_READ = 'F2-C3: com "só os seus", só as regras do vendedor ligado ao usuário e as de todos (regra de outro vendedor → 404, como a inexistente).';

export const pricingRouteAccess: RouteAccessFragment = {
  name: 'f2-precos',
  routes: {
    'GET /api/price-lists': deny([['sales', 'view'], ['products', 'view']], LISTS_READ),
    'POST /api/price-lists': deny([['settings', 'edit']]),
    'GET /api/price-lists/:id': deny([['sales', 'view'], ['products', 'view']], LISTS_READ),
    'PATCH /api/price-lists/:id': deny([['settings', 'edit']]),
    'DELETE /api/price-lists/:id': deny([['settings', 'edit']]),
    'PUT /api/price-lists/:id/items': deny([['settings', 'edit']]),
    'GET /api/salespeople': deny([['sales', 'view'], ['products', 'view']], LISTS_READ),
    'POST /api/salespeople': deny([['settings', 'edit']], 'F2-C3: userId precisa ser membro ativo da empresa (422 SALESPERSON_USER_NOT_MEMBER).'),
    'GET /api/salespeople/:id': deny([['sales', 'view'], ['products', 'view']], LISTS_READ),
    'PATCH /api/salespeople/:id': deny([['settings', 'edit']]),
    'DELETE /api/salespeople/:id': deny([['settings', 'edit']]),
    'GET /api/commission-rules': deny([['commissions', 'view']], RULES_READ),
    'POST /api/commission-rules': deny([['commissions', 'approve']]),
    'GET /api/commission-rules/:id': deny([['commissions', 'view']], RULES_READ),
    'PATCH /api/commission-rules/:id': deny([['commissions', 'approve']]),
    'DELETE /api/commission-rules/:id': deny([['commissions', 'approve']]),
    'GET /api/pricing/unit-price': deny([['sales', 'view'], ['products', 'view']], LISTS_READ),
    'GET /api/sales/rules': deny([['sales', 'view']], 'R-F6-73: só desconto máximo, validade padrão e rodapé do orçamento; sem a numeração.'),
    'GET /api/sales/settings': deny([['settings', 'edit']]),
    'GET /api/sales/settings/price-tax': deny([['settings', 'edit']]),
    'PUT /api/sales/settings': deny([['settings', 'edit']]),
  },
};
