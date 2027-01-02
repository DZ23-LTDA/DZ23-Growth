import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** SEG-13: as chaves de API que a própria pessoa criou, para ela decidir na troca da senha. Nome e final da chave, nunca o segredo. */
export const ownApiKeysRouteAccess: RouteAccessFragment = {
  name: 'f7-chaves-da-pessoa',
  routes: {
    'GET /api/auth/own-api-keys': reason('self', 'A própria pessoa, com a sessão aberta: só as chaves de API que ela criou, sem o segredo.'),
  },
};
