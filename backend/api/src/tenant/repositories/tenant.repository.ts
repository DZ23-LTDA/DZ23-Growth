export type TenantRecord = {
  tenantId: string;
  active: boolean;
};

export type TenantCompanyRecord = {
  tenantId: string;
  companyId: string;
  active: boolean;
};

export interface TenantRepository {
  findTenantById(tenantId: string): Promise<TenantRecord | undefined>;
  findCompanyById(tenantId: string, companyId: string): Promise<TenantCompanyRecord | undefined>;
  companyBelongsToTenant(tenantId: string, companyId: string): Promise<boolean>;
}
