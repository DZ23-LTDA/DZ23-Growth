import { TenantPolicy } from '../policies/index.js';

import type { TenantContext, TenantValidationResult } from '../context/index.js';

export class TenantGuard {
  constructor(private readonly policy = new TenantPolicy()) {}

  requireTenant(context: TenantContext): TenantValidationResult {
    if (!context.identity.tenantId.trim()) {
      return {
        valid: false,
        code: 'TENANT_REQUIRED',
        message: 'Tenant is required.',
      };
    }

    return { valid: true };
  }

  requireCompany(context: TenantContext): TenantValidationResult {
    if (!context.identity.companyId?.trim()) {
      return {
        valid: false,
        code: 'COMPANY_REQUIRED',
        message: 'Company is required.',
      };
    }

    return { valid: true };
  }

  assertTenantAccess(context: TenantContext, tenantId: string): TenantValidationResult {
    return this.policy.assertSameTenant(context, tenantId);
  }

  assertCompanyAccess(context: TenantContext, companyId: string): TenantValidationResult {
    return this.policy.assertCompany(context, companyId);
  }

  assertSystemOperation(context: TenantContext): TenantValidationResult {
    if (!context.systemOperation || !context.policy.allowSystemOperation) {
      return {
        valid: false,
        code: 'SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED',
        message: 'System operation requires explicit flag.',
      };
    }

    return { valid: true };
  }

  validate(context: TenantContext): TenantValidationResult {
    return this.policy.validate(context);
  }
}
