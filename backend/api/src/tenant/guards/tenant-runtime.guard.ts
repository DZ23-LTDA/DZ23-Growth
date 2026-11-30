import { TenantRepositoryGuardError } from '../../database/index.js';

import type { TenantContext } from '../context/index.js';

export type TenantRuntimeInput = {
  tenantId?: string;
  companyId?: string;
};

export function assertTenantContextPresent(context: TenantContext | undefined): asserts context is TenantContext {
  if (!context?.identity.tenantId?.trim()) {
    throw new TenantRepositoryGuardError('TENANT_REQUIRED', 'TenantContext is required as runtime authority.');
  }
}

export function assertCompanyWithinTenantContext(
  context: TenantContext,
  companyId: string | undefined,
): void {
  if (!companyId?.trim()) {
    return;
  }

  if (context.identity.companyId && context.identity.companyId !== companyId) {
    throw new TenantRepositoryGuardError('COMPANY_TENANT_MISMATCH', 'Company does not match TenantContext.');
  }

  if (context.policy.allowedCompanyIds.length > 0 && !context.policy.allowedCompanyIds.includes(companyId)) {
    throw new TenantRepositoryGuardError('COMPANY_TENANT_MISMATCH', 'Company is not allowed by TenantContext.');
  }
}

export function assertTenantContextMatchesInput(
  context: TenantContext | undefined,
  input: TenantRuntimeInput,
): asserts context is TenantContext {
  assertTenantContextPresent(context);

  if (input.tenantId && input.tenantId !== context.identity.tenantId) {
    throw new TenantRepositoryGuardError('TENANT_CROSS_ACCESS_DENIED', 'Input tenantId does not match TenantContext.');
  }

  assertCompanyWithinTenantContext(context, input.companyId);
}

export function tenantRuntimeScope(context: TenantContext): { tenantId: string; companyId?: string } {
  assertTenantContextPresent(context);

  return {
    tenantId: context.identity.tenantId,
    ...(context.identity.companyId ? { companyId: context.identity.companyId } : {}),
  };
}

