import type {
  TenantContext,
  TenantValidationResult,
} from '../context/index.js';

export class TenantPolicy {
  validate(context: TenantContext): TenantValidationResult {
    if (!context.identity.tenantId.trim()) {
      return invalid('TENANT_REQUIRED', 'Tenant is required.');
    }

    if (context.policy.requireCompany && !context.identity.companyId?.trim()) {
      return invalid('COMPANY_REQUIRED', 'Company is required for this tenant scope.');
    }

    if (context.actor) {
      const actorTenantId = context.actor.tenantId;
      if (!actorTenantId) {
        return invalid('ACTOR_TENANT_REQUIRED', 'Actor tenant is required.');
      }

      if (actorTenantId !== context.identity.tenantId) {
        return invalid('TENANT_CROSS_ACCESS_DENIED', 'Actor cannot access another tenant.');
      }
    }

    if (
      context.identity.companyId
      && context.policy.allowedCompanyIds.length > 0
      && !context.policy.allowedCompanyIds.includes(context.identity.companyId)
    ) {
      return invalid('COMPANY_TENANT_MISMATCH', 'Company does not belong to tenant context.');
    }

    if (context.source === 'internal_service' && !context.policy.allowInternalService) {
      return invalid('TENANT_CONTEXT_INVALID', 'Internal service is not allowed by tenant policy.');
    }

    if (context.systemOperation && !context.policy.allowSystemOperation) {
      return invalid('SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED', 'System operation requires explicit policy.');
    }

    return { valid: true };
  }

  assertSameTenant(context: TenantContext, tenantId: string): TenantValidationResult {
    if (context.identity.tenantId !== tenantId) {
      return invalid('TENANT_CROSS_ACCESS_DENIED', 'Cross-tenant access is denied.');
    }

    return { valid: true };
  }

  assertCompany(context: TenantContext, companyId: string): TenantValidationResult {
    if (context.identity.companyId !== companyId) {
      return invalid('COMPANY_TENANT_MISMATCH', 'Company does not match tenant context.');
    }

    return { valid: true };
  }
}

function invalid(
  code: NonNullable<TenantValidationResult['code']>,
  message: string,
): TenantValidationResult {
  return {
    valid: false,
    code,
    message,
  };
}
