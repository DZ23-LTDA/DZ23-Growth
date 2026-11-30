import type { ProtectedRoutePolicy } from '../../../security/index.js';

export const internalUserMeContextPolicy: ProtectedRoutePolicy = {
  method: 'GET',
  path: '/api/internal/users/me/context',
  mode: 'permission',
  description: 'Internal current user context validation. Not registered publicly by default.',
  permission: {
    permission: 'user:read:self',
    context: (request) => ({
      tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? '',
      ...(request.membershipContext?.companyId
        ? { companyId: request.membershipContext.companyId }
        : request.actor?.companyId ? { companyId: request.actor.companyId } : {}),
    }),
  },
};

