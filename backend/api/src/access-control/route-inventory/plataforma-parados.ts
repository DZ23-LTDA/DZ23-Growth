import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

const PLATFORM = 'Administração master: platform:admin com sessão forte recente, fora do perfil de uma empresa; só códigos, sem dado de cliente.';

/** O lugar único do que parou nas filas e a repetição segura. */
export const stoppedWorkRouteAccess: RouteAccessFragment = {
  name: 'f7-plataforma-parados',
  routes: {
    'GET /api/platform/stopped': reason('platform', PLATFORM),
    'POST /api/platform/stopped/:queue/:id/retry': reason('platform', PLATFORM),
  },
};
