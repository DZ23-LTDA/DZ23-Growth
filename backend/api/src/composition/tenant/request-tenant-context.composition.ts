import {
  buildRequestSecurityContext,
} from '../../security/index.js';
import { TenantResolver } from '../../tenant/index.js';

import type { FastifyRequest } from 'fastify';
import type {
  TenantContext,
  TenantValidationCode,
} from '../../tenant/index.js';

export type TenantScopedInput = {
  tenantId?: string;
  companyId?: string;
};

export class TenantCompositionError extends Error {
  readonly statusCode = 400;

  constructor(
    readonly code: TenantValidationCode,
    message: string,
  ) {
    super(message);
    this.name = 'TenantCompositionError';
  }
}

export function createTenantContextFromRequest(request: FastifyRequest): TenantContext {
  const requestContext = buildRequestSecurityContext(request);
  const resolver = new TenantResolver();
  const resolved = resolver.resolveFromRequestContext(requestContext);

  if (!resolved.success || !resolved.context) {
    throw new TenantCompositionError(
      resolved.code ?? 'TENANT_CONTEXT_INVALID',
      resolved.message ?? 'Tenant context could not be resolved from request.',
    );
  }

  return resolved.context;
}

export function applyTenantContextToInput<TInput extends TenantScopedInput>(
  tenantContext: TenantContext,
  input: TInput,
): TInput & { tenantId: string } {
  if (input.tenantId && input.tenantId !== tenantContext.identity.tenantId) {
    throw new TenantCompositionError(
      'TENANT_CROSS_ACCESS_DENIED',
      'Input tenantId does not match resolved tenant context.',
    );
  }

  if (
    input.companyId
    && tenantContext.identity.companyId
    && input.companyId !== tenantContext.identity.companyId
  ) {
    throw new TenantCompositionError(
      'COMPANY_TENANT_MISMATCH',
      'Input companyId does not match resolved tenant context.',
    );
  }

  if (
    input.companyId
    && tenantContext.policy.allowedCompanyIds.length > 0
    && !tenantContext.policy.allowedCompanyIds.includes(input.companyId)
  ) {
    throw new TenantCompositionError(
      'COMPANY_TENANT_MISMATCH',
      'Input companyId is not allowed by resolved tenant context.',
    );
  }

  return {
    ...input,
    tenantId: tenantContext.identity.tenantId,
    ...(tenantContext.identity.companyId ? { companyId: tenantContext.identity.companyId } : {}),
  };
}
