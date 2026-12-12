import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4: conexão da Focus NFe com o RNTRC do transportador (opcional). Mesma regra das outras conexões:
 * só dono/administrador grava (requireIntegrationScope); token e RNTRC ficam só no cofre cifrado da conexão.
 */
export const focusConnectionRouteAccess: RouteAccessFragment = {
  name: 'f4-conexao-focus',
  routes: {
    'PUT /api/integration-connections/focus_nfe/credentials': reason('role', 'Só dono/administrador (requireIntegrationScope: papel da empresa ou do inquilino) gravam o token e o RNTRC cifrados; a resposta não devolve nenhum dos dois.'),
  },
};
