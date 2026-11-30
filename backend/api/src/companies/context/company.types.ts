import type { MembershipContext } from '../../membership/index.js';

export type CompanyStatus = 'active' | 'inactive' | 'suspended' | 'archived';

export type CompanyType = 'services' | 'commerce' | 'services_and_commerce' | 'internal';

export type Company = {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: CompanyStatus;
  type: CompanyType;
  createdAt: string;
  updatedAt: string;
};

export type CompanyContext = {
  tenantId: string;
  companyId: string;
  company: Company;
  membershipContext: MembershipContext;
};

export type CompanyAccessOperation = 'read' | 'active_context' | 'write';

export type CompanyValidationCode =
  | 'COMPANY_REQUIRED'
  | 'COMPANY_NOT_FOUND'
  | 'COMPANY_TENANT_MISMATCH'
  | 'COMPANY_INACTIVE'
  | 'COMPANY_MEMBERSHIP_REQUIRED'
  | 'COMPANY_ACCESS_DENIED'
  | 'COMPANY_PLATFORM_TENANT_REQUIRED'
  | 'COMPANY_SYSTEM_OPERATION_REQUIRED';

export type CompanyValidationResult =
  | {
      valid: true;
      context: CompanyContext;
    }
  | {
      valid: false;
      code: CompanyValidationCode;
      message: string;
    };

export const companyStatuses = [
  'active',
  'inactive',
  'suspended',
  'archived',
] as const satisfies readonly CompanyStatus[];

export const companyTypes = [
  'services',
  'commerce',
  'services_and_commerce',
  'internal',
] as const satisfies readonly CompanyType[];
