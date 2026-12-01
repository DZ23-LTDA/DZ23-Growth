export {
  AuthPluginError,
  optionalAuthentication,
  requireAuthentication,
  requirePermission,
  requireRecentStrongAuthentication,
} from './auth/index.js';
export {
  InMemoryRoutePolicyRegistry,
  applyRoutePolicy,
  createDefaultRoutePolicyRegistry,
  futureProtectedRouteContracts,
  matchRequestRoutePolicy,
  matchedRoutePath,
  systemRoutePolicies,
} from './routes/index.js';
export {
  RequestSecurityContextError,
  buildRequestSecurityContext,
  sanitizeHeaders,
  sanitizeIp,
  sanitizeUserAgent,
  toAuditContext,
} from './request-context/index.js';
export {
  AuthContextValidationError,
  DefaultAuthContextProvider,
  buildAuthenticatedActorFromMembership,
} from './auth-context/index.js';
export type {
  AuthGuardPermissionInput,
  AuthRequestState,
  AuthenticatedRequestState,
  AnonymousRequestState,
} from './auth/index.js';
export { JoseJwtAuthAdapter, JwtAuthValidationError, createJwtAuthConfig } from './jwt/index.js';
export type {
  AuthClaims,
  AuthContext,
  AuthContextProvider,
  AuthContextProviderOptions,
  AuthContextValidationResult,
  CompanyClaim,
  RoleClaim,
  TenantClaim,
} from './claims/index.js';
export type { Permission, PermissionScope } from './permissions/index.js';
export type {
  JwtAuthAdapter,
  JwtAuthConfig,
  JwtAuthErrorCode,
  JwtClaimsPayload,
  JwtValidationResult,
} from './jwt/index.js';
export type {
  ProtectedRoutePolicy,
  RouteAuthMode,
  RoutePermissionRequirement,
  RoutePolicyMatchResult,
  RoutePolicyRegistry,
} from './routes/index.js';
export type {
  AuditRequestContext,
  RequestActorContext,
  RequestClientContext,
  RequestContextValidationResult,
  RequestSecurityContext,
  RequestTenantContext,
} from './request-context/index.js';
export { RbacPolicyEvaluator } from './rbac/index.js';
export { AuthOriginError, assertAllowedAuthOrigin } from './origin/index.js';
export {
  InternalServiceAuthError,
  InternalServiceAuthProvider,
  requireInternalService,
} from './internal-auth/index.js';
export {
  InternalNetworkError,
  InternalNetworkPolicy,
  requireInternalNetwork,
} from './internal-network/index.js';
export type {
  ActorRole,
  AuthenticatedActor,
  AuthorizationDecision,
  RbacPolicyContext,
} from './rbac/index.js';
export type {
  InternalServiceAuthConfig,
  InternalServiceAuthErrorCode,
  InternalServiceClaims,
  InternalServiceIdentity,
  InternalServiceValidationResult,
} from './internal-auth/index.js';
export type {
  InternalNetworkErrorCode,
  InternalNetworkPolicyConfig,
  InternalNetworkSource,
  InternalNetworkValidationResult,
  TrustedProxyConfig,
} from './internal-network/index.js';
