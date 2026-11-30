import type { TenantContext } from '../../tenant/index.js';
import type { Company } from '../context/index.js';

export type CompanyLookupById = {
  companyId: string;
};

export type CompanyLookupBySlug = {
  tenantId: string;
  slug: string;
};

export type CompanyProfileUpdateInput = {
  companyId: string;
  name?: string;
  slug?: string;
};

export interface CompanyRepository {
  getCompanyById(tenantContext: TenantContext, input: CompanyLookupById): Promise<Company | undefined>;
  getCompanyBySlug(tenantContext: TenantContext, input: CompanyLookupBySlug): Promise<Company | undefined>;
  listCompaniesForTenant(tenantContext: TenantContext, tenantId: string): Promise<Company[]>;
  updateCompanyProfile(tenantContext: TenantContext, input: CompanyProfileUpdateInput): Promise<Company | undefined>;
}
