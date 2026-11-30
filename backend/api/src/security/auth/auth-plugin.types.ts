import type { AuthContext } from '../claims/index.js';
import type { Permission } from '../permissions/index.js';
import type { AuthenticatedActor, RbacPolicyContext } from '../rbac/index.js';
import type { MembershipContext } from '../../membership/index.js';
import type { UserContext } from '../../users/index.js';

export type AuthenticatedRequestState = {
  authenticated: true;
  actor: AuthenticatedActor;
  authContext: AuthContext;
  membershipContext: MembershipContext;
  userContext: UserContext;
};

export type AnonymousRequestState = {
  authenticated: false;
  actor?: undefined;
  authContext?: undefined;
  membershipContext?: undefined;
  userContext?: undefined;
};

export type AuthRequestState = AuthenticatedRequestState | AnonymousRequestState;

export type AuthGuardPermissionInput = {
  permission: Permission;
  context: RbacPolicyContext;
};
