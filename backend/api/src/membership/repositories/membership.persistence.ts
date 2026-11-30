import {
  TenantRepositoryGuardError,
  assertTenantScopedQuery,
} from '../../database/index.js';
import {
  isMembershipRole,
  isMembershipStatus,
} from '../policies/index.js';

import type {
  CompanyMembership,
  MembershipRole,
  TenantMembership,
} from '../context/index.js';
import type {
  CompanyAdminGuard,
  CompanyMembershipLookup,
  MembershipRepository,
  TenantMembershipLookup,
  UpdateCompanyMembershipInput,
  UpdateTenantMembershipInput,
} from './membership.repository.js';
import type { TenantContext } from '../../tenant/index.js';

export type MembershipTenantPersistenceRow = {
  id: string;
  slug: string;
  name: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

export type MembershipCompanyPersistenceRow = {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

export type TenantMembershipPersistenceRow = {
  id: string;
  tenantId: string;
  userId: string;
  role: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

export type CompanyMembershipPersistenceRow = {
  id: string;
  tenantId: string;
  companyId: string;
  userId: string;
  role: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

export type MembershipResolutionPersistenceSnapshot = {
  tenantMembership?: TenantMembershipPersistenceRow;
  companyMemberships: CompanyMembershipPersistenceRow[];
  selectedCompanyMembership?: CompanyMembershipPersistenceRow;
  roles: string[];
  businessUnitIds: string[];
};

export interface MembershipPersistenceClient {
  resolveMembershipSnapshot?(
    tenantId: string,
    companyId: string | undefined,
    userId: string,
  ): Promise<MembershipResolutionPersistenceSnapshot>;
  findTenant(tenantId: string): Promise<MembershipTenantPersistenceRow | undefined>;
  findCompany(tenantId: string, companyId: string): Promise<MembershipCompanyPersistenceRow | undefined>;
  findTenantMembership(tenantId: string, userId: string): Promise<TenantMembershipPersistenceRow | undefined>;
  findCompanyMembership(tenantId: string, companyId: string, userId: string): Promise<CompanyMembershipPersistenceRow | undefined>;
  findCompanyMemberships(tenantId: string, userId: string): Promise<CompanyMembershipPersistenceRow[]>;
  findCompanyMembers(tenantId: string, companyId: string): Promise<CompanyMembershipPersistenceRow[]>;
  findTenantRoles(tenantId: string, userId: string): Promise<string[]>;
  findBusinessUnitMembershipIds(tenantId: string, companyId: string, userId: string): Promise<string[]>;
  insertTenantMembership(
    tenantId: string,
    userId: string,
    input: { role: MembershipRole; status: TenantMembership['status'] },
  ): Promise<TenantMembershipPersistenceRow>;
  insertCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
    input: { role: MembershipRole; status: CompanyMembership['status'] },
  ): Promise<CompanyMembershipPersistenceRow>;
  updateTenantMembership(
    tenantId: string,
    userId: string,
    patch: { role?: MembershipRole; status?: TenantMembership['status'] },
    onlyFromStatus?: TenantMembership['status'],
  ): Promise<TenantMembershipPersistenceRow | undefined>;
  updateCompanyMembership(
    tenantId: string,
    companyId: string,
    userId: string,
    patch: { role?: MembershipRole; status?: CompanyMembership['status'] },
    onlyFromStatus?: CompanyMembership['status'],
  ): Promise<CompanyMembershipPersistenceRow | undefined>;
  updateCompanyMembershipKeepingAdmin?(
    tenantId: string,
    companyId: string,
    userId: string,
    patch: { role?: MembershipRole; status?: CompanyMembership['status'] },
    guard: CompanyAdminGuard,
  ): Promise<CompanyMembershipPersistenceRow | undefined>;
}

export class MembershipUnavailableError extends Error {
  readonly code = 'MEMBERSHIP_UNAVAILABLE';

  constructor(message = 'Membership repository is unavailable.') {
    super(message);
    this.name = 'MembershipUnavailableError';
  }
}

export class DrizzleMembershipRepository implements MembershipRepository {
  constructor(
    private readonly tenantContext: TenantContext,
    private readonly client: MembershipPersistenceClient,
  ) {}

  async resolveMembershipSnapshot(input: {
    actorId: string;
    tenantId: string;
    companyId?: string;
  }): Promise<{
    tenantMembership?: TenantMembership;
    companyMemberships: CompanyMembership[];
    companyMembership?: CompanyMembership;
    roles: MembershipRole[];
    businessUnitIds: string[];
  } | undefined> {
    this.assertTenant(input.tenantId);

    if (!this.client.resolveMembershipSnapshot) {
      return undefined;
    }

    try {
      const snapshot = await this.client.resolveMembershipSnapshot(
        input.tenantId,
        input.companyId,
        input.actorId,
      );
      const tenantMembership = snapshot.tenantMembership
        ? toTenantMembership(snapshot.tenantMembership)
        : undefined;
      const companyMemberships = snapshot.companyMemberships
        .filter(isValidCompanyMembershipRow)
        .filter((row) => this.isCompanyAllowed(row.companyId))
        .map(toCompanyMembership);

      return {
        ...(tenantMembership ? { tenantMembership } : {}),
        companyMemberships,
        ...(snapshot.selectedCompanyMembership
          ? { companyMembership: toCompanyMembership(snapshot.selectedCompanyMembership) }
          : {}),
        roles: [...new Set(snapshot.roles.filter(isMembershipRole))].sort(),
        businessUnitIds: [...new Set(snapshot.businessUnitIds)].sort(),
      };
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async getTenantMembership(input: TenantMembershipLookup): Promise<TenantMembership | undefined> {
    this.assertTenant(input.tenantId);

    try {
      const tenant = await this.client.findTenant(input.tenantId);
      if (!tenant) {
        return undefined;
      }

      const row = await this.client.findTenantMembership(input.tenantId, input.actorId);

      return row ? toTenantMembership(row) : undefined;
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async getCompanyMembership(input: CompanyMembershipLookup): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);

    try {
      const company = await this.client.findCompany(input.tenantId, input.companyId);
      if (!company) {
        return undefined;
      }

      const row = await this.client.findCompanyMembership(input.tenantId, input.companyId, input.actorId);

      return row ? toCompanyMembership(row) : undefined;
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async listCompanies(input: TenantMembershipLookup): Promise<CompanyMembership[]> {
    this.assertTenant(input.tenantId);

    try {
      const rows = await this.client.findCompanyMemberships(input.tenantId, input.actorId);

      return rows
        .filter((row) => row.tenantId === input.tenantId)
        .filter(isValidCompanyMembershipRow)
        .filter((row) => this.isCompanyAllowed(row.companyId))
        .map(toCompanyMembership);
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async listCompanyMembers(input: Omit<CompanyMembershipLookup, 'actorId'>): Promise<CompanyMembership[]> {
    this.assertCompany(input.tenantId, input.companyId);

    try {
      const rows = await this.client.findCompanyMembers(input.tenantId, input.companyId);

      return rows
        .filter((row) => row.tenantId === input.tenantId && row.companyId === input.companyId)
        .filter(isValidCompanyMembershipRow)
        .filter((row) => this.isCompanyAllowed(row.companyId))
        .map(toCompanyMembership);
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async listRoles(input: TenantMembershipLookup): Promise<MembershipRole[]> {
    this.assertTenant(input.tenantId);

    try {
      const roles = await this.client.findTenantRoles(input.tenantId, input.actorId);

      return [...new Set(roles.filter(isMembershipRole))].sort();
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async listBusinessUnitIds(input: CompanyMembershipLookup): Promise<string[]> {
    this.assertCompany(input.tenantId, input.companyId);
    try {
      return [...new Set(await this.client.findBusinessUnitMembershipIds(input.tenantId, input.companyId, input.actorId))].sort();
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async updateCompanyMembership(input: UpdateCompanyMembershipInput): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);

    try {
      const row = await this.client.updateCompanyMembership(
        input.tenantId,
        input.companyId,
        input.actorId,
        {
          ...(input.role ? { role: input.role } : {}),
          ...(input.status ? { status: input.status } : {}),
        },
        input.onlyFromStatus,
      );

      return row ? toCompanyMembership(row) : undefined;
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async updateCompanyMembershipKeepingAdmin(
    input: UpdateCompanyMembershipInput,
    guard: CompanyAdminGuard,
  ): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);
    if (!this.client.updateCompanyMembershipKeepingAdmin) throw new MembershipUnavailableError();

    try {
      const row = await this.client.updateCompanyMembershipKeepingAdmin(
        input.tenantId,
        input.companyId,
        input.actorId,
        {
          ...(input.role ? { role: input.role } : {}),
          ...(input.status ? { status: input.status } : {}),
        },
        guard,
      );

      return row ? toCompanyMembership(row) : undefined;
    } catch (error) {
      if (!(error instanceof Error) || !('statusCode' in error)) throw normalizeMembershipError(error);
      throw error;
    }
  }

  async updateTenantMembership(input: UpdateTenantMembershipInput): Promise<TenantMembership | undefined> {
    this.assertTenant(input.tenantId);

    try {
      const row = await this.client.updateTenantMembership(input.tenantId, input.actorId, {
        ...(input.role ? { role: input.role } : {}),
        ...(input.status ? { status: input.status } : {}),
      }, input.onlyFromStatus);

      return row ? toTenantMembership(row) : undefined;
    } catch (error) {
      // F0-G3 item 3: a recusa de último admin (409) chega intacta a quem chamou.
      if (!(error instanceof Error) || !('statusCode' in error)) throw normalizeMembershipError(error);
      throw error;
    }
  }

  async createTenantMembership(input: {
    tenantId: string;
    actorId: string;
    role: MembershipRole;
    status: TenantMembership['status'];
  }): Promise<TenantMembership> {
    this.assertTenant(input.tenantId);

    try {
      const row = await this.client.insertTenantMembership(input.tenantId, input.actorId, {
        role: input.role,
        status: input.status,
      });
      const membership = toTenantMembership(row);
      if (!membership) {
        throw new MembershipUnavailableError('Tenant membership row contains invalid role or status.');
      }

      return membership;
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  async createCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    actorId: string;
    role: MembershipRole;
    status: CompanyMembership['status'];
  }): Promise<CompanyMembership> {
    this.assertCompany(input.tenantId, input.companyId);

    try {
      const row = await this.client.insertCompanyMembership(input.tenantId, input.companyId, input.actorId, {
        role: input.role,
        status: input.status,
      });

      return toCompanyMembership(row);
    } catch (error) {
      throw normalizeMembershipError(error);
    }
  }

  private assertTenant(tenantId: string): void {
    assertTenantScopedQuery(this.tenantContext, {
      tenantId,
      allowSystemOperation: this.tenantContext.systemOperation,
    });
  }

  private assertCompany(tenantId: string, companyId: string): void {
    assertTenantScopedQuery(this.tenantContext, {
      tenantId,
      companyId,
      requireCompany: true,
      allowSystemOperation: this.tenantContext.systemOperation,
    });
  }

  private isCompanyAllowed(companyId: string): boolean {
    if (this.tenantContext.identity.companyId && this.tenantContext.identity.companyId !== companyId) {
      return false;
    }

    return this.tenantContext.policy.allowedCompanyIds.length === 0
      || this.tenantContext.policy.allowedCompanyIds.includes(companyId);
  }
}

function toTenantMembership(row: TenantMembershipPersistenceRow): TenantMembership | undefined {
  if (!isMembershipRole(row.role) || !isMembershipStatus(row.status)) {
    return undefined;
  }

  return {
    tenantId: row.tenantId,
    actorId: row.userId,
    role: row.role,
    status: row.status,
  };
}

function toCompanyMembership(row: CompanyMembershipPersistenceRow): CompanyMembership {
  if (!isMembershipRole(row.role) || !isMembershipStatus(row.status)) {
    throw new MembershipUnavailableError('Membership row contains invalid role or status.');
  }

  return {
    tenantId: row.tenantId,
    companyId: row.companyId,
    actorId: row.userId,
    role: row.role,
    status: row.status,
  };
}

function isValidCompanyMembershipRow(row: CompanyMembershipPersistenceRow): boolean {
  return isMembershipRole(row.role) && isMembershipStatus(row.status);
}

function normalizeMembershipError(error: unknown): Error {
  if (error instanceof TenantRepositoryGuardError || error instanceof MembershipUnavailableError) {
    return error;
  }

  return new MembershipUnavailableError();
}
