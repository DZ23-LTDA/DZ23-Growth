import type { MembershipRole, MembershipStatus } from '../../membership/index.js';

export type PlatformOwnerProvisioningInput = {
  email: string;
  name: string;
  password: string;
  tenantName: string;
  tenantSlug: string;
  companyName: string;
  companySlug: string;
  nodeEnv: string;
  confirm: boolean;
  dryRun: boolean;
};

export type PlatformOwnerTenant = {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'inactive';
};

export type PlatformOwnerCompany = {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: 'active' | 'inactive';
};

export type PlatformOwnerUser = {
  id: string;
  email: string;
  name: string;
  status: 'active' | 'inactive' | 'suspended' | 'blocked' | 'pending';
};

export type PlatformOwnerMembership = {
  id: string;
  tenantId: string;
  companyId?: string;
  userId: string;
  role: MembershipRole;
  status: MembershipStatus;
};

export type PlatformOwnerProvisioningState = {
  tenant: PlatformOwnerTenant;
  company: PlatformOwnerCompany;
  user: PlatformOwnerUser;
  tenantMembership: PlatformOwnerMembership;
  companyMembership?: PlatformOwnerMembership;
};

export type PlatformOwnerCreateResult = {
  success: true;
  dryRun: boolean;
  created: {
    tenant: boolean;
    company: boolean;
    user: boolean;
    credential: boolean;
    tenantMembership: boolean;
    companyMembership: boolean;
  };
  tenant: {
    id: string;
    slug: string;
    name: string;
  };
  company: {
    id: string;
    slug: string;
    name: string;
  };
  user: {
    id: string;
    email: string;
    name: string;
    status: string;
  };
  membership: {
    tenantRole: 'platform_owner';
    companyRole: 'platform_owner';
  };
};

export type PlatformOwnerCreateFailureCode =
  | 'PLATFORM_OWNER_ENV_INVALID'
  | 'PLATFORM_OWNER_PASSWORD_INVALID'
  | 'PLATFORM_OWNER_CONFIRMATION_REQUIRED'
  | 'PLATFORM_OWNER_CREATE_FAILED';

export type PlatformOwnerCreateFailure = {
  success: false;
  code: PlatformOwnerCreateFailureCode;
  message: string;
};

export type PlatformOwnerCreateUseCaseResult =
  | PlatformOwnerCreateResult
  | PlatformOwnerCreateFailure;

export interface PlatformOwnerProvisioningRepository {
  findTenantBySlug(slug: string): Promise<PlatformOwnerTenant | undefined>;
  createTenant(input: { slug: string; name: string }): Promise<PlatformOwnerTenant>;
  findCompanyBySlug(input: { tenantId: string; slug: string }): Promise<PlatformOwnerCompany | undefined>;
  createCompany(input: { tenantId: string; slug: string; name: string }): Promise<PlatformOwnerCompany>;
  findUserByEmail(email: string): Promise<PlatformOwnerUser | undefined>;
  createUser(input: { email: string; name: string }): Promise<PlatformOwnerUser>;
  findTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership | undefined>;
  createTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership>;
  findCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership | undefined>;
  createCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership>;
}
