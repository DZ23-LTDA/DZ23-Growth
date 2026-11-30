import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type {
  AuthClaims,
  AuthContext,
  AuthContextProvider,
  AuthContextProviderOptions,
  AuthContextValidationResult,
} from '../claims/index.js';
import type { ActorRole, AuthenticatedActor } from '../rbac/index.js';
import type { MembershipContext, MembershipRole } from '../../membership/index.js';

const actorRoles: readonly ActorRole[] = [
  'platform_owner',
  'tenant_owner',
  'tenant_admin',
  'manager',
  'operator',
  'viewer',
  'system',
];

const tenantRoles: readonly ActorRole[] = [
  'tenant_owner',
  'tenant_admin',
  'manager',
  'operator',
  'viewer',
];

export class DefaultAuthContextProvider implements AuthContextProvider {
  fromClaims(claims: AuthClaims, now = new Date(), options: AuthContextProviderOptions = {}): AuthContext {
    const validation = this.validateClaims(claims, now, options);

    if (!validation.valid) {
      throw new AuthContextValidationError(validation.code ?? 'AUTH_CONTEXT_INVALID', validation.message ?? 'Invalid auth claims.');
    }

    const membershipContext = options.membershipContext;
    const role = membershipContext
      ? effectiveActorRoleFromMembership(claims.role, membershipContext)
      : claims.role;
    const companyIds = membershipContext
      ? membershipContext.allowedCompanyIds
      : claims.allowedCompanyIds.map((company) => company.companyId);
    const businessUnitIds = membershipContext
      ? (claims.allowedBusinessUnitIds ?? []).filter((id) => membershipContext.allowedBusinessUnitIds?.includes(id) === true)
      : [...(claims.allowedBusinessUnitIds ?? [])];

    return {
      actorId: claims.userId.trim(),
      tenantId: claims.tenantId.trim(),
      role,
      allowedRoles: [...claims.allowedRoles],
      companyIds,
      businessUnitIds,
      ...(membershipContext ? { membershipContext, membershipRole: effectiveMembershipRole(membershipContext.tenantRole, membershipContext.companyRole) } : {}),
      ...(claims.sessionId ? { sessionId: claims.sessionId } : {}),
      issuedAt: claims.issuedAt,
      expiresAt: claims.expiresAt,
      isPlatformActor: claims.isPlatformActor === true,
      isSystemActor: claims.isSystemActor === true,
      authenticationMethods: [...(claims.authenticationMethods ?? [])],
      ...(claims.authenticatedAt === undefined ? {} : { authenticatedAt: claims.authenticatedAt }),
    };
  }

  validateClaims(claims: AuthClaims, now = new Date(), options: AuthContextProviderOptions = {}): AuthContextValidationResult {
    const nowSeconds = Math.floor(now.getTime() / 1000);

    if (!claims.userId.trim()) {
      return invalid('AUTH_USER_REQUIRED', 'Auth claims require userId.');
    }

    if (!claims.tenantId.trim()) {
      return invalid('AUTH_TENANT_REQUIRED', 'Auth claims require tenantId.');
    }

    if (!isActorRole(claims.role)) {
      return invalid('AUTH_ROLE_INVALID', 'Auth claims role is invalid.');
    }

    if (!Array.isArray(claims.allowedRoles) || !claims.allowedRoles.every(isActorRole)) {
      return invalid('AUTH_ALLOWED_ROLES_INVALID', 'Auth claims allowedRoles are invalid.');
    }

    if (!claims.allowedRoles.includes(claims.role)) {
      return invalid('AUTH_ROLE_ESCALATION_DENIED', 'Auth role is not included in allowedRoles.');
    }

    if (!Number.isFinite(claims.issuedAt) || claims.issuedAt > nowSeconds) {
      return invalid('AUTH_ISSUED_AT_INVALID', 'Auth issuedAt is invalid.');
    }

    if (!Number.isFinite(claims.expiresAt) || claims.expiresAt <= nowSeconds) {
      return invalid('AUTH_EXPIRED', 'Auth claims are expired.');
    }

    if (claims.authenticationMethods !== undefined && (!Array.isArray(claims.authenticationMethods)
      || claims.authenticationMethods.some((method) => typeof method !== 'string' || !/^[a-z0-9_-]{2,32}$/u.test(method)))) {
      return invalid('AUTH_METHOD_INVALID', 'Authentication methods are invalid.');
    }
    if (claims.authenticatedAt !== undefined && (!Number.isInteger(claims.authenticatedAt)
      || claims.authenticatedAt > claims.issuedAt)) {
      return invalid('AUTH_TIME_INVALID', 'Authentication time is invalid.');
    }

    if (!Array.isArray(claims.allowedCompanyIds)) {
      return invalid('AUTH_COMPANIES_INVALID', 'Auth claims allowedCompanyIds are invalid.');
    }

    if (claims.allowedCompanyIds.some((company) => !company.companyId.trim() || company.tenantId !== claims.tenantId)) {
      return invalid('AUTH_COMPANY_TENANT_MISMATCH', 'Auth company claims must belong to the tenant context.');
    }

    if (claims.allowedBusinessUnitIds !== undefined && (!Array.isArray(claims.allowedBusinessUnitIds)
      || claims.allowedBusinessUnitIds.some((id) => typeof id !== 'string' || !isUuid(id)))) {
      return invalid('AUTH_BUSINESS_UNITS_INVALID', 'Auth business unit claims are invalid.');
    }

    if (claims.role === 'platform_owner' && claims.isPlatformActor !== true) {
      return invalid('AUTH_PLATFORM_CLAIM_REQUIRED', 'platform_owner requires explicit platform claim.');
    }

    if (claims.role === 'system' && claims.isSystemActor !== true) {
      return invalid('AUTH_SYSTEM_CLAIM_REQUIRED', 'system requires explicit system claim.');
    }

    if (tenantRoles.includes(claims.role) && !claims.tenantId.trim()) {
      return invalid('AUTH_TENANT_REQUIRED', 'Tenant role requires tenantId.');
    }

    if (options.requireMembership && !options.membershipContext) {
      return invalid('AUTH_MEMBERSHIP_REQUIRED', 'Auth context requires membership.');
    }

    if (options.membershipContext) {
      const membershipValidation = validateMembershipContextAgainstClaims(claims, options.membershipContext);
      if (!membershipValidation.valid) {
        return membershipValidation;
      }
      if ((claims.allowedBusinessUnitIds ?? []).some((id) => !options.membershipContext!.allowedBusinessUnitIds?.includes(id))) {
        return invalid('AUTH_BUSINESS_UNIT_MEMBERSHIP_DENIED', 'Auth business unit claim is not present in the current membership.');
      }
    }

    return { valid: true };
  }

  toAuthenticatedActor(context: AuthContext, options: AuthContextProviderOptions = {}): AuthenticatedActor {
    const membershipContext = options.membershipContext ?? context.membershipContext;
    if (membershipContext) {
      return buildAuthenticatedActorFromMembership(context, membershipContext);
    }

    return {
      id: context.actorId,
      role: context.role,
      tenantId: context.tenantId,
      companyIds: context.companyIds,
      businessUnitIds: context.businessUnitIds,
      ...(context.companyIds[0] ? { companyId: context.companyIds[0] } : {}),
    };
  }
}

export function buildAuthenticatedActorFromMembership(
  context: AuthContext,
  membershipContext: MembershipContext,
): AuthenticatedActor {
  if (context.actorId !== membershipContext.actorId) {
    throw new AuthContextValidationError('AUTH_MEMBERSHIP_ACTOR_MISMATCH', 'Membership actor does not match auth context.');
  }

  if (context.tenantId !== membershipContext.tenantId) {
    throw new AuthContextValidationError('AUTH_MEMBERSHIP_TENANT_MISMATCH', 'Membership tenant does not match auth context.');
  }

  const membershipRole = effectiveMembershipRole(membershipContext.tenantRole, membershipContext.companyRole);
  const role = effectiveActorRoleFromMembership(context.role, membershipContext);
  const companyIds = membershipContext.allowedCompanyIds;

  return {
    id: context.actorId,
    role,
    tenantId: membershipContext.tenantId,
    companyIds,
    businessUnitIds: context.businessUnitIds,
    membershipRole,
    membershipContext,
    ...(membershipContext.companyId ? { companyId: membershipContext.companyId } : companyIds[0] ? { companyId: companyIds[0] } : {}),
  };
}

function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value); }

export class AuthContextValidationError extends Error {
  constructor(
    readonly code: string,
    message = 'Auth context validation failed.',
  ) {
    super(message);
    this.name = 'AuthContextValidationError';
  }

  toJSON(): { name: string; code: string; message: string } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
    };
  }
}

function invalid(code: string, message: string): AuthContextValidationResult {
  return { valid: false, code, message };
}

function isActorRole(value: unknown): value is ActorRole {
  return typeof value === 'string' && actorRoles.includes(value as ActorRole);
}

function validateMembershipContextAgainstClaims(
  claims: AuthClaims,
  membershipContext: MembershipContext,
): AuthContextValidationResult {
  if (membershipContext.actorId !== claims.userId.trim()) {
    return invalid('AUTH_MEMBERSHIP_ACTOR_MISMATCH', 'Membership actor does not match auth claims.');
  }

  if (membershipContext.tenantId !== claims.tenantId.trim()) {
    return invalid('AUTH_MEMBERSHIP_TENANT_MISMATCH', 'Membership tenant does not match auth claims.');
  }

  const claimCompanyIds = claims.allowedCompanyIds.map((company) => company.companyId);
  if (claimCompanyIds.some((companyId) => !membershipContext.allowedCompanyIds.includes(companyId))) {
    return invalid('AUTH_MEMBERSHIP_COMPANY_DENIED', 'Auth claims contain company outside membership.');
  }

  return { valid: true };
}

function effectiveActorRoleFromMembership(claimRole: ActorRole, membershipContext: MembershipContext): ActorRole {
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
