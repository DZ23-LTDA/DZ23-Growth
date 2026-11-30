import { createTenantContextFromRequest } from '../../../composition/index.js';
import { applyInternalRoutePolicy, internalSuccess } from '../internal-route.helpers.js';
import { internalUserMeContextPolicy } from './internal-users.policies.js';

import { effectiveMembershipRole } from '../../../membership/context/effective-role.js';
import type { FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../../core/responses.js';

export type InternalUserMeContextResult = {
  userId: string;
  name: string;
  status: string;
  tenantId: string;
  companyIds: string[];
  effectiveRole: string;
  requestId: string;
};

export async function handleInternalUserMeContext(
  request: FastifyRequest,
): Promise<SuccessResponse<InternalUserMeContextResult>> {
  applyInternalRoutePolicy(request, internalUserMeContextPolicy);
  const tenantContext = createTenantContextFromRequest(request);

  if (!request.userContext || !request.membershipContext || !request.actor) {
    throw new InternalUserMeContextError('USER_CONTEXT_REQUIRED', 'Authenticated user context is required.');
  }

  const role = effectiveMembershipRole(request.membershipContext.tenantRole, request.membershipContext.companyRole);

  return internalSuccess(request, {
    userId: request.userContext.userId,
    name: request.userContext.profile.displayName ?? request.userContext.userId,
    status: request.userContext.status,
    tenantId: tenantContext.identity.tenantId,
    companyIds: [...request.membershipContext.allowedCompanyIds],
    effectiveRole: role,
    requestId: request.id,
  });
}

class InternalUserMeContextError extends Error {
  readonly statusCode = 401;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'InternalUserMeContextError';
  }
}

