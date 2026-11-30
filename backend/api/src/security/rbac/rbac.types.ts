import type { Permission, PermissionScope } from '../permissions/index.js';
import type { MembershipContext, MembershipRole } from '../../membership/index.js';

export type ActorRole =
  | 'platform_owner'
  | 'tenant_owner'
  | 'tenant_admin'
  | 'manager'
  | 'operator'
  | 'viewer'
  | 'system';

export type AuthenticatedActor = {
  id: string;
  role: ActorRole;
  tenantId?: string;
  companyId?: string;
  companyIds?: string[];
  businessUnitIds?: string[];
  permissions?: Permission[];
  membershipRole?: MembershipRole;
  membershipContext?: MembershipContext;
};

export type RbacPolicyContext = {
  tenantId: string;
  companyId?: string;
  businessUnitId?: string;
  scope?: PermissionScope;
  systemOperation?: boolean;
  explicitAllowTenantWide?: boolean;
  physicalDeleteRequested?: boolean;
  membershipContext?: MembershipContext;
};

export type AuthorizationDecision = {
  allowed: boolean;
  reasonCode: string;
  requiredPermission: Permission;
  actorRole: ActorRole;
  permissionScope: PermissionScope;
};
