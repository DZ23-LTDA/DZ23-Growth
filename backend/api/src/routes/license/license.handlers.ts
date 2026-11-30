import { successResponse } from '../../core/responses.js';
import { checkFeatureSchema, licenseQuerySchema } from './license.schemas.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type {
  FeatureCheckResult,
  LicenseValidationResult,
  PlanLimitsResult,
} from '../../billing/index.js';

type LicenseScope = {
  tenantId: string;
  companyId: string;
  actorId?: string;
  actorRole?: string;
  requestId: string;
};

export async function handleLicenseStatus(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<LicenseValidationResult>> {
  const query = licenseQuerySchema.parse(request.query);
  const scope = resolveLicenseScope(request, query.companyId);

  return successResponse(await app.billing.licenses.validateLicense(scope), request.id);
}

export async function handleLicenseFeatures(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<{ features: FeatureCheckResult[] }>> {
  const query = licenseQuerySchema.parse(request.query);
  const scope = resolveLicenseScope(request, query.companyId);

  return successResponse({ features: await app.billing.features.listFeatures(scope) }, request.id);
}

export async function handleLicenseLimits(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<PlanLimitsResult>> {
  const query = licenseQuerySchema.parse(request.query);
  const scope = resolveLicenseScope(request, query.companyId);

  return successResponse(await app.billing.features.getPlanLimits(scope), request.id);
}

export async function handleCheckLicenseFeature(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<FeatureCheckResult>> {
  const body = checkFeatureSchema.parse(request.body);
  const scope = resolveLicenseScope(request, body.companyId);

  return successResponse(await app.billing.features.checkFeature({
    ...scope,
    featureKey: body.featureKey,
  }), request.id);
}

function resolveLicenseScope(request: FastifyRequest, requestedCompanyId?: string): LicenseScope {
  const membershipContext = request.membershipContext;
  const actor = request.actor;
  if (!membershipContext || !actor) {
    throw new LicenseRouteError('LICENSE_MEMBERSHIP_REQUIRED', 'Membership context is required.', 401);
  }

  const companyId = requestedCompanyId ?? membershipContext.companyId ?? membershipContext.allowedCompanyIds[0];
  if (!companyId) {
    throw new LicenseRouteError('LICENSE_COMPANY_REQUIRED', 'Company context is required.');
  }

  if (!membershipContext.allowedCompanyIds.includes(companyId)) {
    throw new LicenseRouteError('LICENSE_COMPANY_FORBIDDEN', 'Company context is not allowed.', 403);
  }

  return {
    tenantId: membershipContext.tenantId,
    companyId,
    actorId: actor.id,
    actorRole: actor.role,
    requestId: request.id,
  };
}

class LicenseRouteError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'LicenseRouteError';
  }
}
