import type { ProtectedRoutePolicy } from '../../../security/index.js';

export const internalCompanyContextPolicy: ProtectedRoutePolicy = {
  method: 'GET',
  path: '/api/internal/companies/:companyId/context',
  mode: 'permission',
  description: 'Internal company context validation. Not registered publicly by default.',
  permission: {
    permission: 'company:read',
    context: (request, params) => {
      const companyId = params.companyId;

      return {
        tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? '',
        ...(companyId ? { companyId } : {}),
      };
    },
  },
};
