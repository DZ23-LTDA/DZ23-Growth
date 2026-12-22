import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B2: API v2 do estoque sobre o razão (ADR-0007). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a
 * ação recebe 403 ACCESS_*. Só a empresa da sessão (RLS); depósito de unidade fora do acesso do usuário some da leitura e
 * dá 404 na escrita, igual ao inexistente. Custo (valor, custo médio, valor do movimento) só para quem pode ver custo
 * (R-F5-08: inventory.edit, purchases.view ou leitura do financeiro); os outros recebem só quantidade.
 */
const UNIT = 'F5-B2: só depósitos da empresa e das unidades do usuário; depósito/movimento de outra empresa ou unidade → 404.';
const COST = 'Custo só com inventory.edit, purchases.view ou leitura do financeiro sem "só os seus" (R-F5-08, R-F5-20).';

export const inventoryLedgerRouteAccess: RouteAccessFragment = {
  name: 'f5-estoque',
  routes: {
    'GET /api/inventory/v2/balances': deny([['inventory', 'view']], `${UNIT} ${COST}`),
    'GET /api/inventory/v2/movements': deny([['inventory', 'view']], `${UNIT} Kardex created_at DESC, id DESC. ${COST}`),
    'POST /api/inventory/v2/movements': deny([['inventory', 'create']], `${UNIT} Idempotente (idempotencyKey 16–128); saída sem saldo → 409 INVENTORY_INSUFFICIENT_STOCK.`),
    'GET /api/inventory/v2/movements/:id/reverse-preview': deny([['inventory', 'approve']], `${UNIT} Valor estimado fora do previewHash.`),
    'POST /api/inventory/v2/movements/:id/reverse': deny([['inventory', 'approve']], `${UNIT} previewHash velho → 409 INVENTORY_PREVIEW_STALE.`),
    'POST /api/inventory/v2/reconciliation': deny([['inventory', 'approve']], 'F5-B2: conferência da empresa da sessão; não corrige nada.'),
  },
};
