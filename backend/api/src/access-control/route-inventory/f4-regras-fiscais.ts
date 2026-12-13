import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-C1 + I5: regras tributárias da empresa (fonte, quem validou) e as pendentes de ato oficial. Perfil decide ANTES do corpo
 * (preValidation): ler com configurações fiscais (fiscal_setup): ver; o contador valida com fiscal_setup: editar (versão nova,
 * nunca edita a linha). Só a empresa da sessão (RLS).
 */
export const fiscalRulesRouteAccess: RouteAccessFragment = {
  name: 'f4-regras-fiscais',
  routes: {
    'GET /api/fiscal/v2/tax-rules': deny([['fiscal_setup', 'view']]),
    'POST /api/fiscal/v2/tax-rules/:ruleId/validate': deny([['fiscal_setup', 'edit']], 'F4-I5: validar grava versão nova com quem validou; só regra configurada pela empresa.'),
  },
};
