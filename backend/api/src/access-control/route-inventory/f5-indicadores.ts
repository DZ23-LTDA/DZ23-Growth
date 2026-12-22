import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B7: indicadores de estoque (curva ABC, giro e cobertura, mínimo/máximo e sugestão de compra). Só leitura, sem corpo; o
 * perfil decide ANTES de validar a consulta (preValidation): sem estoque: ver → 403 ACCESS_*. Só a empresa da sessão; depósito
 * de unidade fora do acesso some das somas, e o pedido por ele dá 404 igual ao inexistente (só o dono vê todas as unidades; sem
 * unidade = só depósitos sem unidade). Valores só para quem pode ver custo (R-F5-08); os outros recebem quantidades.
 */
const UNIT = 'F5-B7: só depósitos da empresa e das unidades do usuário; depósito de outra empresa ou unidade → 404.';
const COST = 'Valor só com inventory.edit, purchases.view ou leitura do financeiro sem "só os seus" (R-F5-08, R-F5-20); sem custo, quantidades.';
const READ = 'Somado no banco, com teto de produtos (422) e paginação; fonte: razão de estoque.';

export const inventoryAnalyticsRouteAccess: RouteAccessFragment = {
  name: 'f5-indicadores',
  routes: {
    'GET /api/inventory/v2/analytics/abc': deny([['inventory', 'view']], `${UNIT} ${COST} ${READ} Ordem: valor desc, productId asc.`),
    'GET /api/inventory/v2/analytics/turnover': deny([['inventory', 'view']], `${UNIT} ${COST} ${READ} Valor só para a empresa inteira (custo por empresa).`),
    'GET /api/inventory/v2/analytics/replenishment': deny([['inventory', 'view']], `${UNIT} ${READ} Só quantidades; mínimo/máximo da empresa.`),
  },
};
