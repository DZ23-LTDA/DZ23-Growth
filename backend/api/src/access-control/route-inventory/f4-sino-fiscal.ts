import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-PEND-SRV (item 5, I7): fontes do sino fiscal. Perfil decide ANTES de qualquer leitura (preValidation): vendas sem nota com
 * notas fiscais (fiscal): ver — "só os seus" pelo dono da venda no handler —; alertas de manifestação com notas recebidas
 * (fiscal_received): ver. Só a empresa da sessão (RLS). Só leitura.
 */
export const fiscalBellRouteAccess: RouteAccessFragment = {
  name: 'f4-sino-fiscal',
  routes: {
    'GET /api/fiscal/v2/alerts/sales-without-document': deny([['fiscal', 'view']], 'F4-PEND-SRV: "só os seus" pelo dono da venda (fiscal ou vendas só dos seus).'),
    'GET /api/fiscal/v2/alerts/year-end-pending': deny([['fiscal', 'view']], 'R27-AVISO (R-27-33): "só os seus" pelo dono da venda e do contrato; unidade só as da pessoa.'),
    'GET /api/fiscal/v2/alerts/buyers-to-identify': deny([['fiscal', 'view']], 'R27 (REV-B6, achado 5): lista da empresa inteira; "só os seus" recebe vazia, marcada restricted.'),
    'GET /api/fiscal/v2/received/alerts': deny([['fiscal_received', 'view']]),
  },
};
