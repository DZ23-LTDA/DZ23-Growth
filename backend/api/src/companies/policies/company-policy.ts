import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type { MembershipContext, MembershipRole } from '../../membership/index.js';
import type { TenantContext } from '../../tenant/index.js';
import type {
  Company,
  CompanyAccessOperation,
  CompanyValidationResult,
} from '../context/index.js';

export type CompanyPolicyInput = {
  tenantContext: TenantContext;
  company: Company | undefined;
  membershipContext: MembershipContext | undefined;
  operation: CompanyAccessOperation;
};

const readRoles = new Set<MembershipRole>([
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
  'manager',
  'operator',
  'viewer',
  'system',
  'platform_owner',
]);

const activeContextRoles = new Set<MembershipRole>([
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
  'manager',
  'operator',
  'system',
  'platform_owner',
]);

const writeRoles = new Set<MembershipRole>([
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
  'manager',
  'system',
  'platform_owner',
]);

export class CompanyPolicy {
  validateAccess(input: CompanyPolicyInput): CompanyValidationResult {
    const tenantId = input.tenantContext.identity.tenantId;

    if (!tenantId?.trim()) {
      return invalid('COMPANY_PLATFORM_TENANT_REQUIRED', 'Company access requires an explicit tenant context.');
    }

    if (!input.company) {
      return invalid('COMPANY_NOT_FOUND', 'Company was not found.');
    }

    if (input.company.tenantId !== tenantId) {
      return invalid('COMPANY_TENANT_MISMATCH', 'Company does not belong to the tenant context.');
    }

    if (!input.membershipContext) {
      return invalid('COMPANY_MEMBERSHIP_REQUIRED', 'Company access requires membership context.');
    }

    if (input.membershipContext.tenantId !== tenantId) {
      return invalid('COMPANY_TENANT_MISMATCH', 'Membership tenant does not match company tenant.');
    }

    if (!input.membershipContext.allowedCompanyIds.includes(input.company.id)) {
      return invalid('COMPANY_ACCESS_DENIED', 'Membership does not allow access to this company.');
    }

    const role = effectiveMembershipRole(input.membershipContext.tenantRole, input.membershipContext.companyRole);

    if (role === 'platform_owner' && !tenantId.trim()) {
      return invalid('COMPANY_PLATFORM_TENANT_REQUIRED', 'platform_owner requires explicit tenant context.');
    }

    if (role === 'system' && (!input.tenantContext.systemOperation || !input.tenantContext.policy.allowSystemOperation)) {
      return invalid('COMPANY_SYSTEM_OPERATION_REQUIRED', 'System company access requires explicit system operation.');
    }

    if (input.operation !== 'read' && input.company.status !== 'active') {
      return invalid('COMPANY_INACTIVE', 'Inactive company cannot be used as active context.');
    }

    if (!roleCanAccess(role, input.operation)) {
      return invalid('COMPANY_ACCESS_DENIED', 'Membership role cannot perform this company operation.');
    }

    return {
      valid: true,
      context: {
        tenantId,
        companyId: input.company.id,
        company: input.company,
        membershipContext: input.membershipContext,
      },
    };
  }
}

function roleCanAccess(role: MembershipRole, operation: CompanyAccessOperation): boolean {
  if (operation === 'read') {
    return readRoles.has(role);
  }

  if (operation === 'active_context') {
    return activeContextRoles.has(role);
  }

  return writeRoles.has(role);
}

function invalid(
  code: Exclude<CompanyValidationResult, { valid: true }>['code'],
  message: string,
): CompanyValidationResult {
  return {
    valid: false,
    code,
    message,
  };
}
