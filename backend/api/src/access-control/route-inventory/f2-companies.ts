import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-H1: rotas de empresas da F2. Criar empresa é do INQUILINO, não dado de uma empresa: não passa
 * pelo perfil de acesso da empresa da sessão, e sim pelo papel do vínculo com o inquilino.
 */
export const companiesRouteAccess: RouteAccessFragment = {
  name: 'f2-companies',
  routes: {
    'POST /api/companies/additional': reason(
      'role',
      'F2-H1: só dono ou administrador do inquilino (papel do vínculo com o inquilino, não o perfil da empresa) cria empresa no próprio inquilino.',
    ),
  },
};
