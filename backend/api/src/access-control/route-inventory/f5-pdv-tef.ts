import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F5-D4: maquininha/TEF do PDV (ADR-0008 §2.2 e §2.3). Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a
 * ação recebe 403 ACCESS_*.
 *   - ver (estado da conexão, lista e detalhe das cobranças): caixa (pos): ver; "só os seus" vê só as cobranças dos turnos que
 *     abriu (lista filtrada; detalhe de turno alheio → 403 ACCESS_OWN_ONLY);
 *   - cobrar, consultar a maquininha e desfazer cobrança SEM venda: caixa (pos): criar, no turno que a pessoa abriu ("só os
 *     seus" pelo dono do turno; turno alheio → 403 ACCESS_OWN_ONLY). Cobrança de venda gravada só volta pelo cancelamento da
 *     venda (pos.delete, D3).
 * Só a empresa da sessão e as unidades da sessão (RLS); cobrança ou turno de outra empresa → 404 igual ao inexistente.
 */
const OWN = 'F5-D4: "só os seus" pelo dono do turno (ADR-0008 H13); turno alheio → 403 ACCESS_OWN_ONLY; outra empresa → 404.';

export const posTefRouteAccess: RouteAccessFragment = {
  name: 'f5-pdv-tef',
  routes: {
    'GET /api/pos/v2/tef/connection': deny([['pos', 'view']], 'F5-D4: estado honesto da maquininha ("pronto, aguardando credencial" sem provedor).'),
    'GET /api/pos/v2/tef/transactions': deny([['pos', 'view']], `${OWN} A lista do "só os seus" vem filtrada.`),
    'GET /api/pos/v2/tef/transactions/:id': deny([['pos', 'view']], OWN),
    // Correção O8 (P-D7-b): resumo do turno para o fechamento; aqui "só os seus" no turno alheio → 404 (igual ao inexistente).
    'GET /api/pos/v2/tef/shifts/:shiftId/summary': deny([['pos', 'view']],
      'Correção O8 (P-D7-b): "só os seus" pelo dono do turno; turno alheio ou de outra empresa → 404 POS_TEF_SHIFT_NOT_FOUND; feeCents só para quem vê a conciliação de cartões.'),
    'POST /api/pos/v2/tef/transactions': deny([['pos', 'create']], `${OWN} Idempotente (idempotencyKey 16–128; outro corpo → 409 POS_TEF_IDEMPOTENCY_CONFLICT).`),
    'POST /api/pos/v2/tef/transactions/:id/check': deny([['pos', 'create']], `${OWN} Só leitura na maquininha; grava o resultado.`),
    'POST /api/pos/v2/tef/transactions/:id/cancel': deny([['pos', 'create']], `${OWN} Só cobrança sem venda (com venda → 409 POS_TEF_LINKED_TO_SALE).`),
  },
};
