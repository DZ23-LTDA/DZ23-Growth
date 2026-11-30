import { MembershipPolicy } from '../policies/index.js';

import type {
  MembershipContext,
  MembershipResolutionResult,
} from '../context/index.js';
import type {
  MembershipRepository,
  MembershipResolutionSnapshot,
} from '../repositories/index.js';

export type ResolveMembershipInput = {
  actorId: string;
  tenantId: string;
  companyId?: string;
};

export class MembershipResolver {
  constructor(
    private readonly repository: MembershipRepository,
    private readonly policy = new MembershipPolicy(),
  ) {}

  async resolve(input: ResolveMembershipInput): Promise<MembershipResolutionResult> {
    if (this.repository.resolveMembershipSnapshot) {
      const snapshot = await this.repository.resolveMembershipSnapshot(input);
      if (snapshot) {
        return this.resolveSnapshot(input, snapshot);
      }
    }

    const tenantMembership = await this.repository.getTenantMembership({
      actorId: input.actorId,
      tenantId: input.tenantId,
    });
    const tenantValidation = this.policy.validateTenantMembership(tenantMembership, input);
    if (!tenantValidation.valid) {
      return failed(tenantValidation.code, tenantValidation.message);
    }
    if (!tenantMembership) {
      return failed('MEMBERSHIP_TENANT_NOT_FOUND', 'Tenant membership was not found.');
    }

    const [companies, roles, companyMembership] = await Promise.all([
      this.repository.listCompanies({
        actorId: input.actorId,
        tenantId: input.tenantId,
      }),
      this.repository.listRoles({
        actorId: input.actorId,
        tenantId: input.tenantId,
      }),
      input.companyId
        ? this.repository.getCompanyMembership({
          actorId: input.actorId,
          tenantId: input.tenantId,
          companyId: input.companyId,
        })
        : Promise.resolve(undefined),
    ]);
    if (input.companyId) {
      const companyValidation = this.policy.validateCompanyMembership(companyMembership, {
        actorId: input.actorId,
        tenantId: input.tenantId,
        companyId: input.companyId,
      });
      if (!companyValidation.valid) {
        return failed(companyValidation.code, companyValidation.message);
      }
    }
    const allowedBusinessUnitIds = input.companyId && companyMembership
      ? await this.repository.listBusinessUnitIds({ actorId: input.actorId, tenantId: input.tenantId, companyId: input.companyId })
      : [];

    const context: MembershipContext = {
      actorId: input.actorId,
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      tenantMembership,
      ...(companyMembership ? { companyMembership } : {}),
      tenantRole: tenantMembership.role,
      ...(companyMembership ? { companyRole: companyMembership.role } : {}),
      status: companyMembership?.status ?? tenantMembership.status,
      allowedCompanyIds: companies.map((company) => company.companyId).sort(),
      allowedBusinessUnitIds,
      roles: uniqueRoles([tenantMembership.role, ...roles, ...(companyMembership ? [companyMembership.role] : [])]),
    };

    const contextValidation = this.policy.validateContext(context);
    if (!contextValidation.valid) {
      return failed(contextValidation.code, contextValidation.message);
    }

    return {
      success: true,
      context,
    };
  }

  private resolveSnapshot(
    input: ResolveMembershipInput,
    snapshot: MembershipResolutionSnapshot,
  ): MembershipResolutionResult {
    const tenantValidation = this.policy.validateTenantMembership(snapshot.tenantMembership, input);
    if (!tenantValidation.valid) {
      return failed(tenantValidation.code, tenantValidation.message);
    }

    const tenantMembership = snapshot.tenantMembership;
    if (!tenantMembership) {
      return failed('MEMBERSHIP_TENANT_NOT_FOUND', 'Tenant membership was not found.');
    }

    const companyMembership = snapshot.companyMembership;
    if (input.companyId) {
      const companyValidation = this.policy.validateCompanyMembership(companyMembership, {
        actorId: input.actorId,
        tenantId: input.tenantId,
        companyId: input.companyId,
      });
      if (!companyValidation.valid) {
        return failed(companyValidation.code, companyValidation.message);
      }
    }

    const context: MembershipContext = {
      actorId: input.actorId,
      tenantId: input.tenantId,
      ...(input.companyId ? { companyId: input.companyId } : {}),
      tenantMembership,
      ...(companyMembership ? { companyMembership } : {}),
      tenantRole: tenantMembership.role,
      ...(companyMembership ? { companyRole: companyMembership.role } : {}),
      status: companyMembership?.status ?? tenantMembership.status,
      allowedCompanyIds: snapshot.companyMemberships.map((company) => company.companyId).sort(),
      allowedBusinessUnitIds: input.companyId && companyMembership ? snapshot.businessUnitIds : [],
      roles: uniqueRoles([tenantMembership.role, ...snapshot.roles, ...(companyMembership ? [companyMembership.role] : [])]),
    };

    const contextValidation = this.policy.validateContext(context);
    if (!contextValidation.valid) {
      return failed(contextValidation.code, contextValidation.message);
    }

    return {
      success: true,
      context,
    };
  }
}

function uniqueRoles(roles: string[]): MembershipContext['roles'] {
  return [...new Set(roles)].sort() as MembershipContext['roles'];
}

function failed(
  code: Exclude<MembershipResolutionResult, { success: true }>['code'],
  message: string,
): MembershipResolutionResult {
  return {
    success: false,
    code,
    message,
  };
}
