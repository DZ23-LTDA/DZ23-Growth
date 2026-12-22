import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B3: lotes e validade (ADR-0007 §2.7). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe
 * 403 ACCESS_*. Só a empresa da sessão (RLS); saldo de depósito de unidade fora do acesso do usuário some da lista e do
 * sino; lote de outra empresa → 404 igual ao inexistente. Lote não tem custo: nada de valor nestas rotas.
 */
const UNIT = 'F5-B3: só depósitos da empresa e das unidades do usuário; lote de outra empresa → 404.';

export const inventoryLotsRouteAccess: RouteAccessFragment = {
  name: 'f5-lotes',
  routes: {
    'GET /api/inventory/v2/lots': deny([['inventory', 'view']], `${UNIT} Ordem de validade (sem validade por último), código, lote, depósito.`),
    'GET /api/inventory/v2/lots/expiry-alerts': deny([['inventory', 'view']], `${UNIT} Fonte do sino: o alerta mais urgente de cada lote ainda com saldo.`),
    'PATCH /api/inventory/v2/lots/:id': deny([['inventory', 'edit']], `${UNIT} Fabricação e fornecedor; validade só antes do 1º movimento (409 INVENTORY_LOT_EXPIRY_LOCKED).`),
  },
};
