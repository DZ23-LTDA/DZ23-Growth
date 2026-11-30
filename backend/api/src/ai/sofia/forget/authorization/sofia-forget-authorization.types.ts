import type { SofiaForgetScope } from '../sofia-forget.types.js';
import type { ActorRole, AuthenticatedActor, Permission } from '../../../../security/index.js';

export type SofiaForgetPermission = Extract<Permission,
  | 'sofia:forget:memory_document'
  | 'sofia:forget:customer'
  | 'sofia:forget:conversation'
  | 'sofia:forget:company'
  | 'sofia:forget:tenant'
  | 'sofia:forget:module'
  | 'sofia:forget:physical_delete'
>;

export type LegacySofiaForgetPermission =
  | 'sofia:forget:memory_document'
  | 'sofia:forget:customer'
  | 'sofia:forget:conversation'
  | 'sofia:forget:company'
  | 'sofia:forget:tenant'
  | 'sofia:forget:module'
  | 'sofia:forget:physical_delete';

export type SofiaForgetAuthorizationContext = {
  userId: string;
  tenantId: string;
  companyId?: string;
  role?: ActorRole;
  actor?: AuthenticatedActor;
  permissions: SofiaForgetPermission[];
  systemOperation?: boolean;
};

export type SofiaForgetAuthorizationResult = {
  allowed: boolean;
  requiredPermission: SofiaForgetPermission;
  actorRole?: ActorRole;
  code?: string;
  reason?: string;
};

export function permissionForForgetScope(scope: SofiaForgetScope): SofiaForgetPermission {
  return `sofia:forget:${scope}`;
}
