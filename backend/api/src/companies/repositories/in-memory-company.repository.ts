import { assertTenantScopedQuery } from '../../database/index.js';

import type { TenantContext } from '../../tenant/index.js';
import type { Company } from '../context/index.js';
import type {
  CompanyProfileUpdateInput,
  CompanyLookupById,
  CompanyLookupBySlug,
  CompanyRepository,
} from './company.repository.js';

export type InMemoryCompanyRepositoryData = {
  companies?: Company[];
};

export class InMemoryCompanyRepository implements CompanyRepository {
  private readonly companies: Company[];

  constructor(data: InMemoryCompanyRepositoryData = {}) {
    // Cópia: o repositório altera a lista; os dados de exemplo de quem o criou não mudam junto.
    this.companies = [...(data.companies ?? [])];
  }

  async getCompanyById(tenantContext: TenantContext, input: CompanyLookupById): Promise<Company | undefined> {
    const company = this.companies.find((item) => item.id === input.companyId);
    if (!company) {
      assertTenantScopedQuery(tenantContext, {
        tenantId: tenantContext.identity.tenantId,
        allowSystemOperation: tenantContext.systemOperation,
      });
      return undefined;
    }

    assertTenantScopedQuery(tenantContext, {
      tenantId: company.tenantId,
      companyId: company.id,
      requireCompany: true,
      allowSystemOperation: tenantContext.systemOperation,
    });

    return company;
  }

  async getCompanyBySlug(tenantContext: TenantContext, input: CompanyLookupBySlug): Promise<Company | undefined> {
    assertTenantScopedQuery(tenantContext, {
      tenantId: input.tenantId,
      allowSystemOperation: tenantContext.systemOperation,
    });

    return this.companies.find((company) => company.tenantId === input.tenantId && company.slug === input.slug);
  }

  async listCompaniesForTenant(tenantContext: TenantContext, tenantId: string): Promise<Company[]> {
    assertTenantScopedQuery(tenantContext, {
      tenantId,
      allowSystemOperation: tenantContext.systemOperation,
    });

    return this.companies.filter((company) => company.tenantId === tenantId);
  }

  async updateCompanyProfile(
    tenantContext: TenantContext,
    input: CompanyProfileUpdateInput,
  ): Promise<Company | undefined> {
    const index = this.companies.findIndex((item) => item.id === input.companyId);
    if (index < 0) {
      assertTenantScopedQuery(tenantContext, {
        tenantId: tenantContext.identity.tenantId,
        allowSystemOperation: tenantContext.systemOperation,
      });
      return undefined;
    }

    const current = this.companies[index];
    if (!current) {
      return undefined;
    }

    assertTenantScopedQuery(tenantContext, {
      tenantId: current.tenantId,
      companyId: current.id,
      requireCompany: true,
      allowSystemOperation: tenantContext.systemOperation,
    });

    const next: Company = {
      ...current,
      ...(input.name ? { name: input.name } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.type ? { type: input.type } : {}),
      updatedAt: new Date().toISOString(),
    };
    this.companies[index] = next;

    return next;
  }
}
