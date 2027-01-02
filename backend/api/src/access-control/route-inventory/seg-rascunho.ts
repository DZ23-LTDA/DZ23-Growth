import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** SEG-13: a chave que abre, no navegador, o que a própria pessoa preenchia na empresa em que está. */
export const draftKeyRouteAccess: RouteAccessFragment = {
  name: 'f7-rascunho',
  routes: {
    'GET /api/auth/draft-key': reason('self', 'A própria pessoa, com a sessão aberta: chave dos rascunhos dela nesta empresa.'),
  },
};
