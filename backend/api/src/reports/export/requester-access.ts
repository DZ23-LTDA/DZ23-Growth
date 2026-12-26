import type { AccessService } from '../../access-control/access.service.js';
import type { ReportExportBackend } from './export.repository.js';
import type { RequesterAccessResolver } from './export.service.js';

/** Acesso ATUAL de quem pediu: o vínculo ativo lido no banco (papel e unidades) e o perfil pelo `AccessService`. */
export function postgresRequesterAccess<Tx>(backend: ReportExportBackend<Tx>, access: Pick<AccessService, 'effectiveFor'>): RequesterAccessResolver {
  return async (scope, userId) => {
    // Leitura curta e própria; o perfil é lido depois (nunca dentro de outra transação aberta).
    const membership = await backend.transaction(scope, (tx) => backend.repository.requesterMembership(tx, scope, userId));
    if (!membership) return null;
    const effective = await access.effectiveFor(scope.tenantId, scope.companyId, userId, { activeTenantRole: membership.tenantRole, companyRole: membership.companyRole });
    return { access: effective, businessUnitIds: membership.businessUnitIds };
  };
}
