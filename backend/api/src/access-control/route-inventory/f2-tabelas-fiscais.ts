import { reason } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F2-A5: consulta das tabelas fiscais de referência (NCM, CEST, NBS, cClassTrib). `public` não
 * serve: a rota exige sessão (limite de 30/min por usuário e leitura no escopo do inquilino). Também
 * não é dado da empresa, então não passa pelo perfil de acesso: qualquer membro consulta.
 */
const FISCAL_LOOKUP = 'F2-A5: consulta de tabela pública, nada da empresa (código e descrição oficiais de NCM, CEST, NBS e cClassTrib); só exige sessão.';

export const fiscalReferenceRouteAccess: RouteAccessFragment = {
  name: 'f2-tabelas-fiscais',
  routes: {
    'GET /api/lookups/fiscal-codes': reason('member', FISCAL_LOOKUP),
    'GET /api/lookups/fiscal-codes/:type/:code': reason('member', FISCAL_LOOKUP),
  },
};
