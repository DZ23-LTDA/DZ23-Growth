import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** F7-K4: o toque da pessoa no que uma IA preparou. Só sessão (`authKind = 'sessao'`), conferida antes do corpo: token e chave → 401. */
export const connectionOperationRouteAccess: RouteAccessFragment = {
  name: 'f7-operacoes-conexao',
  routes: {
    'GET /api/connection-operations': reason('self', 'Só os pedidos que a pessoa fez e os que o perfil dela deixa fazer, na empresa da sessão. Os outros ficam fora da lista.'),
    'GET /api/connection-operations/:id': reason('self', 'Quem pediu vê o próprio pedido, na empresa da sessão. Se ele ficou sem resultado, ou se alguém já o resolveu, também o vê quem tem perfil para fazer a mesma ação. Para os outros, 404.'),
    'POST /api/connection-operations/:id/confirm': reason('self', 'Só quem pediu confirma; a rota da ação confere o perfil dela de novo. Outro caso → 404.'),
    'POST /api/connection-operations/:id/resolve': reason('self', 'Só o pedido sem resultado, por quem pediu ou por quem o perfil deixa fazer a mesma ação, conferido pela rota dela. Outro caso → 404.'),
  },
};
