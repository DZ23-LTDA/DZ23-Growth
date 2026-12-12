import { AuthPluginError } from './auth-errors.js';
import { RbacPolicyEvaluator } from '../rbac/index.js';

import type { FastifyRequest } from 'fastify';
import type { Permission } from '../permissions/index.js';
import type { RbacPolicyContext } from '../rbac/index.js';

export function optionalAuthentication(request: FastifyRequest): FastifyRequest['actor'] | undefined {
  return request.authenticated ? request.actor : undefined;
}

export function requireAuthentication(request: FastifyRequest): NonNullable<FastifyRequest['actor']> {
  if (!request.authenticated || !request.actor) {
    throw new AuthPluginError('AUTH_REQUIRED', 'Authentication is required.');
  }

  return request.actor;
}

export function requirePermission(
  request: FastifyRequest,
  permission: Permission,
  context: RbacPolicyContext,
  evaluator = new RbacPolicyEvaluator(),
): void {
  const actor = requireAuthentication(request);
  const decision = evaluator.evaluate(actor, permission, {
    ...context,
    ...(request.membershipContext ? { membershipContext: request.membershipContext } : {}),
  });

  if (!decision.allowed) {
    // FIX-O13 (item 5): a tela mostra esta mensagem (antes "Permission denied."); português e a próxima ação, como as ACCESS_*.
    throw new AuthPluginError('AUTH_PERMISSION_DENIED', 'Você não tem permissão para esta ação nesta empresa. Peça a quem administra a empresa para mudar o seu papel.', 403);
  }
}

export function requireRecentStrongAuthentication(
  request: FastifyRequest,
  options: { method?: string; maxAgeSeconds?: number; now?: Date } = {},
): void {
  requireAuthentication(request);
  const context = request.authContext;
  const method = options.method ?? 'webauthn';
  const maxAgeSeconds = options.maxAgeSeconds ?? 300;
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 30 || maxAgeSeconds > 900
    || !context?.authenticationMethods.includes(method)
    || !Number.isInteger(context.authenticatedAt)
    || context.authenticatedAt! > nowSeconds
    || nowSeconds - context.authenticatedAt! > maxAgeSeconds) {
    throw new AuthPluginError('AUTH_STEP_UP_REQUIRED', 'Recent strong authentication is required.', 403);
  }
}
