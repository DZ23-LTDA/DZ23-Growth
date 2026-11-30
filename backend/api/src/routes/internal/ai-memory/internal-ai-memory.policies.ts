import type { ProtectedRoutePolicy } from '../../../security/index.js';

export const internalAiMemoryIndexPolicy: ProtectedRoutePolicy = {
  method: 'POST',
  path: '/api/internal/ai-memory/index',
  mode: 'permission',
  description: 'Internal AI memory index contract. Not registered publicly by default.',
  permission: {
    permission: 'ai:memory:index',
    context: (request) => {
      return {
        tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? '',
        ...(request.membershipContext?.companyId
          ? { companyId: request.membershipContext.companyId }
          : request.actor?.companyId
            ? { companyId: request.actor.companyId }
            : {}),
      };
    },
  },
};

export const internalAiMemorySearchPolicy: ProtectedRoutePolicy = {
  method: 'POST',
  path: '/api/internal/ai-memory/search',
  mode: 'permission',
  description: 'Internal AI memory search contract. Not registered publicly by default.',
  permission: {
    permission: 'ai:memory:read',
    context: (request) => {
      return {
        tenantId: request.membershipContext?.tenantId ?? request.actor?.tenantId ?? '',
        ...(request.membershipContext?.companyId
          ? { companyId: request.membershipContext.companyId }
          : request.actor?.companyId
            ? { companyId: request.actor.companyId }
            : {}),
      };
    },
  },
};
