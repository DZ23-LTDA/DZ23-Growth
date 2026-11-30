import { permissionForForgetScope } from '../../../ai/sofia/index.js';

import type { SofiaForgetScope } from '../../../ai/sofia/index.js';
import type { ProtectedRoutePolicy } from '../../../security/index.js';

export function internalSofiaForgetPolicyForScope(scope: SofiaForgetScope): ProtectedRoutePolicy {
  return {
    method: 'POST',
    path: '/api/internal/sofia/forget',
    mode: 'permission',
    description: `Internal Sofia forget ${scope} contract. Not registered publicly by default.`,
    permission: {
      permission: permissionForForgetScope(scope),
      context: (request) => {
        const body = request.body as {
          tenantId?: string;
          companyId?: string;
          explicitAllowTenantWide?: boolean;
          physicalDeleteRequested?: boolean;
        };

        return {
          tenantId: body.tenantId ?? '',
          ...(body.companyId ? { companyId: body.companyId } : {}),
          ...(typeof body.explicitAllowTenantWide === 'boolean'
            ? { explicitAllowTenantWide: body.explicitAllowTenantWide }
            : {}),
          ...(typeof body.physicalDeleteRequested === 'boolean'
            ? { physicalDeleteRequested: body.physicalDeleteRequested }
            : {}),
        };
      },
    },
  };
}
