import { describe, expect, it } from 'vitest';

import {
  DrizzleMembershipRepository,
  MembershipResolver,
  MembershipUnavailableError,
} from '../api/src/membership/index.js';
import { createTenantContext } from '../api/src/tenant/index.js';

import type {
  CompanyMembershipPersistenceRow,
  MembershipPersistenceClient,
  MembershipTenantPersistenceRow,
  TenantMembershipPersistenceRow,
} from '../api/src/membership/index.js';

class FakeMembershipPersistenceClient implements MembershipPersistenceClient {
  shouldFail = false;

  constructor(
    readonly tenants: MembershipTenantPersistenceRow[] = [],
    readonly companies: CompanyMembershipPersistenceRow[] = [],
    readonly tenantMemberships: TenantMembershipPersistenceRow[] = [],
    readonly companyMemberships: CompanyMembershipPersistenceRow[] = [],
  ) {}

  async findTenant(tenantId: string): Promise<MembershipTenantPersistenceRow | undefined> {
    this.failIfNeeded();

    return this.tenants.find((tenant) => tenant.id === tenantId);
  }

  async findCompany(tenantId: string, companyId: string): Promise<CompanyMembershipPersistenceRow | undefined> {
    this.failIfNeeded();

    return this.companies.find((company) => company.tenantId === tenantId && company.id === companyId);
  }

  async findTenantMembership(tenantId: string, userId: string): Promise<TenantMembershipPersistenceRow | undefined> {
    this.failIfNeeded();

    return this.tenantMemberships.find((membership) => membership.tenantId === tenantId && membership.userId === userId);
  }

  async findCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
  ): Promise<CompanyMembershipPersistenceRow | undefined> {
    this.failIfNeeded();

    return this.companyMemberships.find((membership) => (
      membership.tenantId === tenantId
      && membership.companyId === companyId
      && membership.userId === userId
    ));
  }

  async findCompanyMemberships(tenantId: string, userId: string): Promise<CompanyMembershipPersistenceRow[]> {
    this.failIfNeeded();

    return this.companyMemberships.filter((membership) => membership.tenantId === tenantId && membership.userId === userId);
  }

  async findCompanyMembers(tenantId: string, companyId: string): Promise<CompanyMembershipPersistenceRow[]> {
    this.failIfNeeded();

    return this.companyMemberships.filter((membership) => (
      membership.tenantId === tenantId
      && membership.companyId === companyId
    ));
  }

  async findTenantRoles(tenantId: string, userId: string): Promise<string[]> {
    this.failIfNeeded();

    return [
      ...this.tenantMemberships
        .filter((membership) => membership.tenantId === tenantId && membership.userId === userId)
        .map((membership) => membership.role),
      ...this.companyMemberships
        .filter((membership) => membership.tenantId === tenantId && membership.userId === userId)
        .map((membership) => membership.role),
    ];
  }

  async findBusinessUnitMembershipIds(): Promise<string[]> {
    this.failIfNeeded();
    return [];
  }

  private failIfNeeded(): void {
    if (this.shouldFail) {
      throw new Error('database password leaked? no, this must be redacted');
    }
  }
}

const createdAt = new Date('2026-07-01T00:00:00.000Z');

function tenantContext(tenantId = 'tenant-1', companyId = 'company-1') {
  return createTenantContext({
    identity: { tenantId, companyId },
    scope: 'company',
    source: 'request_context',
    policy: { allowedCompanyIds: [companyId, 'company-2'] },
  });
}

function persistenceClient(): FakeMembershipPersistenceClient {
  return new FakeMembershipPersistenceClient(
    [
      { id: 'tenant-1', slug: 'tenant-one', name: 'Tenant One', status: 'active', createdAt, updatedAt: createdAt },
    ],
    [
      { id: 'company-1', tenantId: 'tenant-1', slug: 'company-one', name: 'Company One', status: 'active', createdAt, updatedAt: createdAt },
      { id: 'company-2', tenantId: 'tenant-1', slug: 'company-two', name: 'Company Two', status: 'active', createdAt, updatedAt: createdAt },
      { id: 'company-x', tenantId: 'tenant-x', slug: 'company-x', name: 'Company X', status: 'active', createdAt, updatedAt: createdAt },
    ],
    [
      { id: 'tm-1', tenantId: 'tenant-1', userId: 'actor-1', role: 'tenant_admin', status: 'active', createdAt, updatedAt: createdAt },
    ],
    [
      { id: 'cm-1', tenantId: 'tenant-1', companyId: 'company-1', userId: 'actor-1', role: 'manager', status: 'active', createdAt, updatedAt: createdAt },
      { id: 'cm-2', tenantId: 'tenant-1', companyId: 'company-2', userId: 'actor-1', role: 'viewer', status: 'active', createdAt, updatedAt: createdAt },
      { id: 'cm-x', tenantId: 'tenant-x', companyId: 'company-x', userId: 'actor-1', role: 'manager', status: 'active', createdAt, updatedAt: createdAt },
    ],
  );
}

describe('Membership persistence', () => {
  it('gets tenant membership through tenant-aware repository', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());

    await expect(repository.getTenantMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toMatchObject({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      role: 'tenant_admin',
      status: 'active',
    });
  });

  it('gets company membership only inside the tenant context', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());

    await expect(repository.getCompanyMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    })).resolves.toMatchObject({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
      role: 'manager',
    });
  });

  it('lists only allowed companies for the tenant context', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext('tenant-1', 'company-1'), persistenceClient());
    const companies = await repository.listCompanies({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    });

    expect(companies.map((company) => company.companyId)).toEqual(['company-1']);
  });

  it('lists unique valid roles', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());

    await expect(repository.listRoles({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toEqual(['manager', 'tenant_admin', 'viewer']);
  });

  it('ignores legacy invalid company membership rows when listing members', async () => {
    const client = persistenceClient();
    client.companyMemberships.push({
      id: 'cm-legacy',
      tenantId: 'tenant-1',
      companyId: 'company-1',
      userId: 'legacy-user',
      role: 'platform_owner',
      status: 'inactive',
      createdAt,
      updatedAt: createdAt,
    });
    const repository = new DrizzleMembershipRepository(tenantContext(), client);

    await expect(repository.listCompanyMembers({
      tenantId: 'tenant-1',
      companyId: 'company-1',
    })).resolves.toHaveLength(1);
  });

  it('returns undefined for missing tenant or actor membership', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());

    await expect(repository.getTenantMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-missing',
    })).rejects.toMatchObject({ code: 'TENANT_CROSS_ACCESS_DENIED' });
    await expect(repository.getTenantMembership({
      actorId: 'actor-missing',
      tenantId: 'tenant-1',
    })).resolves.toBeUndefined();
  });

  it('blocks company outside tenant context', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());

    await expect(repository.getCompanyMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-x',
      companyId: 'company-x',
    })).rejects.toMatchObject({
      code: 'TENANT_CROSS_ACCESS_DENIED',
    });
    await expect(repository.getCompanyMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-x',
    })).rejects.toMatchObject({
      code: 'COMPANY_TENANT_MISMATCH',
    });
  });

  it('normalizes database failures without leaking sensitive text', async () => {
    const client = persistenceClient();
    client.shouldFail = true;
    const repository = new DrizzleMembershipRepository(tenantContext(), client);

    await expect(repository.getTenantMembership({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).rejects.toBeInstanceOf(MembershipUnavailableError);

    try {
      await repository.getTenantMembership({ actorId: 'actor-1', tenantId: 'tenant-1' });
    } catch (error) {
      const serialized = JSON.stringify(error);

      expect(serialized).toContain('MEMBERSHIP_UNAVAILABLE');
      expect(serialized).not.toContain('password');
      expect(serialized).not.toContain('actor-1');
    }
  });

  it('works with MembershipResolver through repository contract', async () => {
    const repository = new DrizzleMembershipRepository(tenantContext(), persistenceClient());
    const resolver = new MembershipResolver(repository);

    await expect(resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    })).resolves.toMatchObject({
      success: true,
      context: {
        actorId: 'actor-1',
        tenantId: 'tenant-1',
        companyId: 'company-1',
        tenantRole: 'tenant_admin',
        companyRole: 'manager',
      },
    });
  });
});
