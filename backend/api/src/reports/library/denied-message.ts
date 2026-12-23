import { accessDeniedMessage } from '../../access-control/require-access.js';

import type { AccessDenialCode } from '../../access-control/access-policy.js';

/**
 * FIX-REV-C 1B-5: o texto do 403 de um relatório. No CMV, `ACCESS_SCOPE_DENIED` quer dizer "não vê custo" (`cmvAccess`); nos outros,
 * conta bancária ou centro de custo fora do perfil. O código da resposta não muda.
 */
export function reportDeniedMessage(reportKey: string, code: AccessDenialCode): string {
  return reportKey === 'cmv' && code === 'ACCESS_SCOPE_DENIED'
    ? 'Este relatório mostra o custo dos produtos, e o seu perfil não vê custo. Peça ao dono ou a um administrador um perfil que veja compras ou edite o estoque.'
    : accessDeniedMessage(code, { resource: 'reports', action: 'view' });
}