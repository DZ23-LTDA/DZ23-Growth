import type { AuthClaims } from '../claims/index.js';

export type JwtAuthErrorCode =
  | 'JWT_TOKEN_REQUIRED'
  | 'JWT_SIGNATURE_INVALID'
  | 'JWT_ISSUER_INVALID'
  | 'JWT_AUDIENCE_INVALID'
  | 'JWT_ALGORITHM_INVALID'
  | 'JWT_EXPIRED'
  | 'JWT_NOT_BEFORE'
  | 'JWT_IAT_INVALID'
  | 'JWT_SUBJECT_REQUIRED'
  | 'JWT_TENANT_REQUIRED'
  | 'JWT_ROLE_INVALID'
  | 'JWT_ALLOWED_ROLES_REQUIRED'
  | 'JWT_ALLOWED_COMPANIES_INVALID'
  | 'JWT_CLAIMS_INVALID';

export type JwtAuthConfig = {
  issuer: string;
  audience: string;
  allowedAlgorithms: string[];
  clockToleranceSeconds: number;
  secret: string | Uint8Array;
};

export type JwtClaimsPayload = {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  tenantId?: string;
  role?: string;
  allowedRoles?: string[];
  allowedCompanyIds?: Array<{ companyId: string; tenantId: string }>;
  allowedBusinessUnitIds?: string[];
  sessionId?: string;
  isPlatformActor?: boolean;
  isSystemActor?: boolean;
  amr?: string[];
  auth_time?: number;
};

export type JwtValidationResult = {
  valid: boolean;
  payload?: JwtClaimsPayload;
  authClaims?: AuthClaims;
  errorCode?: JwtAuthErrorCode;
  message?: string;
};

export interface JwtAuthAdapter {
  validateToken(token: string): Promise<JwtValidationResult>;
  decodeUnsafe(token: string): JwtClaimsPayload | undefined;
  toAuthClaims(payload: JwtClaimsPayload): AuthClaims;
}
