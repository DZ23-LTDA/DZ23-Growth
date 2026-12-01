import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-B5: consulta de crédito da pessoa. Antes do corpo, a rota exige `credit_checks.create` (POST,
 * consulta paga) ou `credit_checks.view` (GET, histórico): perfil vazio recebe 403. Depois, a pessoa
 * precisa ser visível para quem pede (view em customers/suppliers pelos papéis, "só os seus" pelo
 * dono) e `credit_checks` vale com o dono da pessoa — reconferido na transação com a pessoa travada.
 */
export const creditRouteAccess: RouteAccessFragment = {
  name: 'f2-credito',
  routes: {
    'POST /api/parties/:id/credit-checks': deny([['credit_checks', 'create']], 'F2-B5: consulta paga; exige confirmCost: true, ver a pessoa e credit_checks.create (vendedor só vê o resultado, não consulta). Consulta de menos de 30 dias é devolvida sem nova cobrança.'),
    'GET /api/parties/:id/credit-checks': deny([['credit_checks', 'view']], 'F2-B5: histórico só para quem tem credit_checks.view e vê a pessoa; a situação resumida (creditStatus) fica na pessoa para quem tem customers.view.'),
  },
};
