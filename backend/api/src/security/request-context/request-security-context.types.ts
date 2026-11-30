import type { ActorRole } from '../rbac/index.js';
import type { TenantContextSource, TenantScope } from '../../tenant/index.js';
import type { UserStatus } from '../../users/index.js';

export type RequestActorContext = {
  authenticated: boolean;
  actorId?: string;
  actorRole?: ActorRole;
  user?: {
    userId: string;
    email: string;
    status: UserStatus;
  };
};

export type RequestTenantContext = {
  tenantId?: string;
  companyId?: string;
  allowedCompanyIds: string[];
};

export type RequestClientContext = {
  ip?: string;
  userAgent?: string;
  headers: Record<string, string>;
};

export type RequestSecurityContext = {
  requestId: string;
  actor: RequestActorContext;
  tenant: RequestTenantContext;
  client: RequestClientContext;
  routeMethod: string;
  routePath: string;
};

export type RequestContextValidationResult = {
  valid: boolean;
  code?: string;
  message?: string;
};

export type AuditRequestContext = {
  requestId: string;
  authenticated: boolean;
  actorId?: string;
  actorRole?: ActorRole;
  tenantId?: string;
  companyId?: string;
  ip?: string;
  userAgent?: string;
  routeMethod: string;
  routePath: string;
  tenantContext?: {
    tenantId: string;
    companyId?: string;
    scope: TenantScope;
    source: TenantContextSource;
  };
};
