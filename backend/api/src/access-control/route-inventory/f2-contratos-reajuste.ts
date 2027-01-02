import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-D4: reajustes do contrato recorrente. Decide pelo perfil em `contracts` ANTES do corpo
 * (preValidation): perfil sem a ação recebe 403 ACCESS_* (o vendedor pronto não tem `contracts`).
 * Depois, o dono do contrato decide "só os seus" (de outro dono → 404 como o inexistente). Recusar e
 * editar o percentual só enquanto o reajuste está `proposto` (409 depois).
 */
const OWN = 'F2-D4: depois da ação, confere o dono do contrato ("só os seus": de outro dono → 404).';

export const contractAdjustmentsRouteAccess: RouteAccessFragment = {
  name: 'f2-contratos-reajuste',
  routes: {
    'GET /api/sales/contracts/:id/adjustments': deny([['contracts', 'view']], OWN),
    'POST /api/sales/contracts/:id/adjustments/:adjId/reject': deny([['contracts', 'edit']], `${OWN} Só enquanto proposto.`),
    'POST /api/sales/contracts/:id/adjustments/:adjId/edit': deny([['contracts', 'edit']], `${OWN} Só enquanto proposto; percentBp de −9.999 a 10.000.`),
    'POST /api/sales/contracts/:id/waiting-charge/due-date': deny([['contracts', 'edit']], `R-R27-B6-06: ${OWN} Só enquanto a cobrança espera o tipo de comprador.`),
    'POST /api/sales/contracts/:id/hand-charge': deny([['contracts', 'edit']], `${OWN} Só a cobrança à mão que a tarefa do mês pergunta.`),
  },
};
