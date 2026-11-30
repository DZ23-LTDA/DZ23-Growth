export { AuthPluginError } from './auth-errors.js';
export {
  optionalAuthentication,
  requireAuthentication,
  requirePermission,
  requireRecentStrongAuthentication,
} from './auth-guards.js';
export { DefaultAuthContextProvider } from '../auth-context/index.js';
export { JoseJwtAuthAdapter, createJwtAuthConfig } from '../jwt/index.js';
export type {
  AuthGuardPermissionInput,
  AuthRequestState,
  AuthenticatedRequestState,
  AnonymousRequestState,
} from './auth-plugin.types.js';
export type {
  AuthClaims,
  AuthContext,
  AuthContextProvider,
  AuthContextValidationResult,
} from '../claims/index.js';
export type {
  JwtAuthAdapter,
  JwtAuthConfig,
  JwtAuthErrorCode,
  JwtClaimsPayload,
  JwtValidationResult,
} from '../jwt/index.js';
