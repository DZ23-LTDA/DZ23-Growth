import {
  TenantRepositoryGuardError,
  assertTenantScopedQuery,
} from '../../database/index.js';
import {
  companyStatuses,
  companyTypes,
} from '../context/index.js';

import type { TenantContext } from '../../tenant/index.js';
import type { Company } from '../context/index.js';
import type {
  CompanyLookupById,
  CompanyLookupBySlug,
  CompanyProfileUpdateInput,
  CompanyRepository,
} from './company.repository.js';

export type CompanyPersistenceRow = {
  id: string;
  tenantId: string;
  slug: string;
  name: string;
  status: string;
  type?: string;
  createdAt: Date;
  updatedAt: Date;
};

export interface CompanyPersistenceClient {
  findCompanyById(tenantId: string, companyId: string): Promise<CompanyPersistenceRow | undefined>;
  findCompanyBySlug(tenantId: string, slug: string): Promise<CompanyPersistenceRow | undefined>;
  findCompaniesByTenant(tenantId: string): Promise<CompanyPersistenceRow[]>;
  updateCompanyProfile(input: {
    tenantId: string;
    companyId: string;
    name?: string;
    slug?: string;
    type?: string;
  }): Promise<CompanyPersistenceRow | undefined>;
}

export class CompaniesUnavailableError extends Error {
  readonly code = 'COMPANIES_UNAVAILABLE';

  constructor(message = 'Companies repository is unavailable.') {
    super(message);
    this.name = 'CompaniesUnavailableError';
  }
}

export class DrizzleCompanyRepository implements CompanyRepository {
  constructor(
    private readonly client: CompanyPersistenceClient,
  ) {}

  async getCompanyById(tenantContext: TenantContext, input: CompanyLookupById): Promise<Company | undefined> {
    try {
      const row = await this.client.findCompanyById(tenantContext.identity.tenantId, input.companyId);
      if (!row) {
        assertTenantScopedQuery(tenantContext, {
          tenantId: tenantContext.identity.tenantId,
          allowSystemOperation: tenantContext.systemOperation,
        });
        return undefined;
      }

      this.assertCompany(tenantContext, row.tenantId, row.id);

      return toCompany(row);
    } catch (error) {
      throw normalizeCompaniesError(error);
    }
  }

  async getCompanyBySlug(tenantContext: TenantContext, input: CompanyLookupBySlug): Promise<Company | undefined> {
    this.assertTenant(tenantContext, input.tenantId);

    try {
      const row = await this.client.findCompanyBySlug(input.tenantId, input.slug);

      return row ? toCompany(row) : undefined;
    } catch (error) {
      throw normalizeCompaniesError(error);
    }
  }

  async listCompaniesForTenant(tenantContext: TenantContext, tenantId: string): Promise<Company[]> {
    this.assertTenant(tenantContext, tenantId);

    try {
      const rows = await this.client.findCompaniesByTenant(tenantId);

      return rows.map(toCompany);
    } catch (error) {
      throw normalizeCompaniesError(error);
    }
  }

  async updateCompanyProfile(
    tenantContext: TenantContext,
    input: CompanyProfileUpdateInput,
  ): Promise<Company | undefined> {
    try {
      const current = await this.client.findCompanyById(tenantContext.identity.tenantId, input.companyId);
      if (!current) {
        assertTenantScopedQuery(tenantContext, {
          tenantId: tenantContext.identity.tenantId,
          allowSystemOperation: tenantContext.systemOperation,
        });
        return undefined;
      }

      this.assertCompany(tenantContext, current.tenantId, current.id);
      const row = await this.client.updateCompanyProfile({
        tenantId: current.tenantId,
        companyId: current.id,
        ...(input.name ? { name: input.name } : {}),
        ...(input.slug ? { slug: input.slug } : {}),
        ...(input.type ? { type: input.type } : {}),
      });

      return row ? toCompany(row) : undefined;
    } catch (error) {
      throw normalizeCompaniesError(error);
    }
  }

  private assertTenant(tenantContext: TenantContext, tenantId: string): void {
    assertTenantScopedQuery(tenantContext, {
      tenantId,
      allowSystemOperation: tenantContext.systemOperation,
    });
  }

  private assertCompany(tenantContext: TenantContext, tenantId: string, companyId: string): void {
    assertTenantScopedQuery(tenantContext, {
      tenantId,
      companyId,
      requireCompany: true,
      allowSystemOperation: tenantContext.systemOperation,
    });
  }
}

function toCompany(row: CompanyPersistenceRow): Company {
  const status = companyStatuses.includes(row.status as Company['status'])
    ? row.status as Company['status']
    : 'inactive';
  const type = row.type && companyTypes.includes(row.type as Company['type'])
    ? row.type as Company['type']
    : 'services_and_commerce';

  return {
    id: row.id,
    tenantId: row.tenantId,
    slug: row.slug,
    name: row.name,
    status,
    type,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function normalizeCompaniesError(error: unknown): Error {
  if (error instanceof TenantRepositoryGuardError || error instanceof CompaniesUnavailableError) {
    return error;
  }

  return new CompaniesUnavailableError();
}
