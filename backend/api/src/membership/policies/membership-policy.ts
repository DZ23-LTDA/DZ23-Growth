import {
  companyMembershipRoles,
  membershipRoles,
  membershipStatuses,
} from '../context/index.js';

import type {
  CompanyMembership,
  MembershipContext,
  MembershipRole,
  MembershipStatus,
  MembershipValidationResult,
  TenantMembership,
} from '../context/index.js';

const activeStatus: MembershipStatus = 'active';
const tenantRoles = new Set<MembershipRole>(['tenant_owner', 'tenant_admin', 'system', 'platform_owner']);
const companyRoles = new Set<MembershipRole>(companyMembershipRoles);

export class MembershipPolicy {
  validateTenantMembership(
    membership: TenantMembership | undefined,
    input: { actorId: string; tenantId: string },
  ): MembershipValidationResult {
    const baseValidation = validateIdentity(input.actorId, input.tenantId);
    if (!baseValidation.valid) {
      return baseValidation;
    }

    if (!membership) {
      return invalid('MEMBERSHIP_TENANT_NOT_FOUND', 'Tenant membership was not found.');
    }

    if (membership.actorId !== input.actorId || membership.tenantId !== input.tenantId) {
      return invalid('MEMBERSHIP_ACTOR_NOT_MEMBER', 'Actor does not belong to the requested tenant.');
    }

    return this.validateMembershipShape(membership);
  }

  validateCompanyMembership(
    membership: CompanyMembership | undefined,
    input: { actorId: string; tenantId: string; companyId: string },
  ): MembershipValidationResult {
    const baseValidation = validateIdentity(input.actorId, input.tenantId);
    if (!baseValidation.valid) {
      return baseValidation;
    }

    if (!input.companyId.trim()) {
      return invalid('MEMBERSHIP_COMPANY_NOT_FOUND', 'Company membership requires companyId.');
    }

    if (!membership) {
      return invalid('MEMBERSHIP_COMPANY_NOT_FOUND', 'Company membership was not found.');
    }

    if (membership.tenantId !== input.tenantId) {
      return invalid('MEMBERSHIP_COMPANY_TENANT_MISMATCH', 'Company does not belong to the requested tenant.');
    }

    if (membership.actorId !== input.actorId) {
      return invalid('MEMBERSHIP_ACTOR_NOT_MEMBER', 'Actor does not belong to the requested company.');
    }

    if (membership.companyId !== input.companyId) {
      return invalid('MEMBERSHIP_COMPANY_ACCESS_DENIED', 'Actor cannot access the requested company.');
    }

    return this.validateMembershipShape(membership);
  }

  validateContext(context: MembershipContext): MembershipValidationResult {
    const tenantValidation = this.validateTenantMembership(context.tenantMembership, {
      actorId: context.actorId,
      tenantId: context.tenantId,
    });
    if (!tenantValidation.valid) {
      return tenantValidation;
    }

    if (context.companyId) {
      const companyValidation = this.validateCompanyMembership(context.companyMembership, {
        actorId: context.actorId,
        tenantId: context.tenantId,
        companyId: context.companyId,
      });
      if (!companyValidation.valid) {
        return companyValidation;
      }

      if (!context.allowedCompanyIds.includes(context.companyId)) {
        return invalid('MEMBERSHIP_COMPANY_ACCESS_DENIED', 'Company is not in actor allowed company list.');
      }
    }

    return { valid: true };
  }

  roleCanAccessCompany(role: MembershipRole): boolean {
    return tenantRoles.has(role) || companyRoles.has(role);
  }

  private validateMembershipShape(membership: TenantMembership | CompanyMembership): MembershipValidationResult {
    if (!isMembershipRole(membership.role)) {
      return invalid('MEMBERSHIP_ROLE_INVALID', 'Membership role is invalid.');
    }

    if (!isMembershipStatus(membership.status) || membership.status !== activeStatus) {
      return invalid('MEMBERSHIP_STATUS_INVALID', 'Membership status is not active.');
    }

    return { valid: true };
  }
}

export function isMembershipRole(value: string): value is MembershipRole {
  return membershipRoles.includes(value as MembershipRole);
}

export function isMembershipStatus(value: string): value is MembershipStatus {
  return membershipStatuses.includes(value as MembershipStatus);
}

function validateIdentity(actorId: string, tenantId: string): MembershipValidationResult {
  if (!actorId.trim()) {
    return invalid('MEMBERSHIP_ACTOR_REQUIRED', 'Membership requires actorId.');
  }

  if (!tenantId.trim()) {
    return invalid('MEMBERSHIP_TENANT_REQUIRED', 'Membership requires tenantId.');
  }

  return { valid: true };
}

function invalid(
  code: Exclude<MembershipValidationResult, { valid: true }>['code'],
  message: string,
): MembershipValidationResult {
  return {
    valid: false,
    code,
    message,
  };
}
