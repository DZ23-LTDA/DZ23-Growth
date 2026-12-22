import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-B4: reserva, bloqueio e transferência entre depósitos (ADR-0007 §2.8, §2.9 (e)). Tudo decide pelo perfil ANTES do
 * corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*. Só a empresa da sessão (RLS); depósito de unidade fora do
 * acesso do usuário some da leitura e dá 404 na escrita, igual ao inexistente (na transferência, os DOIS depósitos).
 * Significado das ações (F5-A1): criar = transferência e reserva manual; excluir = libera reserva manual e cancela
 * transferência em rascunho; editar = bloquear; aprovar = liberar bloqueio. Valor da transferência (estimado e real) só
 * para quem pode ver custo (R-F5-08).
 */
const UNIT = 'F5-B4: só depósitos da empresa e das unidades do usuário; de outra empresa ou unidade → 404.';
const COST = 'Valor só com inventory.edit, purchases.view ou leitura do financeiro sem "só os seus" (R-F5-08, R-F5-20).';

export const inventoryHoldsTransfersRouteAccess: RouteAccessFragment = {
  name: 'f5-reservas-transferencias',
  routes: {
    'GET /api/inventory/v2/reservations': deny([['inventory', 'view']], `${UNIT} created_at DESC, id DESC.`),
    'POST /api/inventory/v2/reservations': deny([['inventory', 'create']], `${UNIT} Reserva manual idempotente; sem disponível → 409 INVENTORY_INSUFFICIENT_STOCK.`),
    'POST /api/inventory/v2/reservations/:id/release': deny([['inventory', 'delete']], `${UNIT} Só reserva manual (venda e OS liberam pelo documento).`),
    'GET /api/inventory/v2/blocks': deny([['inventory', 'view']], `${UNIT} created_at DESC, id DESC.`),
    'POST /api/inventory/v2/blocks': deny([['inventory', 'edit']], `${UNIT} Idempotente; sem disponível → 409 INVENTORY_INSUFFICIENT_STOCK.`),
    'POST /api/inventory/v2/blocks/:id/release': deny([['inventory', 'approve']], `${UNIT} Liberar é linha nova, uma vez só.`),
    'GET /api/inventory/v2/transfers': deny([['inventory', 'view']], `${UNIT} Origem e destino visíveis. ${COST}`),
    'GET /api/inventory/v2/transfers/:id': deny([['inventory', 'view']], `${UNIT} ${COST}`),
    'POST /api/inventory/v2/transfers': deny([['inventory', 'create']], `${UNIT} Idempotente; origem = destino → 422.`),
    'GET /api/inventory/v2/transfers/:id/preview': deny([['inventory', 'create']], `${UNIT} Valor estimado fora do previewHash. ${COST}`),
    'POST /api/inventory/v2/transfers/:id/complete': deny([['inventory', 'create']], `${UNIT} previewHash velho → 409 INVENTORY_PREVIEW_STALE; atômica (saída e entrada na mesma transação).`),
    'POST /api/inventory/v2/transfers/:id/cancel': deny([['inventory', 'delete']], `${UNIT} Só rascunho.`),
  },
};
