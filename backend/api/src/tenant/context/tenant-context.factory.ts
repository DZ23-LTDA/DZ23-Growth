import type {
  TenantContext,
  TenantContextSource,
  TenantIdentity,
  TenantIsolationPolicy,
  TenantScope,
} from './tenant-context.types.js';
import type { AuthenticatedActor, InternalServiceIdentity, RequestSecurityContext } from '../../security/index.js';

export type CreateTenantContextInput = {
  identity: TenantIdentity;
  scope: TenantScope;
  source: TenantContextSource;
  policy?: Partial<TenantIsolationPolicy>;
  actor?: AuthenticatedActor;
  internalService?: InternalServiceIdentity;
  request?: Pick<RequestSecurityContext, 'requestId' | 'routeMethod' | 'routePath'>;
  systemOperation?: boolean;
};

export function createTenantContext(input: CreateTenantContextInput): TenantContext {
  const policy = {
    requireTenant: true,
    requireCompany: false,
    allowSystemOperation: false,
    allowInternalService: false,
    allowedCompanyIds: [],
    ...input.policy,
  };

  return {
    identity: input.identity,
    scope: input.scope,
    source: input.source,
    policy,
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.internalService ? { internalService: input.internalService } : {}),
    ...(input.request ? { request: input.request } : {}),
    systemOperation: input.systemOperation ?? false,
    createdAt: new Date().toISOString(),
  };
}
