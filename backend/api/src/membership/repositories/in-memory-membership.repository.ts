import {
  assertTenantScopedQuery,
} from '../../database/index.js';
import { effectiveMembershipRole } from '../context/effective-role.js';
import {
  COMPANY_ADMIN_ROLES,
  LastAdminRequiredError,
  countOtherActiveAdmins,
  isMembershipRole,
  tenantChangeMayDropAdmin,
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

export type InMemoryMembershipRepositoryData = {
  tenantMemberships?: TenantMembership[];
  companyMemberships?: CompanyMembership[];
  businessUnitMemberships?: Array<{ tenantId: string; companyId: string; businessUnitId: string; actorId: string; status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' }>;
};

/** Trava por inquilino do repositório em memória (o mesmo papel do advisory lock do Postgres). */
const adminLocks = new Map<string, Promise<unknown>>();

export class InMemoryMembershipRepository implements MembershipRepository {
  private readonly tenantMemberships: TenantMembership[];
  private readonly companyMemberships: CompanyMembership[];
  private readonly businessUnitMemberships: NonNullable<InMemoryMembershipRepositoryData['businessUnitMemberships']>;

  constructor(
    private readonly tenantContext: TenantContext,
    data: InMemoryMembershipRepositoryData = {},
  ) {
    this.tenantMemberships = data.tenantMemberships ?? [];
    this.companyMemberships = data.companyMemberships ?? [];
    this.businessUnitMemberships = data.businessUnitMemberships ?? [];
  }

  async getTenantMembership(input: TenantMembershipLookup): Promise<TenantMembership | undefined> {
    this.assertTenant(input.tenantId);

    return this.tenantMemberships.find((membership) => (
      membership.tenantId === input.tenantId && membership.actorId === input.actorId
    ));
  }

  async getCompanyMembership(input: CompanyMembershipLookup): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);

    return this.companyMemberships.find((membership) => (
      membership.tenantId === input.tenantId
      && membership.companyId === input.companyId
      && membership.actorId === input.actorId
    ));
  }

  async listCompanies(input: TenantMembershipLookup): Promise<CompanyMembership[]> {
    this.assertTenant(input.tenantId);

    return this.companyMemberships
      .filter((membership) => membership.tenantId === input.tenantId && membership.actorId === input.actorId)
      .filter((membership) => this.isCompanyAllowed(membership.companyId));
  }

  async listCompanyMembers(input: Omit<CompanyMembershipLookup, 'actorId'>): Promise<CompanyMembership[]> {
    this.assertCompany(input.tenantId, input.companyId);

    return this.companyMemberships
      .filter((membership) => (
        membership.tenantId === input.tenantId
        && membership.companyId === input.companyId
      ))
      .filter((membership) => this.isCompanyAllowed(membership.companyId));
  }

  async listRoles(input: TenantMembershipLookup): Promise<MembershipRole[]> {
    this.assertTenant(input.tenantId);

    return [
      ...new Set([
        ...this.tenantMemberships
          .filter((membership) => membership.tenantId === input.tenantId && membership.actorId === input.actorId)
          .map((membership) => membership.role),
        ...this.companyMemberships
          .filter((membership) => membership.tenantId === input.tenantId && membership.actorId === input.actorId)
          .map((membership) => membership.role),
      ].filter(isMembershipRole)),
    ].sort();
  }

  async listBusinessUnitIds(input: CompanyMembershipLookup): Promise<string[]> {
    this.assertCompany(input.tenantId, input.companyId);
    return this.businessUnitMemberships
      .filter((membership) => membership.tenantId === input.tenantId && membership.companyId === input.companyId && membership.actorId === input.actorId && membership.status === 'ACTIVE')
      .map((membership) => membership.businessUnitId)
      .sort();
  }

  async updateCompanyMembership(input: UpdateCompanyMembershipInput): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);

    const membership = this.companyMemberships.find((entry) => (
      entry.tenantId === input.tenantId
      && entry.companyId === input.companyId
      && entry.actorId === input.actorId
    ));

    if (!membership || (input.onlyFromStatus && membership.status !== input.onlyFromStatus)) {
      return undefined;
    }

    if (input.role) {
      membership.role = input.role;
    }
    if (input.status) {
      membership.status = input.status;
    }

    return membership;
  }

  async updateCompanyMembershipKeepingAdmin(
    input: UpdateCompanyMembershipInput,
    guard: CompanyAdminGuard,
  ): Promise<CompanyMembership | undefined> {
    this.assertCompany(input.tenantId, input.companyId);
    const previous = adminLocks.get(input.tenantId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      guard(countOtherActiveAdmins({
        targetActorId: input.actorId,
        members: this.companyMemberships.filter((entry) => entry.tenantId === input.tenantId && entry.companyId === input.companyId),
        tenantMemberships: this.tenantMemberships.filter((entry) => entry.tenantId === input.tenantId),
      }));
      return this.updateCompanyMembership(input);
    });
    const settled = run.catch(() => undefined);
    adminLocks.set(input.tenantId, settled);
    void settled.then(() => { if (adminLocks.get(input.tenantId) === settled) adminLocks.delete(input.tenantId); });
    return run;
  }

  async updateTenantMembership(input: UpdateTenantMembershipInput): Promise<TenantMembership | undefined> {
    this.assertTenant(input.tenantId);
    if (!tenantChangeMayDropAdmin(input)) return this.applyTenantMembershipUpdate(input);

    // F0-G3 item 3: mesma trava por inquilino da troca na empresa e guarda de último admin.
    const previous = adminLocks.get(input.tenantId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      this.assertTenantChangeKeepsAdmins(input);
      return this.applyTenantMembershipUpdate(input);
    });
    const settled = run.catch(() => undefined);
    adminLocks.set(input.tenantId, settled);
    void settled.then(() => { if (adminLocks.get(input.tenantId) === settled) adminLocks.delete(input.tenantId); });
    return run;
  }

  /** Recusa (409) se o alvo deixa de ser dono/admin efetivo de alguma empresa que fica sem outro. */
  private assertTenantChangeKeepsAdmins(input: UpdateTenantMembershipInput): void {
    const target = this.tenantMemberships.find((entry) => entry.tenantId === input.tenantId && entry.actorId === input.actorId);
    if (!target || target.status !== 'active' || (input.onlyFromStatus && target.status !== input.onlyFromStatus)) return;
    const roleAfter = input.role ?? target.role;
    const statusAfter = input.status ?? target.status;
    const tenantMemberships = this.tenantMemberships.filter((entry) => entry.tenantId === input.tenantId);
    for (const company of this.companyMemberships) {
      if (company.tenantId !== input.tenantId || company.actorId !== input.actorId || company.status !== 'active') continue;
      const wasAdmin = COMPANY_ADMIN_ROLES.has(effectiveMembershipRole(target.role, company.role) as never);
      const staysAdmin = statusAfter === 'active' && COMPANY_ADMIN_ROLES.has(effectiveMembershipRole(roleAfter, company.role) as never);
      if (!wasAdmin || staysAdmin) continue;
      const others = countOtherActiveAdmins({
        targetActorId: input.actorId,
        members: this.companyMemberships.filter((entry) => entry.tenantId === input.tenantId && entry.companyId === company.companyId),
        tenantMemberships,
      });
      if (others === 0) throw new LastAdminRequiredError();
    }
  }

  private async applyTenantMembershipUpdate(input: UpdateTenantMembershipInput): Promise<TenantMembership | undefined> {
    const membership = this.tenantMemberships.find((entry) => (
      entry.tenantId === input.tenantId && entry.actorId === input.actorId
    ));

    if (!membership || (input.onlyFromStatus && membership.status !== input.onlyFromStatus)) {
      return undefined;
    }

    if (input.role) {
      membership.role = input.role;
    }
    if (input.status) {
      membership.status = input.status;
    }

    return membership;
  }

  async createTenantMembership(input: {
    tenantId: string;
    actorId: string;
    role: MembershipRole;
    status: TenantMembership['status'];
  }): Promise<TenantMembership> {
    this.assertTenant(input.tenantId);

    const membership: TenantMembership = {
      tenantId: input.tenantId,
      actorId: input.actorId,
      role: input.role,
      status: input.status,
    };
    this.tenantMemberships.push(membership);

    return membership;
  }

  async createCompanyMembership(input: {
    tenantId: string;
    companyId: string;
    actorId: string;
    role: MembershipRole;
    status: CompanyMembership['status'];
  }): Promise<CompanyMembership> {
    this.assertCompany(input.tenantId, input.companyId);

    const membership: CompanyMembership = {
      tenantId: input.tenantId,
      companyId: input.companyId,
      actorId: input.actorId,
      role: input.role,
      status: input.status,
    };
    this.companyMemberships.push(membership);

    return membership;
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
