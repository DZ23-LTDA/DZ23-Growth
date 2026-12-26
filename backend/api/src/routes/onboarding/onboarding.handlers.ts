import { successResponse } from '../../core/responses.js';
import { accountChangesFor, breachedPasswordCheckerFor } from '../../auth/index.js';
import { auditHook, auditSinkOf } from '../../audit-trail/audit-writer.js';
import { requireAuthentication, requirePermission } from '../../security/index.js';
import {
  isProfileOnboardingResponsibleRole,
  profileOnboardingRole,
} from '../auth/public-auth.handlers.js';
import {
  completeBillingOnboardingSchema,
  completeProfileOnboardingSchema,
  completeOperationalOnboardingSchema,
} from './onboarding.schemas.js';

import { effectiveMembershipRole } from '../../membership/context/effective-role.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SuccessResponse } from '../../core/responses.js';
import type { CompleteOnboardingResult } from '../../billing/index.js';
import { resolveBusinessNichePackage } from '../../operational-onboarding/index.js';

export async function handleCompleteBillingOnboarding(
  request: FastifyRequest,
  app: FastifyInstance,
): Promise<SuccessResponse<CompleteOnboardingResult>> {
  const body = completeBillingOnboardingSchema.parse(request.body);
  return successResponse(await app.billingProvisioning.completeOnboarding(body, accountChangesFor(app), breachedPasswordCheckerFor(app)), request.id);
}

export async function handleCompleteProfileOnboarding(
  request: FastifyRequest,
  app: FastifyInstance,
) {
  const actor = requireAuthentication(request);
  completeProfileOnboardingSchema.parse(request.body ?? {});
  const membership = request.membershipContext;
  if (!membership) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_CONTEXT_REQUIRED',
      'Authenticated company context is required.',
      400,
    );
  }
  const companyIds = membership.companyId
    ? [membership.companyId]
    : [...new Set(membership.allowedCompanyIds)];
  if (companyIds.length !== 1) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_COMPANY_REQUIRED',
      'Select exactly one company before completing onboarding.',
      409,
    );
  }
  const companyId = companyIds[0]!;
  const effectiveRole = profileOnboardingRole(
    membership.tenantRole,
    membership.companyRole,
  );
  if (!isProfileOnboardingResponsibleRole(effectiveRole)) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_ROLE_FORBIDDEN',
      'Only a tenant or company owner or administrator can complete onboarding.',
      403,
    );
  }
  requirePermission(request, 'workspace:data:write', {
    tenantId: membership.tenantId,
    companyId,
    scope: 'company',
  });
  if (!membership.allowedCompanyIds.includes(companyId)) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_COMPANY_FORBIDDEN',
      'Company is not available for this user.',
      403,
    );
  }
  return successResponse(await app.billingProvisioning.completeProfileOnboarding({
    tenantId: membership.tenantId,
    companyId,
    actorId: actor.id,
  }), request.id);
}

export async function handleCompleteOperationalOnboarding(
  request: FastifyRequest,
  app: FastifyInstance,
) {
  const actor = requireAuthentication(request);
  const body = completeOperationalOnboardingSchema.parse(request.body);
  const membership = request.membershipContext;
  if (!membership) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_CONTEXT_REQUIRED',
      'Authenticated company context is required.',
      400,
    );
  }

  const companyIds = membership.companyId
    ? [membership.companyId]
    : [...new Set(membership.allowedCompanyIds)];
  if (companyIds.length !== 1) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_COMPANY_REQUIRED',
      'Select exactly one company before completing onboarding.',
      409,
    );
  }

  const companyId = companyIds[0]!;
  const effectiveRole = profileOnboardingRole(
    membership.tenantRole,
    membership.companyRole,
  );
  if (!isProfileOnboardingResponsibleRole(effectiveRole)) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_ROLE_FORBIDDEN',
      'Only a tenant or company owner or administrator can complete onboarding.',
      403,
    );
  }

  requirePermission(request, 'workspace:data:write', {
    tenantId: membership.tenantId,
    companyId,
    scope: 'company',
  });
  if (!membership.allowedCompanyIds.includes(companyId)) {
    throw new ProfileOnboardingError(
      'PROFILE_ONBOARDING_COMPANY_FORBIDDEN',
      'Company is not available for this user.',
      403,
    );
  }

  const input = operationalInput(request, body, actor.id, membership.tenantId, companyId, effectiveMembershipRole(membership.tenantRole, membership.companyRole));
  // F1-FIX5 item 2.7: company_settings gravado pelo onboarding entra na trilha, na mesma transação.
  return successResponse(await app.operationalOnboarding.complete({ ...input, audit: auditHook(request, auditSinkOf(app)) }), request.id);
}

export async function handleCreateOperationalDeploymentPlan(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const body = completeOperationalOnboardingSchema.parse(request.body);
  const membership = request.membershipContext;
  if (!membership) throw new ProfileOnboardingError('PROFILE_ONBOARDING_CONTEXT_REQUIRED', 'Authenticated company context is required.', 400);
  const companyIds = membership.companyId ? [membership.companyId] : [...new Set(membership.allowedCompanyIds)];
  if (companyIds.length !== 1) throw new ProfileOnboardingError('PROFILE_ONBOARDING_COMPANY_REQUIRED', 'Select exactly one company before planning onboarding.', 409);
  const companyId = companyIds[0]!;
  const effectiveRole = profileOnboardingRole(membership.tenantRole, membership.companyRole);
  if (!isProfileOnboardingResponsibleRole(effectiveRole)) throw new ProfileOnboardingError('PROFILE_ONBOARDING_ROLE_FORBIDDEN', 'Only a tenant or company owner or administrator can plan onboarding.', 403);
  requirePermission(request, 'workspace:data:write', { tenantId: membership.tenantId, companyId, scope: 'company' });
  if (!membership.allowedCompanyIds.includes(companyId)) throw new ProfileOnboardingError('PROFILE_ONBOARDING_COMPANY_FORBIDDEN', 'Company is not available for this user.', 403);
  return successResponse(await app.operationalOnboarding.recommend(operationalInput(request, body, actor.id, membership.tenantId, companyId, effectiveMembershipRole(membership.tenantRole, membership.companyRole))), request.id);
}

export async function handleReviewOperationalDeploymentPlan(request: FastifyRequest, app: FastifyInstance) {
  const actor = requireAuthentication(request);
  const body = completeOperationalOnboardingSchema.parse(request.body);
  const membership = request.membershipContext;
  if (!membership?.companyId || !membership.allowedCompanyIds.includes(membership.companyId)) throw new ProfileOnboardingError('PROFILE_ONBOARDING_COMPANY_REQUIRED', 'Select exactly one company before reviewing onboarding.', 409);
  const effectiveRole = profileOnboardingRole(membership.tenantRole, membership.companyRole);
  if (!isProfileOnboardingResponsibleRole(effectiveRole)) throw new ProfileOnboardingError('PROFILE_ONBOARDING_ROLE_FORBIDDEN', 'Only a tenant or company owner or administrator can review onboarding.', 403);
  requirePermission(request, 'workspace:data:write', { tenantId: membership.tenantId, companyId: membership.companyId, scope: 'company' });
  return successResponse(await app.operationalOnboarding.review(operationalInput(request, body, actor.id, membership.tenantId, membership.companyId, effectiveMembershipRole(membership.tenantRole, membership.companyRole))), request.id);
}

function operationalInput(request: FastifyRequest, body: ReturnType<typeof completeOperationalOnboardingSchema.parse>, actorId: string, tenantId: string, companyId: string, actorRole?: string) {
  const nichePackage = resolveBusinessNichePackage(body.businessType);
  const settings = {
    ...(body.settings.cnpj ? { cnpj: body.settings.cnpj } : {}),
    segment: nichePackage.familyName,
    ...(body.settings.phone ? { phone: body.settings.phone } : {}),
    ...(body.settings.website ? { website: body.settings.website } : {}),
    ...(body.settings.address ? { address: body.settings.address } : {}),
    ...(body.settings.businessHours ? { businessHours: body.settings.businessHours } : {}),
  };
  return {
    tenantId,
    companyId,
    actorId,
    ...(actorRole ? { actorRole } : {}),
    requestId: request.id,
    companyName: body.companyName,
    businessType: body.businessType,
    settings,
    requestedModules: body.requestedModules,
    wantsSofia: body.wantsSofia,
    skill: nichePackage.variationName,
    offeringDescription: body.offeringDescription,
    teamSize: body.teamSize,
    channels: body.channels,
    billingMethods: body.billingMethods,
    attendance: body.attendance,
    hours: body.hours,
    ...(body.deploymentPlanId ? { deploymentPlanId: body.deploymentPlanId } : {}),
  };
}

class ProfileOnboardingError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'ProfileOnboardingError';
  }
}
