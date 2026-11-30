import { createTenantContextFromRequest } from '../../../composition/index.js';
import { applyInternalRoutePolicy, internalSuccess } from '../internal-route.helpers.js';
import { internalCompanyContextPolicy } from './internal-companies.policies.js';
import { internalCompanyContextParamsSchema } from './internal-companies.schemas.js';

import { effectiveMembershipRole } from '../../../membership/context/effective-role.js';
import type { FastifyRequest } from 'fastify';
import type { CompaniesService } from '../../../companies/index.js';
import type { SuccessResponse } from '../../../core/responses.js';

export type InternalCompanyContextResult = {
  tenantId: string;
  companyId: string;
  company: {
    id: string;
    tenantId: string;
    slug: string;
    name: string;
    status: string;
    type: string;
  };
  access: {
    actorId: string;
    role: string;
  };
};

export type InternalCompanyContextHandlerDependencies = {
  companies: CompaniesService;
};

export async function handleInternalCompanyContext(
  request: FastifyRequest,
  dependencies: InternalCompanyContextHandlerDependencies,
): Promise<SuccessResponse<InternalCompanyContextResult>> {
  const params = internalCompanyContextParamsSchema.parse(request.params);
  applyInternalRoutePolicy(request, internalCompanyContextPolicy, params);
  const tenantContext = createTenantContextFromRequest(request);
  const result = await safeValidateCompanyAccess(dependencies, tenantContext, params.companyId, request);

  if (!result.valid) {
    throw new InternalCompanyContextError(result.code, result.message);
  }

  return internalSuccess(request, {
    tenantId: result.context.tenantId,
    companyId: result.context.companyId,
    company: {
      id: result.context.company.id,
      tenantId: result.context.company.tenantId,
      slug: result.context.company.slug,
      name: result.context.company.name,
      status: result.context.company.status,
      type: result.context.company.type,
    },
    access: {
      actorId: result.context.membershipContext.actorId,
      role: effectiveMembershipRole(result.context.membershipContext.tenantRole, result.context.membershipContext.companyRole),
    },
  });
}

class InternalCompanyContextError extends Error {
  readonly statusCode = 403;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'InternalCompanyContextError';
  }
}

async function safeValidateCompanyAccess(
  dependencies: InternalCompanyContextHandlerDependencies,
  tenantContext: ReturnType<typeof createTenantContextFromRequest>,
  companyId: string,
  request: FastifyRequest,
) {
  try {
    return await dependencies.companies.validateCompanyAccess(tenantContext, {
      companyId,
      operation: 'read',
      ...(request.membershipContext ? { membershipContext: request.membershipContext } : {}),
    });
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
      throw new InternalCompanyContextError(error.code, 'Company context validation failed.');
    }

    throw error;
  }
}
