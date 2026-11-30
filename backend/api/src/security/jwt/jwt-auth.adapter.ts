import { decodeJwt, errors, jwtVerify } from 'jose';

import type { AuthClaims, RoleClaim } from '../claims/index.js';
import type {
  JwtAuthAdapter as JwtAuthAdapterContract,
  JwtAuthConfig,
  JwtAuthErrorCode,
  JwtClaimsPayload,
  JwtValidationResult,
} from './jwt-auth.types.js';

const roles: readonly RoleClaim[] = [
  'platform_owner',
  'tenant_owner',
  'tenant_admin',
  'manager',
  'operator',
  'viewer',
  'system',
];

export class JoseJwtAuthAdapter implements JwtAuthAdapterContract {
  constructor(private readonly config: JwtAuthConfig) {}

  async validateToken(token: string): Promise<JwtValidationResult> {
    if (!token.trim()) {
      return invalid('JWT_TOKEN_REQUIRED', 'JWT token is required.');
    }

    try {
      const result = await jwtVerify(token, this.secret(), {
        issuer: this.config.issuer,
        audience: this.config.audience,
        algorithms: this.config.allowedAlgorithms,
        clockTolerance: this.config.clockToleranceSeconds,
      });
      const payload = result.payload as JwtClaimsPayload;
      const authClaims = this.toAuthClaims(payload);

      return {
        valid: true,
        payload,
        authClaims,
      };
    } catch (error) {
      return invalid(errorCodeFromJoseError(error), 'JWT validation failed.');
    }
  }

  decodeUnsafe(token: string): JwtClaimsPayload | undefined {
    try {
      return decodeJwt(token) as JwtClaimsPayload;
    } catch {
      return undefined;
    }
  }

  toAuthClaims(payload: JwtClaimsPayload): AuthClaims {
    if (!payload.sub?.trim()) {
      throw new JwtAuthValidationError('JWT_SUBJECT_REQUIRED');
    }

    if (!payload.tenantId?.trim()) {
      throw new JwtAuthValidationError('JWT_TENANT_REQUIRED');
    }

    if (!isRole(payload.role)) {
      throw new JwtAuthValidationError('JWT_ROLE_INVALID');
    }

    if (!payload.allowedRoles?.length || !payload.allowedRoles.every(isRole)) {
      throw new JwtAuthValidationError('JWT_ALLOWED_ROLES_REQUIRED');
    }

    if (!Array.isArray(payload.allowedCompanyIds) || payload.allowedCompanyIds.some((company) => (
      !company.companyId?.trim() || company.tenantId !== payload.tenantId
    ))) {
      throw new JwtAuthValidationError('JWT_ALLOWED_COMPANIES_INVALID');
    }

    if (payload.allowedBusinessUnitIds !== undefined && (!Array.isArray(payload.allowedBusinessUnitIds)
      || payload.allowedBusinessUnitIds.some((id) => typeof id !== 'string' || !isUuid(id)))) {
      throw new JwtAuthValidationError('JWT_CLAIMS_INVALID');
    }

    if (typeof payload.iat !== 'number') {
      throw new JwtAuthValidationError('JWT_IAT_INVALID');
    }

    if (typeof payload.exp !== 'number') {
      throw new JwtAuthValidationError('JWT_EXPIRED');
    }

    if (payload.amr !== undefined && (!Array.isArray(payload.amr)
      || payload.amr.length === 0 || payload.amr.some((method) => typeof method !== 'string' || !/^[a-z0-9_-]{2,32}$/u.test(method)))) {
      throw new JwtAuthValidationError('JWT_CLAIMS_INVALID');
    }
    if (payload.auth_time !== undefined && (!Number.isInteger(payload.auth_time) || payload.auth_time > payload.iat)) {
      throw new JwtAuthValidationError('JWT_CLAIMS_INVALID');
    }

    return {
      userId: payload.sub,
      tenantId: payload.tenantId,
      role: payload.role,
      allowedRoles: payload.allowedRoles,
      allowedCompanyIds: payload.allowedCompanyIds,
      ...(payload.allowedBusinessUnitIds ? { allowedBusinessUnitIds: [...new Set(payload.allowedBusinessUnitIds)].sort() } : {}),
      ...(typeof payload.sessionId === 'string' && payload.sessionId.trim() ? { sessionId: payload.sessionId } : {}),
      issuedAt: payload.iat,
      expiresAt: payload.exp,
      ...(typeof payload.isPlatformActor === 'boolean' ? { isPlatformActor: payload.isPlatformActor } : {}),
      ...(typeof payload.isSystemActor === 'boolean' ? { isSystemActor: payload.isSystemActor } : {}),
      ...(payload.amr ? { authenticationMethods: [...new Set(payload.amr)] } : {}),
      ...(payload.auth_time !== undefined ? { authenticatedAt: payload.auth_time } : {}),
    };
  }

  private secret(): Uint8Array {
    return typeof this.config.secret === 'string'
      ? new TextEncoder().encode(this.config.secret)
      : this.config.secret;
  }
}

function isUuid(value: string): boolean { return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value); }

export class JwtAuthValidationError extends Error {
  constructor(readonly code: JwtAuthErrorCode) {
    super('JWT validation failed.');
    this.name = 'JwtAuthValidationError';
  }

  toJSON(): { name: string; code: JwtAuthErrorCode; message: string } {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
    };
  }
}

function invalid(errorCode: JwtAuthErrorCode, message: string): JwtValidationResult {
  return {
    valid: false,
    errorCode,
    message,
  };
}

function isRole(value: unknown): value is RoleClaim {
  return typeof value === 'string' && roles.includes(value as RoleClaim);
}

function errorCodeFromJoseError(error: unknown): JwtAuthErrorCode {
  if (error instanceof JwtAuthValidationError) {
    return error.code;
  }

  if (error instanceof errors.JWTExpired) {
    return 'JWT_EXPIRED';
  }

  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === 'iss') {
      return 'JWT_ISSUER_INVALID';
    }

    if (error.claim === 'aud') {
      return 'JWT_AUDIENCE_INVALID';
    }

    if (error.claim === 'nbf') {
      return 'JWT_NOT_BEFORE';
    }

    if (error.claim === 'iat') {
      return 'JWT_IAT_INVALID';
    }
  }

  if (error instanceof errors.JOSEAlgNotAllowed) {
    return 'JWT_ALGORITHM_INVALID';
  }

  if (error instanceof errors.JWSSignatureVerificationFailed) {
    return 'JWT_SIGNATURE_INVALID';
  }

  return 'JWT_CLAIMS_INVALID';
}
