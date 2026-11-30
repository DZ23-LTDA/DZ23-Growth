import type { CompaniesService, ValidateCompanyAccessInput } from '../services/index.js';
import type { CompanyValidationResult } from '../context/index.js';
import type { TenantContext } from '../../tenant/index.js';

export class ValidateCompanyAccessUseCase {
  constructor(private readonly companies: CompaniesService) {}

  async execute(
    tenantContext: TenantContext,
    input: ValidateCompanyAccessInput,
  ): Promise<CompanyValidationResult> {
    return this.companies.validateCompanyAccess(tenantContext, input);
  }
}
