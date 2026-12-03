import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F3-F1: cartão de saúde das integrações. Antes de tudo, sessão, empresa da sessão, RBAC e o perfil:
 * `settings.view` para ver os cartões (modo e última verificação, sem segredo) e `settings.edit` para
 * "Verificar agora" (1 por minuto por provedor e empresa; a verificação nunca gera custo).
 */
export const integrationHealthRouteAccess: RouteAccessFragment = {
  name: 'f3-saude-integracoes',
  routes: {
    'GET /api/integrations/providers': deny([['settings', 'view']], 'F3-F1: modo e saúde dos provedores da empresa da sessão; não chama provedor nenhum.'),
    'POST /api/integrations/providers/:id/check': deny([['settings', 'edit']], 'F3-F1: verificação sem custo (nunca consulta paga), prazo de 5 s, 1 por minuto por provedor e empresa; grava e audita na mesma transação.'),
  },
};
