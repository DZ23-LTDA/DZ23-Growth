import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type {
  ActorRole,
  AuthenticatedActor,
  AuthorizationDecision,
  RbacPolicyContext,
} from './rbac.types.js';
import type { Permission, PermissionScope } from '../permissions/index.js';
import type { MembershipContext, MembershipRole } from '../../membership/index.js';

export class RbacPolicyEvaluator {
  evaluate(
    actor: AuthenticatedActor,
    permission: Permission,
    context: RbacPolicyContext,
  ): AuthorizationDecision {
    const membershipContext = context.membershipContext ?? actor.membershipContext;
    if (membershipContext) {
      const membershipValidation = validateMembership(actor, context, membershipContext, permission);
      if (!membershipValidation.allowed) {
        return membershipValidation;
      }
      actor = {
        ...actor,
        role: effectiveActorRole(actor.role, membershipContext),
        tenantId: membershipContext.tenantId,
        companyIds: membershipContext.allowedCompanyIds,
        ...(membershipContext.companyId ? { companyId: membershipContext.companyId } : {}),
      };
    }

    const permissionScope = context.scope ?? scopeForContext(context);

    if (permission === 'sofia:forget:physical_delete' || context.physicalDeleteRequested === true) {
      return denied(actor.role, permission, permissionScope, 'RBAC_PHYSICAL_DELETE_BLOCKED');
    }

    if (!actor.id.trim()) {
      return denied(actor.role, permission, permissionScope, 'RBAC_ACTOR_REQUIRED');
    }

    if (actor.role === 'system') {
      return context.systemOperation === true
        ? allowed(actor.role, permission, 'system')
        : denied(actor.role, permission, 'system', 'RBAC_SYSTEM_OPERATION_REQUIRED');
    }

    if (actor.role === 'platform_owner') {
      if (isTenantWide(permission) && context.explicitAllowTenantWide !== true) {
        return denied(actor.role, permission, permissionScope, 'RBAC_TENANT_WIDE_EXPLICIT_ALLOW_REQUIRED');
      }

      return allowed(actor.role, permission, permissionScope);
    }

    if (isPlatformPermission(permission)) {
      return denied(actor.role, permission, 'system', 'RBAC_PLATFORM_ROLE_REQUIRED');
    }

    if (!actor.tenantId || actor.tenantId !== context.tenantId) {
      return denied(actor.role, permission, permissionScope, 'RBAC_TENANT_MISMATCH');
    }

    if (isTenantWide(permission)) {
      if (actor.role === 'tenant_owner' && context.explicitAllowTenantWide === true) {
        return allowed(actor.role, permission, 'tenant');
      }

      return denied(actor.role, permission, 'tenant', 'RBAC_TENANT_WIDE_DENIED');
    }

    if (actor.role === 'tenant_owner') {
      return allowed(actor.role, permission, permissionScope);
    }

    if (actor.role === 'tenant_admin') {
      if (permission === 'sofia:forget:memory_document') {
        return denied(actor.role, permission, permissionScope, 'RBAC_PERMISSION_DENIED');
      }

      return allowed(actor.role, permission, permissionScope);
    }

    if (actor.role === 'manager') {
      if (!canManagerUse(permission)) {
        return denied(actor.role, permission, permissionScope, 'RBAC_PERMISSION_DENIED');
      }

      if (!context.companyId) {
        return denied(actor.role, permission, 'company', 'RBAC_COMPANY_REQUIRED');
      }

      return actorHasCompany(actor, context.companyId)
        ? allowed(actor.role, permission, 'company')
        : denied(actor.role, permission, 'company', 'RBAC_COMPANY_MISMATCH');
    }

    if (actor.role === 'operator') {
      if (!canOperatorUse(permission)) {
        return denied(actor.role, permission, permissionScope, 'RBAC_PERMISSION_DENIED');
      }

      if (!context.companyId) {
        return denied(actor.role, permission, 'company', 'RBAC_COMPANY_REQUIRED');
      }

      return actorHasCompany(actor, context.companyId)
        ? allowed(actor.role, permission, 'company')
        : denied(actor.role, permission, 'company', 'RBAC_COMPANY_MISMATCH');
    }

    if (actor.role === 'viewer') {
      if (!canViewerUse(permission)) {
        return denied(actor.role, permission, permissionScope, 'RBAC_PERMISSION_DENIED');
      }

      if (!context.companyId) {
        return denied(actor.role, permission, 'company', 'RBAC_COMPANY_REQUIRED');
      }

      return actorHasCompany(actor, context.companyId)
        ? allowed(actor.role, permission, 'company')
        : denied(actor.role, permission, 'company', 'RBAC_COMPANY_MISMATCH');
    }

    return denied(actor.role, permission, permissionScope, 'RBAC_PERMISSION_DENIED');
  }
}

function validateMembership(
  actor: AuthenticatedActor,
  context: RbacPolicyContext,
  membershipContext: MembershipContext,
  permission: Permission,
): AuthorizationDecision {
  const permissionScope = context.scope ?? scopeForContext(context);

  if (actor.id !== membershipContext.actorId) {
    return denied(actor.role, permission, permissionScope, 'RBAC_MEMBERSHIP_ACTOR_MISMATCH');
  }

  if (context.tenantId !== membershipContext.tenantId || (actor.tenantId && actor.tenantId !== membershipContext.tenantId)) {
    return denied(actor.role, permission, permissionScope, 'RBAC_MEMBERSHIP_TENANT_MISMATCH');
  }

  if (context.companyId && !membershipContext.allowedCompanyIds.includes(context.companyId)) {
    return denied(actor.role, permission, 'company', 'RBAC_MEMBERSHIP_COMPANY_DENIED');
  }

  if (context.businessUnitId && !membershipContext.allowedBusinessUnitIds?.includes(context.businessUnitId)) {
    return denied(actor.role, permission, 'company', 'RBAC_MEMBERSHIP_BUSINESS_UNIT_DENIED');
  }

  if (
    actor.role === 'platform_owner'
    && membershipContext.tenantRole !== 'platform_owner'
    && membershipContext.companyRole !== 'platform_owner'
  ) {
    return denied(actor.role, permission, permissionScope, 'RBAC_MEMBERSHIP_PLATFORM_REQUIRED');
  }

  if (
    actor.role === 'system'
    && membershipContext.tenantRole !== 'system'
    && membershipContext.companyRole !== 'system'
  ) {
    return denied(actor.role, permission, permissionScope, 'RBAC_MEMBERSHIP_SYSTEM_REQUIRED');
  }

  return allowed(actor.role, permission, permissionScope);
}

function allowed(actorRole: ActorRole, requiredPermission: Permission, permissionScope: PermissionScope): AuthorizationDecision {
  return {
    allowed: true,
    reasonCode: 'RBAC_ALLOWED',
    requiredPermission,
    actorRole,
    permissionScope,
  };
}

function denied(
  actorRole: ActorRole,
  requiredPermission: Permission,
  permissionScope: PermissionScope,
  reasonCode: string,
): AuthorizationDecision {
  return {
    allowed: false,
    reasonCode,
    requiredPermission,
    actorRole,
    permissionScope,
  };
}

function scopeForContext(context: RbacPolicyContext): PermissionScope {
  if (context.systemOperation) {
    return 'system';
  }

  return context.companyId ? 'company' : 'tenant';
}

function isTenantWide(permission: Permission): boolean {
  return permission === 'sofia:forget:tenant';
}

function isPlatformPermission(permission: Permission): boolean {
  return permission === 'platform:read' || permission === 'platform:admin';
}

/**
 * The single list of what a company-scoped role may do.
 *
 * There used to be two: this evaluator, which decides, and permissionsForRole()
 * in the login handler, which tells the browser what it was granted. They
 * disagreed. An operator's token advertised five read-only permissions while
 * this file accepted eight — including workspace:data:write and storage:upload.
 * A token that understates its own power is not a smaller risk than one that
 * overstates it: every reader of that token, human or code, reasons from a list
 * that is not what the server enforces.
 *
 * permissionsForRole() now reads this table, and
 * role-permission-declaration.test.ts fails if a role is added here without the
 * declaration following.
 */
export const COMPANY_ROLE_PERMISSIONS: Record<'manager' | 'operator' | 'viewer', readonly Permission[]> = {
  manager: [
    'user:read:self',
    'sofia:forget:conversation',
    'sofia:forget:customer',
    'company:read',
    'billing:read',
    'workspace:data:read',
    'workspace:data:write',
    'storage:upload',
    'storage:read',
    'ai:memory:index',
    'ai:memory:read',
    'sofia:memory:index',
    'sofia:memory:read',
  ],
  operator: [
    'user:read:self',
    'company:read',
    'workspace:data:read',
    'workspace:data:write',
    'storage:upload',
    'storage:read',
    'ai:memory:read',
    'sofia:memory:read',
  ],
  /**
   * Read-only, and nothing else. The evaluator had no `viewer` branch at all, so
   * the role fell through to the final deny and could not read a single thing —
   * while the login handed it a token declaring these three. A role named
   * "somente leitura" that cannot read is a defect, not a policy.
   */
  viewer: [
    'user:read:self',
    'company:read',
    'workspace:data:read',
  ],
};

function canManagerUse(permission: Permission): boolean {
  return COMPANY_ROLE_PERMISSIONS.manager.includes(permission);
}

function canOperatorUse(permission: Permission): boolean {
  return COMPANY_ROLE_PERMISSIONS.operator.includes(permission);
}

function canViewerUse(permission: Permission): boolean {
  return COMPANY_ROLE_PERMISSIONS.viewer.includes(permission);
}

function actorHasCompany(actor: AuthenticatedActor, companyId: string): boolean {
  return actor.companyId === companyId || actor.companyIds?.includes(companyId) === true;
}

function effectiveActorRole(claimRole: ActorRole, membershipContext: MembershipContext): ActorRole {
  const membershipRole = effectiveMembershipRole(membershipContext.tenantRole, membershipContext.companyRole);
  const membershipActorRole = membershipRoleToActorRole(membershipRole);

  return roleRank(claimRole) <= roleRank(membershipActorRole) ? claimRole : membershipActorRole;
}

function membershipRoleToActorRole(role: MembershipRole): ActorRole {
  if (role === 'company_owner' || role === 'company_admin') {
    return 'manager';
  }

  if (role === 'lawyer' || role === 'accountant') {
    return 'operator';
  }

  if (role === 'platform_owner') {
    return 'platform_owner';
  }

  if (role === 'system') {
    return 'system';
  }

  return role;
}

function roleRank(role: ActorRole): number {
  const rank: Record<ActorRole, number> = {
    viewer: 1,
    operator: 2,
    manager: 3,
    tenant_admin: 4,
    tenant_owner: 5,
    system: 6,
    platform_owner: 7,
  };

  return rank[role];
}
