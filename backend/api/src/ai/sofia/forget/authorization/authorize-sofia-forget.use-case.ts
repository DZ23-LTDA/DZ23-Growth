import { permissionForForgetScope } from './sofia-forget-authorization.types.js';
import { RbacPolicyEvaluator } from '../../../../security/index.js';

import type { SofiaForgetRequest } from '../sofia-forget.types.js';
import type { SofiaForgetAuthorizationResult } from './sofia-forget-authorization.types.js';
import type { AuthenticatedActor } from '../../../../security/index.js';

export class AuthorizeSofiaForgetUseCase {
  constructor(private readonly evaluator = new RbacPolicyEvaluator()) {}

  execute(input: SofiaForgetRequest): SofiaForgetAuthorizationResult {
    const requiredPermission = permissionForForgetScope(input.scope);
    const context = input.authorization;

    if (!context) {
      return denied(requiredPermission, 'SOFIA_FORGET_AUTHORIZATION_REQUIRED', 'Sofia forget requires authorization context.');
    }

    if (!context.userId.trim()) {
      return denied(requiredPermission, 'SOFIA_FORGET_USER_REQUIRED', 'Sofia forget authorization requires userId.');
    }

    if (context.tenantId !== input.tenantId) {
      return denied(requiredPermission, 'SOFIA_FORGET_TENANT_MISMATCH', 'Sofia forget authorization tenant mismatch.');
    }

    const actor = actorFromContext(context);
    const decision = this.evaluator.evaluate(actor, requiredPermission, {
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      ...(typeof input.explicitAllowTenantWide === 'boolean' ? { explicitAllowTenantWide: input.explicitAllowTenantWide } : {}),
      ...(typeof input.physicalDeleteRequested === 'boolean' ? { physicalDeleteRequested: input.physicalDeleteRequested } : {}),
      ...(typeof context.systemOperation === 'boolean' ? { systemOperation: context.systemOperation } : {}),
    });

    if (!decision.allowed) {
      return denied(
        requiredPermission,
        decision.reasonCode,
        `Sofia forget denied by RBAC: ${decision.reasonCode}.`,
        decision.actorRole,
      );
    }

    return {
      allowed: true,
      requiredPermission,
      actorRole: decision.actorRole,
    };
  }
}

function actorFromContext(context: NonNullable<SofiaForgetRequest['authorization']>): AuthenticatedActor {
  if (context.actor) {
    return context.actor;
  }

  return {
    id: context.userId,
    role: context.role ?? 'tenant_owner',
    tenantId: context.tenantId,
    ...(context.companyId ? { companyId: context.companyId, companyIds: [context.companyId] } : {}),
    permissions: context.permissions,
  };
}

function denied(
  requiredPermission: SofiaForgetAuthorizationResult['requiredPermission'],
  code: string,
  reason: string,
  actorRole?: SofiaForgetAuthorizationResult['actorRole'],
): SofiaForgetAuthorizationResult {
  return {
    allowed: false,
    requiredPermission,
    ...(actorRole ? { actorRole } : {}),
    code,
    reason,
  };
}
