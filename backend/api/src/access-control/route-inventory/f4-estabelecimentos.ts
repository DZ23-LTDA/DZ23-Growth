import { deny } from './builders.js';

import type { RouteAccessFragment } from './index.js';

/**
 * F4-A3: estabelecimentos (matriz e filiais) com CNPJ alfanumérico, IE, IM, município e fuso (ADR-0005).
 * Tudo decide pelo perfil ANTES do corpo (preValidation): perfil sem a ação recebe 403 ACCESS_*.
 *   - ler: configurações fiscais (fiscal_setup): ver;
 *   - gravar: configurações fiscais (fiscal_setup): editar. CNPJ trava depois da 1ª nota (409 ESTABLISHMENT_CNPJ_LOCKED).
 * Só a empresa da sessão (RLS); estabelecimento de outra empresa → 404. Escopo de perfil por estabelecimento: H6.
 */
const LOCK = 'F4-A3: CNPJ trava depois da primeira nota do estabelecimento (409 ESTABLISHMENT_CNPJ_LOCKED); matriz não desativa (409).';

export const establishmentsRouteAccess: RouteAccessFragment = {
  name: 'f4-estabelecimentos',
  routes: {
    'GET /api/establishments': deny([['fiscal_setup', 'view']]),
    'GET /api/establishments/:id': deny([['fiscal_setup', 'view']]),
    'POST /api/establishments': deny([['fiscal_setup', 'edit']], 'F4-A3: uma só matriz por empresa (409 ESTABLISHMENT_HEAD_OFFICE_EXISTS).'),
    'PATCH /api/establishments/:id': deny([['fiscal_setup', 'edit']], LOCK),
  },
};
