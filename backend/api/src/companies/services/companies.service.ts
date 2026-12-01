import { CompanyPolicy } from '../policies/index.js';

import type { BusinessBranch } from '../../../../shared/src/business-branch.js';
import type {
  Company,
  CompanyAccessOperation,
  CompanyType,
  CompanyValidationResult,
} from '../context/index.js';
import type { CompanyRepository } from '../repositories/index.js';
import type { CompanyHealthStatus, CompanyRepositoryFactory } from '../repositories/index.js';
import type { MembershipContext, MembershipService } from '../../membership/index.js';
import type { TenantContext } from '../../tenant/index.js';

export type ValidateCompanyAccessInput = {
  companyId: string;
  actorId?: string;
  membershipContext?: MembershipContext;
  operation?: CompanyAccessOperation;
};

export type UpdateCompanyProfileInput = {
  companyId: string;
  name?: string;
  slug?: string;
};

/** companies.type que acompanha o ramo gravado em company_settings (F1-A4). */
export function companyTypeForBranch(branch: BusinessBranch): Exclude<CompanyType, 'internal'> {
  switch (branch) {
    case 'comercio':
    case 'industria':
      return 'commerce';
    case 'servicos':
      return 'services';
    case 'misto':
      return 'services_and_commerce';
  }
}

export class CompaniesService {
  constructor(
    private readonly source: CompanyRepository | CompanyRepositoryFactory,
    private readonly policy = new CompanyPolicy(),
    private readonly membership?: MembershipService,
  ) {}

  async getCompanyById(tenantContext: TenantContext, companyId: string): Promise<Company | undefined> {
    return (await this.repository()).getCompanyById(tenantContext, { companyId });
  }

  async getCompanyBySlug(tenantContext: TenantContext, slug: string): Promise<Company | undefined> {
    return (await this.repository()).getCompanyBySlug(tenantContext, {
      tenantId: tenantContext.identity.tenantId,
      slug,
    });
  }

  async listCompaniesForTenant(tenantContext: TenantContext): Promise<Company[]> {
    return (await this.repository()).listCompaniesForTenant(tenantContext, tenantContext.identity.tenantId);
  }

  async updateCompanyProfile(
    tenantContext: TenantContext,
    input: UpdateCompanyProfileInput,
  ): Promise<Company | undefined> {
    const normalizedName = input.name?.trim();
    const normalizedSlug = input.slug ? normalizeCompanySlug(input.slug) : undefined;

    if (normalizedSlug) {
      const existing = await this.getCompanyBySlug(tenantContext, normalizedSlug);
      if (existing && existing.id !== input.companyId) {
        return undefined;
      }
    }

    return (await this.repository()).updateCompanyProfile(tenantContext, {
      companyId: input.companyId,
      ...(normalizedName ? { name: normalizedName } : {}),
      ...(normalizedSlug ? { slug: normalizedSlug } : {}),
    });
  }

  /**
   * Grava em companies.type o tipo que corresponde ao ramo (F1-A4). Empresa interna da plataforma
   * não muda de tipo. Idempotente: pode ser repetido sem efeito colateral.
   */
  async syncCompanyTypeWithBranch(
    tenantContext: TenantContext,
    companyId: string,
    branch: BusinessBranch,
  ): Promise<Company | undefined> {
    const company = await this.getCompanyById(tenantContext, companyId);
    if (!company || company.type === 'internal') {
      return company;
    }

    return (await this.repository()).updateCompanyProfile(tenantContext, {
      companyId,
      type: companyTypeForBranch(branch),
    });
  }

  async validateCompanyAccess(
    tenantContext: TenantContext,
    input: ValidateCompanyAccessInput,
  ): Promise<CompanyValidationResult> {
    const company = await this.getCompanyById(tenantContext, input.companyId);
    const membershipContext = input.membershipContext
      ?? await this.resolveMembershipContext(tenantContext, input.actorId, input.companyId);

    return this.policy.validateAccess({
      tenantContext,
      company,
      membershipContext,
      operation: input.operation ?? 'active_context',
    });
  }

  async health(): Promise<CompanyHealthStatus> {
    if ('health' in this.source) {
      return this.source.health();
    }

    return {
      status: 'fallback',
      repository: 'in-memory',
      databaseStatus: 'disconnected',
      checkedAt: new Date().toISOString(),
    };
  }

  async shutdown(): Promise<void> {
    return Promise.resolve();
  }

  private resolvedRepository?: CompanyRepository;

  /**
   * Resolved once, then reused.
   *
   * Every call used to go through the factory, and the factory pings the
   * database with `select 1` to decide which repository to hand back. That
   * doubled the round trips of every business operation in the product — on the
   * authentication path, of every authenticated request — to answer a question
   * the very next query would have answered by failing.
   *
   * Only success is memoised: caching an unavailable repository would keep the
   * service broken after the database recovered.
   */
  private async repository(): Promise<CompanyRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    if ('create' in this.source) {
      const created = await this.source.create();
      if (created.health.status === 'unavailable') {
        return created.repository;
      }
      this.resolvedRepository = created.repository;

      return this.resolvedRepository;
    }

    this.resolvedRepository = this.source;

    return this.source;
  }

  private async resolveMembershipContext(
    tenantContext: TenantContext,
    actorId: string | undefined,
    companyId: string,
  ): Promise<MembershipContext | undefined> {
    if (!actorId || !this.membership) {
      return undefined;
    }

    const resolution = await this.membership.resolveMembership(tenantContext, {
      actorId,
      tenantId: tenantContext.identity.tenantId,
      companyId,
    });

    return resolution.success ? resolution.context : undefined;
  }
}

function normalizeCompanySlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}
