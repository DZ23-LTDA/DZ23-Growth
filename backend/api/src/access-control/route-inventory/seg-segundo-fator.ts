import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const PLATFORM = 'Administração master: platform:admin com sessão forte recente, fora do perfil de uma empresa.';

/** Pedido de quem não reconhece o segundo fator da própria conta; a decisão é só da administração master. */
export const secondFactorRequestsRouteAccess: RouteAccessFragment = {
  name: 'f7-segundo-fator',
  routes: {
    'POST /api/auth/second-factor-requests': reason('public', 'Sem sessão: exige o desafio de login em andamento ou o link de recuperação; só registra o pedido.'),
    'GET /api/platform/second-factor-requests': reason('platform', PLATFORM),
    'POST /api/platform/second-factor-requests/:id/resolve': reason('platform', PLATFORM),
  },
};
