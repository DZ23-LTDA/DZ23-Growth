import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-C6: comissão automática. Recurso `commissions` (A2): ver com `view` — concessão só "só os
 * seus" (vendedor) filtra lista, resumo e totais pelo dono da comissão (o usuário do vendedor);
 * pagar e cancelar pagamento com `approve` (financeiro). Perfil vazio: 403 antes do corpo.
 */
const VIEW = [['commissions', 'view']] as const;
const APPROVE = [['commissions', 'approve']] as const;

export const commissionsRouteAccess: RouteAccessFragment = {
  name: 'f2-comissoes',
  routes: {
    'GET /api/commissions': deny(VIEW, 'F2-C6: "só os seus" filtra lista e total pelo dono da comissão (usuário vinculado ao vendedor); filtrar pelo colega devolve vazio.'),
    'GET /api/commissions/summary': deny(VIEW, 'F2-C6: resumo por vendedor (prevista, liberada, paga); "só os seus" resume só as próprias, inclusive nos totais.'),
    'POST /api/commissions/payouts': deny(APPROVE, 'F2-C6: paga só o liberado e não pago; cria um título a pagar no financeiro; idempotente por idempotencyKey.'),
    'POST /api/commissions/payouts/:id/cancel': deny(APPROVE, 'F2-C6: só com o título a pagar ainda aberto; devolve as entradas a prevista.'),
  },
};
