import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/** O número de telefone passou a ser de outra pessoa: separa o histórico de quem o tinha. */
export const numberChangedRouteAccess: RouteAccessFragment = {
  name: 'f7-numero-mudou-de-dono',
  routes: {
    'POST /api/inbox/conversations/:id/number-changed': deny([['inbox', 'edit']], 'SEG-13; vale para todas as conversas do número: só quem vê todas'),
  },
};
