import { randomUUID } from 'node:crypto';

import type {
  PlatformOwnerCompany,
  PlatformOwnerMembership,
  PlatformOwnerProvisioningRepository,
  PlatformOwnerTenant,
  PlatformOwnerUser,
} from './initial-platform-owner.types.js';

export type InMemoryPlatformOwnerRepositoryData = {
  tenants?: PlatformOwnerTenant[];
  companies?: PlatformOwnerCompany[];
  users?: PlatformOwnerUser[];
  tenantMemberships?: PlatformOwnerMembership[];
  companyMemberships?: PlatformOwnerMembership[];
};

export class InMemoryPlatformOwnerRepository implements PlatformOwnerProvisioningRepository {
  private readonly tenants: PlatformOwnerTenant[];
  private readonly companies: PlatformOwnerCompany[];
  private readonly users: PlatformOwnerUser[];
  private readonly tenantMemberships: PlatformOwnerMembership[];
  private readonly companyMemberships: PlatformOwnerMembership[];

  constructor(data: InMemoryPlatformOwnerRepositoryData = {}) {
    this.tenants = [...(data.tenants ?? [])];
    this.companies = [...(data.companies ?? [])];
    this.users = [...(data.users ?? [])];
    this.tenantMemberships = [...(data.tenantMemberships ?? [])];
    this.companyMemberships = [...(data.companyMemberships ?? [])];
  }

  async findTenantBySlug(slug: string): Promise<PlatformOwnerTenant | undefined> {
    return this.tenants.find((tenant) => tenant.slug === slug);
  }

  async createTenant(input: { slug: string; name: string }): Promise<PlatformOwnerTenant> {
    const tenant: PlatformOwnerTenant = {
      id: randomUUID(),
      slug: input.slug,
      name: input.name,
      status: 'active',
    };
    this.tenants.push(tenant);

    return tenant;
  }

  async findCompanyBySlug(input: { tenantId: string; slug: string }): Promise<PlatformOwnerCompany | undefined> {
    return this.companies.find((company) => company.tenantId === input.tenantId && company.slug === input.slug);
  }

  async createCompany(input: { tenantId: string; slug: string; name: string }): Promise<PlatformOwnerCompany> {
    const company: PlatformOwnerCompany = {
      id: randomUUID(),
      tenantId: input.tenantId,
      slug: input.slug,
      name: input.name,
      status: 'active',
    };
    this.companies.push(company);

    return company;
  }

  async findUserByEmail(email: string): Promise<PlatformOwnerUser | undefined> {
    return this.users.find((user) => user.email === email);
  }

  async createUser(input: { email: string; name: string }): Promise<PlatformOwnerUser> {
    const user: PlatformOwnerUser = {
      id: randomUUID(),
      email: input.email,
      name: input.name,
      status: 'active',
    };
    this.users.push(user);

    return user;
  }

  async findTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership | undefined> {
    return this.tenantMemberships.find((membership) =>
      membership.tenantId === input.tenantId && membership.userId === input.userId
    );
  }

  async createTenantMembership(input: { tenantId: string; userId: string }): Promise<PlatformOwnerMembership> {
    const membership: PlatformOwnerMembership = {
      id: randomUUID(),
      tenantId: input.tenantId,
      userId: input.userId,
      role: 'platform_owner',
      status: 'active',
    };
    this.tenantMemberships.push(membership);

    return membership;
  }

  async findCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership | undefined> {
    return this.companyMemberships.find((membership) =>
      membership.tenantId === input.tenantId
      && membership.companyId === input.companyId
      && membership.userId === input.userId
    );
  }

  async createCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    userId: string;
  }): Promise<PlatformOwnerMembership> {
    const membership: PlatformOwnerMembership = {
      id: randomUUID(),
      tenantId: input.tenantId,
      companyId: input.companyId,
      userId: input.userId,
      role: 'platform_owner',
      status: 'active',
    };
    this.companyMemberships.push(membership);

    return membership;
  }
}
