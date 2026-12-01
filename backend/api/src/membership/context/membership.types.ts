export type MembershipRole =
  | 'tenant_owner'
  | 'tenant_admin'
  | 'company_owner'
  | 'company_admin'
  | 'manager'
  | 'operator'
  | 'viewer'
  | 'lawyer'
  | 'accountant'
  // F1-FIX3: papéis de empresa com perfil pronto na C1 (COMPANY_ROLE_PRESETS): vendedor e financeiro.
  | 'sales'
  | 'financial'
  | 'system'
  | 'platform_owner';

export type MembershipStatus =
  | 'active'
  | 'invited'
  | 'suspended'
  | 'disabled'
  | 'revoked';

export type TenantMembership = {
  tenantId: string;
  actorId: string;
  role: MembershipRole;
  status: MembershipStatus;
};

export type CompanyMembership = {
  tenantId: string;
  companyId: string;
  actorId: string;
  role: MembershipRole;
  status: MembershipStatus;
};

export type MembershipContext = {
  actorId: string;
  tenantId: string;
  companyId?: string;
  tenantMembership: TenantMembership;
  companyMembership?: CompanyMembership;
  tenantRole: MembershipRole;
  companyRole?: MembershipRole;
  status: MembershipStatus;
  allowedCompanyIds: string[];
  allowedBusinessUnitIds?: string[];
  roles: MembershipRole[];
};

export type MembershipValidationCode =
  | 'MEMBERSHIP_ACTOR_REQUIRED'
  | 'MEMBERSHIP_TENANT_REQUIRED'
  | 'MEMBERSHIP_TENANT_NOT_FOUND'
  | 'MEMBERSHIP_COMPANY_NOT_FOUND'
  | 'MEMBERSHIP_COMPANY_TENANT_MISMATCH'
  | 'MEMBERSHIP_ROLE_INVALID'
  | 'MEMBERSHIP_STATUS_INVALID'
  | 'MEMBERSHIP_ACTOR_NOT_MEMBER'
  | 'MEMBERSHIP_COMPANY_ACCESS_DENIED';

export type MembershipValidationResult =
  | {
      valid: true;
    }
  | {
      valid: false;
      code: MembershipValidationCode;
      message: string;
    };

export type MembershipResolutionResult =
  | {
      success: true;
      context: MembershipContext;
    }
  | {
      success: false;
      code: MembershipValidationCode;
      message: string;
    };

export const membershipRoles = [
  'tenant_owner',
  'tenant_admin',
  'company_owner',
  'company_admin',
  'manager',
  'operator',
  'viewer',
  'lawyer',
  'accountant',
  'sales',
  'financial',
  'system',
  'platform_owner',
] as const satisfies readonly MembershipRole[];

export const assignableCompanyMembershipRoles = [
  'company_admin',
  'manager',
  'operator',
  'viewer',
  'lawyer',
  'accountant',
  // F1-FIX4 item 5: Vendedor e Financeiro entram no convite e na troca de papel (mesma hierarquia
  // de canAssignRole). Sem perfil gravado, o acesso fino é o preset do papel (vendedor/financeiro).
  'sales',
  'financial',
] as const satisfies readonly MembershipRole[];

export const companyMembershipRoles = [
  'company_owner',
  ...assignableCompanyMembershipRoles,
] as const satisfies readonly MembershipRole[];

export const membershipStatuses = [
  'active',
  'invited',
  'suspended',
  'disabled',
  'revoked',
] as const satisfies readonly MembershipStatus[];
