import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B1: depósitos do estoque (ADR-0007 §2.7). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação
 * recebe 403 ACCESS_*.
 *   - ler: estoque (inventory): ver — só os depósitos da empresa (sem unidade) e os das unidades do usuário;
 *   - gravar: estoque (inventory): editar — depósito de unidade fora do acesso do usuário: 403 ao criar e 404 ao alterar.
 * Só a empresa da sessão (RLS); depósito de outra empresa → 404 igual ao inexistente.
 */
const UNIT = 'F5-B1: unidade do depósito fora das unidades do usuário → 403 (criar) / 404 (alterar); depósito de outra empresa → 404.';

export const inventoryLocationsRouteAccess: RouteAccessFragment = {
  name: 'f5-depositos',
  routes: {
    'GET /api/inventory/v2/locations': deny([['inventory', 'view']], 'F5-B1: lista só os depósitos da empresa e das unidades do usuário.'),
    'POST /api/inventory/v2/locations': deny([['inventory', 'edit']], `${UNIT} Um padrão de venda por unidade (409 INVENTORY_LOCATION_DEFAULT_EXISTS).`),
    'PATCH /api/inventory/v2/locations/:id': deny([['inventory', 'edit']], `${UNIT} Desativar com saldo → 409 INVENTORY_LOCATION_HAS_STOCK.`),
    // FIX-O7 (P-e): configurações do estoque da empresa (reservar no pedido de venda, dias do alerta de validade); empresa inteira.
    'GET /api/inventory/v2/settings': deny([['inventory', 'view']], 'FIX-O7: configuração da empresa (sem nada gravado: padrão, versão 0); "só os seus" → 403 ACCESS_OWN_ONLY.'),
    'PUT /api/inventory/v2/settings': deny([['inventory', 'edit']], 'FIX-O7: grava com expectedVersion (versão velha → 409 INVENTORY_SETTINGS_CONCURRENT_UPDATE) e a trilha na mesma transação; "só os seus" → 403 ACCESS_OWN_ONLY.'),
  },
};
