import type { TenantContext } from '../../tenant/index.js';
import type { Company, CompanyType } from '../context/index.js';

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
  /** F1-A4: tipo que acompanha o ramo gravado em company_settings. */
  type?: CompanyType;
};

export interface CompanyRepository {
  getCompanyById(tenantContext: TenantContext, input: CompanyLookupById): Promise<Company | undefined>;
  getCompanyBySlug(tenantContext: TenantContext, input: CompanyLookupBySlug): Promise<Company | undefined>;
  listCompaniesForTenant(tenantContext: TenantContext, tenantId: string): Promise<Company[]>;
  updateCompanyProfile(tenantContext: TenantContext, input: CompanyProfileUpdateInput): Promise<Company | undefined>;
}
