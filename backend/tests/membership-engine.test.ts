import { describe, expect, it } from 'vitest';

import {
  MembershipPolicy,
  MembershipResolver,
} from '../api/src/membership/index.js';

import type {
  CompanyMembership,
  MembershipRepository,
  MembershipResolutionSnapshot,
  MembershipRole,
  MembershipStatus,
  TenantMembership,
} from '../api/src/membership/index.js';

class FakeMembershipRepository implements MembershipRepository {
  constructor(
    private readonly tenants: TenantMembership[] = [],
    private readonly companies: CompanyMembership[] = [],
    private readonly businessUnitIds: string[] = [],
  ) {}

  async getTenantMembership(input: { actorId: string; tenantId: string }): Promise<TenantMembership | undefined> {
    return this.tenants.find((membership) => (
      membership.actorId === input.actorId && membership.tenantId === input.tenantId
    ));
  }

  async getCompanyMembership(input: {
    actorId: string;
    tenantId: string;
    companyId: string;
  }): Promise<CompanyMembership | undefined> {
    return this.companies.find((membership) => (
      membership.actorId === input.actorId
      && membership.tenantId === input.tenantId
      && membership.companyId === input.companyId
    ));
  }

  async listCompanies(input: { actorId: string; tenantId: string }): Promise<CompanyMembership[]> {
    return this.companies.filter((membership) => (
      membership.actorId === input.actorId && membership.tenantId === input.tenantId
    ));
  }

  async listRoles(input: { actorId: string; tenantId: string }): Promise<MembershipRole[]> {
    return [
      ...new Set([
        ...this.tenants
          .filter((membership) => membership.actorId === input.actorId && membership.tenantId === input.tenantId)
          .map((membership) => membership.role),
        ...this.companies
          .filter((membership) => membership.actorId === input.actorId && membership.tenantId === input.tenantId)
          .map((membership) => membership.role),
      ]),
    ];
  }

  async listBusinessUnitIds(): Promise<string[]> {
    return [...this.businessUnitIds];
  }
}

class SnapshotMembershipRepository extends FakeMembershipRepository {
  snapshotCalls = 0;

  async resolveMembershipSnapshot(): Promise<MembershipResolutionSnapshot> {
    this.snapshotCalls += 1;
    return {
      tenantMembership: tenantMembership({ role: 'tenant_owner' }),
      companyMemberships: [companyMembership({ companyId: 'company-1', role: 'company_admin' })],
      companyMembership: companyMembership({ companyId: 'company-1', role: 'company_admin' }),
      roles: ['tenant_owner', 'company_admin'],
      businessUnitIds: ['unit-1'],
    };
  }

  override async getTenantMembership(): Promise<never> {
    throw new Error('snapshot path should not call getTenantMembership');
  }
}

function tenantMembership(overrides: Partial<TenantMembership> = {}): TenantMembership {
  return {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    role: 'tenant_admin',
    status: 'active',
    ...overrides,
  };
}

function companyMembership(overrides: Partial<CompanyMembership> = {}): CompanyMembership {
  return {
    actorId: 'actor-1',
    tenantId: 'tenant-1',
    companyId: 'company-1',
    role: 'manager',
    status: 'active',
    ...overrides,
  };
}

describe('Tenant Membership Engine', () => {
  it('resolves valid tenant and company membership', async () => {
    const resolver = new MembershipResolver(new FakeMembershipRepository(
      [tenantMembership({ role: 'tenant_owner' })],
      [
        companyMembership({ companyId: 'company-1', role: 'company_admin' }),
        companyMembership({ companyId: 'company-2', role: 'viewer' }),
      ],
      ['22222222-2222-4222-8222-222222222222'],
    ));

    const result = await resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    });

    expect(result).toMatchObject({
      success: true,
      context: {
        actorId: 'actor-1',
        tenantId: 'tenant-1',
        companyId: 'company-1',
        tenantRole: 'tenant_owner',
        companyRole: 'company_admin',
        status: 'active',
        allowedCompanyIds: ['company-1', 'company-2'],
        allowedBusinessUnitIds: ['22222222-2222-4222-8222-222222222222'],
      },
    });
    expect(result.success && result.context.roles).toEqual(['company_admin', 'tenant_owner', 'viewer']);
  });

  it('uses the single-transaction snapshot when the repository provides it', async () => {
    const repository = new SnapshotMembershipRepository();
    const resolver = new MembershipResolver(repository);

    await expect(resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    })).resolves.toMatchObject({
      success: true,
      context: {
        allowedCompanyIds: ['company-1'],
        allowedBusinessUnitIds: ['unit-1'],
      },
    });
    expect(repository.snapshotCalls).toBe(1);
  });

  it('denies missing tenant membership', async () => {
    const resolver = new MembershipResolver(new FakeMembershipRepository());

    await expect(resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-missing',
    })).resolves.toMatchObject({
      success: false,
      code: 'MEMBERSHIP_TENANT_NOT_FOUND',
    });
  });

  it('denies missing company membership', async () => {
    const resolver = new MembershipResolver(new FakeMembershipRepository(
      [tenantMembership()],
      [],
    ));

    await expect(resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-missing',
    })).resolves.toMatchObject({
      success: false,
      code: 'MEMBERSHIP_COMPANY_NOT_FOUND',
    });
  });

  it('denies company outside tenant', () => {
    const policy = new MembershipPolicy();
    const result = policy.validateCompanyMembership(companyMembership({ tenantId: 'tenant-2' }), {
      actorId: 'actor-1',
      tenantId: 'tenant-1',
      companyId: 'company-1',
    });

    expect(result).toMatchObject({
      valid: false,
      code: 'MEMBERSHIP_COMPANY_TENANT_MISMATCH',
    });
  });

  it('denies invalid role', () => {
    const policy = new MembershipPolicy();
    const result = policy.validateTenantMembership(
      tenantMembership({ role: 'invalid-role' as MembershipRole }),
      { actorId: 'actor-1', tenantId: 'tenant-1' },
    );

    expect(result).toMatchObject({
      valid: false,
      code: 'MEMBERSHIP_ROLE_INVALID',
    });
  });

  it('denies invalid or inactive status', () => {
    const policy = new MembershipPolicy();
    const invalidStatus = policy.validateTenantMembership(
      tenantMembership({ status: 'unknown' as MembershipStatus }),
      { actorId: 'actor-1', tenantId: 'tenant-1' },
    );
    const suspended = policy.validateTenantMembership(
      tenantMembership({ status: 'suspended' }),
      { actorId: 'actor-1', tenantId: 'tenant-1' },
    );

    expect(invalidStatus).toMatchObject({
      valid: false,
      code: 'MEMBERSHIP_STATUS_INVALID',
    });
    expect(suspended).toMatchObject({
      valid: false,
      code: 'MEMBERSHIP_STATUS_INVALID',
    });
  });

  it('denies actor without membership in tenant', async () => {
    const resolver = new MembershipResolver(new FakeMembershipRepository(
      [tenantMembership({ actorId: 'other-actor' })],
      [],
    ));

    await expect(resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    })).resolves.toMatchObject({
      success: false,
      code: 'MEMBERSHIP_TENANT_NOT_FOUND',
    });
  });

  it('lists companies and roles through resolver context', async () => {
    const resolver = new MembershipResolver(new FakeMembershipRepository(
      [tenantMembership({ role: 'tenant_admin' })],
      [
        companyMembership({ companyId: 'company-b', role: 'operator' }),
        companyMembership({ companyId: 'company-a', role: 'viewer' }),
      ],
    ));

    const result = await resolver.resolve({
      actorId: 'actor-1',
      tenantId: 'tenant-1',
    });

    expect(result).toMatchObject({
      success: true,
      context: {
        allowedCompanyIds: ['company-a', 'company-b'],
      },
    });
    expect(result.success && result.context.roles).toEqual(['operator', 'tenant_admin', 'viewer']);
  });

  it('policy recognizes official membership roles', () => {
    const policy = new MembershipPolicy();

    expect(policy.roleCanAccessCompany('tenant_owner')).toBe(true);
    expect(policy.roleCanAccessCompany('tenant_admin')).toBe(true);
    expect(policy.roleCanAccessCompany('company_owner')).toBe(true);
    expect(policy.roleCanAccessCompany('company_admin')).toBe(true);
    expect(policy.roleCanAccessCompany('manager')).toBe(true);
    expect(policy.roleCanAccessCompany('operator')).toBe(true);
    expect(policy.roleCanAccessCompany('viewer')).toBe(true);
    expect(policy.roleCanAccessCompany('lawyer')).toBe(true);
    expect(policy.roleCanAccessCompany('accountant')).toBe(true);
    expect(policy.roleCanAccessCompany('system')).toBe(true);
    expect(policy.roleCanAccessCompany('platform_owner')).toBe(true);
  });
});
