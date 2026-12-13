import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * FIX-O9 (item 10): RNTRC do transportador por estabelecimento (`plugins/fiscal-carrier.ts`). Decide pelo perfil ANTES do
 * corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*; "só os seus" recebe 403 ACCESS_OWN_ONLY (configuração da
 * empresa inteira, `requireCompanyWideAccess`; escopo em `f4-own-scope.ts`). Nenhum recurso novo:
 *   - ler: configurações fiscais (fiscal_setup): ver;
 *   - gravar ou limpar: configurações fiscais (fiscal_setup): editar, com a trilha `fiscal_setup.carrier.rntrc`.
 * Só a empresa da sessão (RLS); estabelecimento de outra empresa → 404.
 */
export const fiscalCarrierRouteAccess: RouteAccessFragment = {
  name: 'f4-transportador',
  routes: {
    'GET /api/fiscal/v2/carrier-settings/:establishmentId': deny([['fiscal_setup', 'view']], 'FIX-O9: RNTRC do transportador do estabelecimento (8 dígitos ou nulo).'),
    'PUT /api/fiscal/v2/carrier-settings/:establishmentId': deny([['fiscal_setup', 'edit']],
      'FIX-O9: grava ou limpa o RNTRC do transportador (TRNTRC, 8 dígitos); trilha fiscal_setup.carrier.rntrc.'),
  },
};
