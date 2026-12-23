import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F7-B4: pedidos das lojas, ligação dos anúncios e configuração da loja. Dados da empresa inteira, sem dono: "só os seus" recebe 403
 * ACCESS_OWN_ONLY. Tudo antes do corpo; outra empresa → 404.
 */
export const marketplaceOrdersRouteAccess: RouteAccessFragment = {
  name: 'f7-lojas-pedidos',
  routes: {
    'POST /api/webhooks/marketplaces/:storeId': reason('public', 'Aviso da loja: assinatura ou segredo conferido no corpo cru, em tempo constante; inválido → 401 e nada gravado; loja desconhecida → 404. '
      + 'Só diz qual pedido consultar; valor e situação vêm da consulta autenticada. Loja que não assina tem teto de pedidos desconhecidos. 600 por minuto por loja.'),
    'GET /api/marketplaces/orders': deny([['sales', 'view']]),
    'GET /api/marketplaces/orders/:id': deny([['sales', 'view']]),
    'POST /api/marketplaces/orders/:id/retry': deny([['sales', 'edit']], 'Volta à fila; não cria venda na hora.'),
    'POST /api/marketplaces/orders/:id/resolve': deny([['sales', 'edit']], 'Só tira da atenção, com nota e trilha; não mexe em venda nem estoque.'),
    'POST /api/marketplaces/orders/:id/payers': deny([['sales', 'edit']], 'Diz quem pagou o que a loja não informou, com trilha; volta à fila e não cria venda na hora.'),
    'GET /api/marketplaces/stores': deny([['sales', 'view']], 'Nunca devolve a credencial.'),
    'PUT /api/marketplaces/stores': deny([['settings', 'edit']]),
    'POST /api/marketplaces/stores/:id/activate': deny([['settings', 'edit']]),
    'POST /api/marketplaces/stores/:id/pause': deny([['settings', 'edit']]),
    'GET /api/marketplaces/stores/:id/items': deny([['products', 'view']]),
    'PUT /api/marketplaces/stores/:id/items': deny([['products', 'edit']]),
  },
};
