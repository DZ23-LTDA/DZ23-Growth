import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-K4: o toque da pessoa no que uma IA preparou. Só sessão (`authKind = 'sessao'`), conferida antes do corpo: token e chave → 401. */
export const connectionOperationRouteAccess: RouteAccessFragment = {
  name: 'f7-operacoes-conexao',
  routes: {
    'GET /api/connection-operations/:id': reason('self', 'O pedido da própria pessoa, na empresa da sessão; o pedido sem resultado, também quem o perfil deixa fazer a mesma ação. Outro caso → 404.'),
    'POST /api/connection-operations/:id/confirm': reason('self', 'Só quem pediu confirma; a rota da ação confere o perfil dela de novo. Outro caso → 404.'),
    'POST /api/connection-operations/:id/resolve': reason('self', 'Só o pedido sem resultado, por quem pediu ou por quem o perfil deixa fazer a mesma ação, conferido pela rota dela. Outro caso → 404.'),
  },
};
