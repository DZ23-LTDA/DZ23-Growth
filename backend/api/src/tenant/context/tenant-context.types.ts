import type { ActorRole, AuthenticatedActor, InternalServiceIdentity, RequestSecurityContext } from '../../security/index.js';

export type TenantScope = 'tenant' | 'company' | 'actor' | 'internal_service' | 'system';

export type TenantContextSource =
  | 'authenticated_actor'
  | 'internal_service'
  | 'request_context'
  | 'system_operation';

export type TenantIdentity = {
  tenantId: string;
  companyId?: string;
  actorId?: string;
  actorRole?: ActorRole;
  serviceName?: string;
  requestId?: string;
};

export type TenantIsolationPolicy = {
  requireTenant: boolean;
  requireCompany: boolean;
  allowSystemOperation: boolean;
  allowInternalService: boolean;
  allowedCompanyIds: string[];
};

export type TenantContext = {
  identity: TenantIdentity;
  scope: TenantScope;
  source: TenantContextSource;
  policy: TenantIsolationPolicy;
  actor?: AuthenticatedActor;
  internalService?: InternalServiceIdentity;
  request?: Pick<RequestSecurityContext, 'requestId' | 'routeMethod' | 'routePath'>;
  systemOperation: boolean;
  createdAt: string;
};

export type TenantValidationCode =
  | 'TENANT_REQUIRED'
  | 'COMPANY_REQUIRED'
  | 'ACTOR_TENANT_REQUIRED'
  | 'TENANT_CROSS_ACCESS_DENIED'
  | 'COMPANY_TENANT_MISMATCH'
  | 'INTERNAL_SERVICE_TENANT_MISMATCH'
  | 'SYSTEM_OPERATION_EXPLICIT_FLAG_REQUIRED'
  | 'TENANT_CONTEXT_INVALID'
  | 'TENANT_WIDE_READ_ROLE_REQUIRED';

export type TenantValidationResult = {
  valid: boolean;
  code?: TenantValidationCode;
  message?: string;
};

export type TenantResolutionResult = {
  success: boolean;
  context?: TenantContext;
  code?: TenantValidationCode;
  message?: string;
};
