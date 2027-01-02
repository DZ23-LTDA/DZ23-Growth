import { deny, reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const PLATFORM = 'Administração master: platform:admin com sessão forte recente, fora do perfil de uma empresa.';

const OWNER = 'Só o dono: o banco devolve e fecha apenas pedidos de pessoas que estão inteiramente nas empresas dele; decidir exige identidade confirmada.';

/** Pedido de quem não reconhece o segundo fator da própria conta; a decisão é da administração master ou do dono da empresa. */
export const secondFactorRequestsRouteAccess: RouteAccessFragment = {
  name: 'f7-segundo-fator',
  routes: {
    'POST /api/auth/second-factor-requests': reason('public', 'Sem sessão: exige o desafio de login em andamento ou o link de recuperação; só registra o pedido.'),
    'POST /api/auth/second-factor-requests/cancel': reason('self', 'Só a recuperação da própria conta, pela sessão; não libera nada.'),
    'GET /api/platform/second-factor-requests': reason('platform', PLATFORM),
    'POST /api/platform/second-factor-requests/:id/resolve': reason('platform', PLATFORM),
    'GET /api/access/second-factor-policy': deny([['users', 'edit']], 'DEC-90'),
    'PUT /api/access/second-factor-policy': deny([['users', 'edit']], 'DEC-90'),
    'GET /api/access/second-factor-people': deny([['users', 'edit']], 'DEC-90'),
    'POST /api/access/second-factor-people/:userId/email-proof': deny([['users', 'edit']], 'DEC-90'),
    'GET /api/access/second-factor-requests': reason('role', OWNER),
    'POST /api/access/second-factor-requests/:id/resolve': reason('role', OWNER),
  },
};
