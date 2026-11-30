import { createTenantContext } from '../context/index.js';
import { TenantPolicy } from '../policies/index.js';

import type {
  TenantContext,
  TenantResolutionResult,
} from '../context/index.js';
import type {
  AuthenticatedActor,
  InternalServiceIdentity,
  RequestSecurityContext,
} from '../../security/index.js';
import type { MembershipContext } from '../../membership/index.js';

export type ResolveFromActorOptions = {
  companyId?: string;
  requireCompany?: boolean;
  requestId?: string;
  membershipContext?: MembershipContext;
};

export type ResolveFromInternalServiceInput = {
  service: InternalServiceIdentity;
  tenantId: string;
  companyId?: string;
  requestId?: string;
  boundTenantId?: string;
  requireCompany?: boolean;
};

export type ResolveSystemContextInput = {
  tenantId: string;
  companyId?: string;
  requestId?: string;
  explicitSystemOperation: boolean;
};

export class TenantResolver {
  constructor(private readonly policy = new TenantPolicy()) {}

  resolveFromAuthenticatedActor(
    actor: AuthenticatedActor,
    options: ResolveFromActorOptions = {},
  ): TenantResolutionResult {
    if (!actor.tenantId?.trim()) {
      return failed('ACTOR_TENANT_REQUIRED', 'Authenticated actor must have a tenant.');
    }

    const membershipValidation = validateMembershipForActor(actor, options.membershipContext, options.companyId);
    if (!membershipValidation.success) {
      return membershipValidation;
    }

    const companyId = options.companyId ?? options.membershipContext?.companyId ?? actor.companyId;
    const allowedCompanyIds = options.membershipContext?.allowedCompanyIds
      ?? actor.companyIds
      ?? (actor.companyId ? [actor.companyId] : []);
    const context = createTenantContext({
      identity: {
        tenantId: options.membershipContext?.tenantId ?? actor.tenantId,
        actorId: actor.id,
        actorRole: actor.role,
        ...(companyId ? { companyId } : {}),
        ...(options.requestId ? { requestId: options.requestId } : {}),
      },
      scope: companyId ? 'company' : 'actor',
      source: 'authenticated_actor',
      actor,
      policy: {
        requireCompany: options.requireCompany ?? false,
        allowedCompanyIds,
      },
    });

    return this.validate(context);
  }

  resolveFromInternalService(input: ResolveFromInternalServiceInput): TenantResolutionResult {
    if (input.boundTenantId && input.boundTenantId !== input.tenantId) {
      return failed('INTERNAL_SERVICE_TENANT_MISMATCH', 'Internal service cannot switch tenant.');
    }

    const context = createTenantContext({
      identity: {
        tenantId: input.tenantId,
        serviceName: input.service.serviceName,
        ...(input.companyId ? { companyId: input.companyId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
      scope: input.companyId ? 'company' : 'internal_service',
      source: 'internal_service',
      internalService: input.service,
      policy: {
        requireCompany: input.requireCompany ?? false,
        allowInternalService: true,
        allowedCompanyIds: input.companyId ? [input.companyId] : [],
      },
    });

    return this.validate(context);
  }

  resolveFromRequestContext(context: RequestSecurityContext): TenantResolutionResult {
    if (!context.tenant.tenantId?.trim()) {
      return failed('TENANT_REQUIRED', 'Request context does not contain tenant.');
    }

    const tenantContext = createTenantContext({
      identity: {
        tenantId: context.tenant.tenantId,
        ...(context.tenant.companyId ? { companyId: context.tenant.companyId } : {}),
        ...(context.actor.actorId ? { actorId: context.actor.actorId } : {}),
        ...(context.actor.actorRole ? { actorRole: context.actor.actorRole } : {}),
        requestId: context.requestId,
      },
      scope: context.tenant.companyId ? 'company' : 'tenant',
      source: 'request_context',
      request: {
        requestId: context.requestId,
        routeMethod: context.routeMethod,
        routePath: context.routePath,
      },
      policy: {
        allowedCompanyIds: context.tenant.allowedCompanyIds,
      },
    });

    return this.validate(tenantContext);
  }

  resolveSystemContext(input: ResolveSystemContextInput): TenantResolutionResult {
    if (!input.explicitSystemOperation) {
      return failed('SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED', 'System operation requires explicit flag.');
    }

    const context = createTenantContext({
      identity: {
        tenantId: input.tenantId,
        ...(input.companyId ? { companyId: input.companyId } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
      },
      scope: 'system',
      source: 'system_operation',
      systemOperation: true,
      policy: {
        allowSystemOperation: true,
        allowedCompanyIds: input.companyId ? [input.companyId] : [],
      },
    });

    return this.validate(context);
  }

  private validate(context: TenantContext): TenantResolutionResult {
    const validation = this.policy.validate(context);
    if (!validation.valid) {
      return failed(validation.code ?? 'TENANT_CONTEXT_INVALID', validation.message ?? 'Tenant context is invalid.');
    }

    return {
      success: true,
      context,
    };
  }
}

function validateMembershipForActor(
  actor: AuthenticatedActor,
  membershipContext: MembershipContext | undefined,
  companyId: string | undefined,
): TenantResolutionResult {
  if (!membershipContext) {
    return { success: true };
  }

  if (membershipContext.actorId !== actor.id) {
    return failed('TENANT_CONTEXT_INVALID', 'Membership actor does not match authenticated actor.');
  }

  if (membershipContext.tenantId !== actor.tenantId) {
    return failed('TENANT_CROSS_ACCESS_DENIED', 'Membership tenant does not match authenticated actor.');
  }

  const requestedCompanyId = companyId ?? membershipContext.companyId ?? actor.companyId;
  if (requestedCompanyId && !membershipContext.allowedCompanyIds.includes(requestedCompanyId)) {
    return failed('COMPANY_TENANT_MISMATCH', 'Requested company is not allowed by membership.');
  }

  return { success: true };
}

function failed(
  code: NonNullable<TenantResolutionResult['code']>,
  message: string,
): TenantResolutionResult {
  return {
    success: false,
    code,
    message,
  };
}
