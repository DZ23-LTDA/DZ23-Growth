import type { CompaniesService } from '../services/index.js';
import type { TenantContext } from '../../tenant/index.js';
import type { CompanySettings, CompanySettingsLookup, CompanySettingsPatch } from './company-settings.types.js';
import type { CompanySettingsRepositoryContract } from './company-settings.repository.js';

export class CompanySettingsService {
  constructor(
    private readonly repository: CompanySettingsRepositoryContract,
    private readonly companies: CompaniesService,
  ) {}

  async get(tenantContext: TenantContext, input: CompanySettingsLookup): Promise<CompanySettings> {
    await this.assertCompanyExists(tenantContext, input.companyId);
    const settings = await this.repository.get(input);

    return settings ?? {
      tenantId: input.tenantId,
      companyId: input.companyId,
    };
  }

  async update(
    tenantContext: TenantContext,
    input: CompanySettingsLookup & { patch: CompanySettingsPatch; actorId: string },
  ): Promise<CompanySettings> {
    await this.assertCompanyExists(tenantContext, input.companyId);

    return this.repository.upsert(input);
  }

  private async assertCompanyExists(tenantContext: TenantContext, companyId: string): Promise<void> {
    const company = await this.companies.getCompanyById(tenantContext, companyId);
    if (!company) {
      throw new CompanySettingsError('COMPANY_NOT_FOUND', 'Company was not found.', 404);
    }
  }
}

export class CompanySettingsError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'CompanySettingsError';
  }
}
