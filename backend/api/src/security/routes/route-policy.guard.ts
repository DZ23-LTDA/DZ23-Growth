import { AuthPluginError } from '../auth/index.js';
import {
  optionalAuthentication,
  requireAuthentication,
  requirePermission,
} from '../auth/index.js';

import type { FastifyRequest } from 'fastify';
import type { ProtectedRoutePolicy } from './protected-route-policy.types.js';
import type { RbacPolicyContext } from '../rbac/index.js';

export function applyRoutePolicy(
  request: FastifyRequest,
  policy: ProtectedRoutePolicy | undefined,
  params: Record<string, string> = {},
): void {
  if (!policy) {
    throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Route is denied by default.', 403);
  }

  if (policy.mode === 'public') {
    return;
  }

  if (policy.mode === 'optional') {
    optionalAuthentication(request);
    return;
  }

  if (policy.mode === 'authenticated') {
    requireAuthentication(request);
    return;
  }

  if (!policy.permission) {
    throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Route permission policy is missing.', 403);
  }

  requirePermission(
    request,
    policy.permission.permission,
    resolveContext(request, policy.permission.context, params),
  );
}

function resolveContext(
  request: FastifyRequest,
  context: RbacPolicyContext | ((request: FastifyRequest, params: Record<string, string>) => RbacPolicyContext),
  params: Record<string, string>,
): RbacPolicyContext {
  return typeof context === 'function' ? context(request, params) : context;
}
