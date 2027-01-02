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
    'GET /api/fiscal/v2/tax-rules/icms-base': deny([['fiscal_setup', 'view']], 'PEND-257: escolha por estado sobre a CBS e o IBS na base do ICMS, atos dos estados e exemplo.'),
    'POST /api/fiscal/v2/tax-rules/icms-base': deny([['fiscal_setup', 'edit']], 'PEND-257: grava a escolha do estado, do dia informado em diante (nunca no passado), com quem decidiu e o motivo. A exceção à orientação do estado exige também ser dono da empresa ou contador (conferido na rota).'),
    'POST /api/fiscal/v2/tax-rules/:ruleId/validate': deny([['fiscal_setup', 'edit']], 'F4-I5: validar grava versão nova com quem validou; só regra configurada pela empresa.'),
  },
};
