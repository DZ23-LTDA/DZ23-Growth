import { InternalServiceAuthError } from './internal-service-auth.errors.js';

import type { FastifyRequest } from 'fastify';
import type { InternalServiceIdentity } from './internal-service-auth.types.js';

export function requireInternalService(request: FastifyRequest): InternalServiceIdentity {
  if (!request.isInternalService || !request.internalService) {
    throw new InternalServiceAuthError(
      'INTERNAL_SERVICE_AUTH_REQUIRED',
      'Internal service authentication is required.',
    );
  }

  return request.internalService;
}
