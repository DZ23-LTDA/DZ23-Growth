import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-E6: Pix Automático do contrato. Antes do corpo, a rota exige os DOIS recursos (contratos e cobranças;
 * perfil vazio: 403 ACCESS_*). Depois, sobre o CONTRATO: escopo de centro de custo e conta do perfil (fora
 * → 404, como inexistente) e "só os seus" pelo dono do contrato (403 ACCESS_OWN_ONLY). Sem PSP: 503
 * "Pronto, aguardando credencial". Os eventos do PSP (autorizado, recusado, cancelado) chegam pelo webhook
 * da E5, sem sessão.
 */
const RECORD = 'F3-E6: depois, o contrato precisa estar no escopo de centro de custo e conta do perfil (senão 404) e, em "só os seus", ser do ator (senão 403 ACCESS_OWN_ONLY).';

export const pixMandatesRouteAccess: RouteAccessFragment = {
  name: 'f3-pix-automatico',
  routes: {
    'POST /api/sales/contracts/:id/pix-mandate': deny([['contracts', 'edit'], ['charges', 'create']], `${RECORD} Sem PSP: 503 "Pronto, aguardando credencial".`),
    'GET /api/sales/contracts/:id/pix-mandate': deny([['contracts', 'view'], ['charges', 'view']], RECORD),
    'POST /api/finance/pix-mandates/:id/cancel': deny([['contracts', 'edit'], ['charges', 'delete']], RECORD),
  },
};
