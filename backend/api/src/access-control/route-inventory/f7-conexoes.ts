import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-K2: o que cada conexão pode. Só sessão de pessoa (`authKind = 'sessao'`), conferida antes do corpo: token e chave → 401. */
const COMPANY = 'F7-K2: só dono ou administrador da empresa, e com configurações: editar, conferidos antes do corpo.';

export const connectionPermissionRouteAccess: RouteAccessFragment = {
  name: 'f7-conexoes',
  routes: {
    'GET /api/connections/settings': reason('role', COMPANY),
    'PUT /api/connections/settings': reason('role', COMPANY),
    'GET /api/connections/:id/permissions': reason('self', 'A conexão da própria pessoa; dono e administrador, a de qualquer um da empresa. Outro caso → 404.'),
    'PUT /api/connections/:id/permissions': reason('self', 'Ligar mais funções: só a própria pessoa, até o perfil dela e com entrada recente. Limites: só dono ou administrador. Outro caso → 404.'),
    'POST /api/connections/:id/pause': reason('self', 'A própria pessoa ou quem administra. Outro caso → 404.'),
    'POST /api/connections/:id/resume': reason('self', 'Quem pausou ou quem administra, com entrada recente. Outro caso → 404.'),
    'GET /api/public/function-files': reason('public', 'F7-FIX-SEG-2: arquivo entregue a uma IA (?t=conteúdo cifrado, poucos minutos); a conexão e a pessoa são conferidas a cada pedido; qualquer falha é o mesmo 404; 30/min por IP.'),
  },
};
