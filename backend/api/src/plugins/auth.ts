import { TenantRepositoryGuardError } from '../database/index.js';
import { ACCESS_CHECK_UNAVAILABLE_MESSAGE, authTemporarilyUnavailableError } from '../routes/auth/public-auth.errors.js';
import {
  AuthContextValidationError,
  DefaultAuthContextProvider,
  JoseJwtAuthAdapter,
  createJwtAuthConfig,
} from '../security/index.js';
import { AuthPluginError } from '../security/auth/auth-errors.js';
import { matchedRoutePath } from '../security/routes/matched-route.js';
import { createTenantContext } from '../tenant/index.js';

import type { FastifyInstance } from 'fastify';
import type { ConfigService } from '../config/config.service.js';
import type { MembershipContext } from '../membership/index.js';
import type { AuthClaims } from '../security/index.js';
import type { AuthContext, AuthenticatedActor } from '../security/index.js';
import type { UserContext, UserValidationResult } from '../users/index.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    authentication?: 'jwt' | 'custom';
  }

  interface FastifyRequest {
    authenticated: boolean;
    actor: AuthenticatedActor | undefined;
    authContext: AuthContext | undefined;
    membershipContext: MembershipContext | undefined;
    userContext: UserContext | undefined;
  }
}

export async function registerAuthPlugin(
  app: FastifyInstance,
  config: ConfigService,
): Promise<void> {
  const jwt = new JoseJwtAuthAdapter(createJwtAuthConfig(config));
  const authContextProvider = new DefaultAuthContextProvider();

  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('userContext', undefined);

  app.addHook('onRequest', async (request) => {
    // F1-FIX8 item 1: decisões por caminho usam a rota que casou; `request.url` é cru e uma grafia
    // codificada (`/api/%63laims/...`) casa a mesma rota com outro texto. Sem rota (404) não há molde
    // e nada é público.
    const routePath = matchedRoutePath(request) ?? '';
    const traceIntegrationMutation =
      request.method === 'PUT' && routePath.startsWith('/api/integration-connections/');
    const traceAuthPhase = (phase: string): void => {
      if (!traceIntegrationMutation) return;
      request.log.info({
        event: 'integration_connection_auth_phase',
        phase,
        requestId: request.id,
      });
    };

    request.authenticated = false;
    request.actor = undefined;
    request.authContext = undefined;
    request.membershipContext = undefined;
    request.userContext = undefined;

    if (request.routeOptions.config.authentication === 'custom') {
      return;
    }

    if (isPublicAuthRequest(request.method, routePath)) {
      return;
    }

    const authorization = request.headers.authorization;
    // Authentication is intentionally optional at this enrichment hook; every
    // protected handler still calls requireAuthentication/requirePermission.
    // Absence of this header therefore cannot bypass a protected operation.
    if (!authorization) {
      traceAuthPhase('authorization_missing');
      return;
    }

    traceAuthPhase('token_validation_started');
    const token = extractBearerToken(authorization);
    const validation = await jwt.validateToken(token);
    traceAuthPhase('token_validation_completed');

    if (!validation.valid || !validation.authClaims) {
      throw authErrorFromValidation(validation.errorCode);
    }
    const claims = validation.authClaims;

    try {
      traceAuthPhase('user_context_started');
      const userContext = await resolveUserContext(app, claims);
      traceAuthPhase('user_context_completed');
      const [, membershipContext] = await Promise.all([
        (async () => {
          traceAuthPhase('session_validation_started');
          await validateSessionClaim(app, config, claims, request.method, routePath);
          traceAuthPhase('session_validation_completed');
        })(),
        (async () => {
          traceAuthPhase('membership_context_started');
          const context = await resolveMembershipContext(app, claims);
          traceAuthPhase('membership_context_completed');
          return context;
        })(),
      ]);

      if (!membershipContext) {
        return;
      }

      const authContext = authContextProvider.fromClaims(claims, new Date(), {
        membershipContext,
        requireMembership: true,
      });
      request.authContext = authContext;
      request.actor = authContextProvider.toAuthenticatedActor(authContext);
      request.userContext = userContext;
      request.membershipContext = membershipContext;
      request.authenticated = true;
      traceAuthPhase('authentication_completed');
    } catch (error) {
      if (error instanceof AuthPluginError) {
        throw error;
      }

      // The try block above covers three database reads. Anything they throw
      // used to be flattened into "invalid token" and the original discarded:
      // a database outage surfaced as a wave of 401s logging nothing but
      // AUTH_INVALID_TOKEN, so the one incident where minutes matter was also
      // the one with no trace of the actual cause. 4xx are logged without the
      // error object, so this has to record it here.
      request.log.error({ event: 'authentication_failed_unexpectedly', err: error }, 'authentication failed for a reason other than the token');

      // Dados que não combinam com o token são recusa. O resto é leitura que não terminou: não libera nem diz que a sessão acabou.
      if (error instanceof AuthContextValidationError || error instanceof TenantRepositoryGuardError) {
        throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
      }
      throw authTemporarilyUnavailableError(ACCESS_CHECK_UNAVAILABLE_MESSAGE);
    }
  });
}

function isPublicAuthRequest(method: string, path: string): boolean {

  if (
    method === 'POST' &&
    (path === '/api/auth/login' ||
      path === '/api/auth/google' ||
      path === '/api/auth/refresh' ||
      path === '/api/auth/register' ||
      path === '/api/auth/password/reset/request' ||
      path === '/api/auth/password/reset/confirm' ||
      path === '/api/auth/otp/request' ||
      path === '/api/auth/otp/verify' ||
      path === '/api/auth/passkeys/authentication/options' ||
      path === '/api/auth/passkeys/authentication/verify' ||
      path === '/api/auth/passkeys/authentication/tenant' ||
      path === '/api/auth/passkeys/authentication/password' ||
      path === '/api/auth/passkeys/authentication/password-first/options' ||
      path === '/api/auth/passkeys/authentication/password-first/verify' ||
      path === '/api/auth/passkeys/review/options' ||
      path === '/api/auth/passkeys/review/verify' ||
      path === '/api/auth/passkeys/review/finish' ||
      path.startsWith('/api/claims/'))
  ) {
    return true;
  }

  if (method === 'GET' && path === '/api/auth/google/config') return true;

  return method === 'GET' && path.startsWith('/api/claims/');
}

function isPublicLogoutRequest(method: string, path: string): boolean {
  return method === 'POST' && path === '/api/auth/logout';
}

async function validateSessionClaim(
  app: FastifyInstance,
  config: ConfigService,
  claims: AuthClaims,
  method: string,
  routePath: string,
): Promise<void> {
  if (!claims.sessionId) {
    if (config.get('NODE_ENV') === 'production') {
      throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
    }

    return;
  }

  if (isPublicLogoutRequest(method, routePath)) {
    return;
  }

  const result = await app.sessions.validateSession(claims.sessionId);
  if (!result.valid) {
    if (result.code === 'SESSION_EXPIRED') {
      throw new AuthPluginError('SESSION_EXPIRED', 'Session expired.');
    }

    if (result.code === 'SESSION_REVOKED') {
      throw new AuthPluginError('SESSION_REVOKED', 'Session revoked.');
    }

    throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
  }

  if (result.session.userId !== claims.userId || result.session.tenantId !== claims.tenantId) {
    throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
  }

  const claimedBusinessUnits = [...new Set(claims.allowedBusinessUnitIds ?? [])].sort();
  const sessionBusinessUnits = [...new Set(result.session.allowedBusinessUnitIds ?? [])].sort();
  if (claimedBusinessUnits.length !== sessionBusinessUnits.length
    || claimedBusinessUnits.some((id, index) => id !== sessionBusinessUnits[index])) {
    throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
  }
}

async function resolveUserContext(app: FastifyInstance, claims: AuthClaims): Promise<UserContext> {
  const result = await app.users.validateUserActive({
    userId: claims.userId,
    tokenUserId: claims.userId,
  });

  if (!result.valid) {
    throw authErrorFromUserValidation(result);
  }

  return result.context;
}

async function resolveMembershipContext(
  app: FastifyInstance,
  claims: AuthClaims,
): Promise<MembershipContext | undefined> {
  const companyIds = claims.allowedCompanyIds.map((company) => company.companyId);
  const tenantContext = createTenantContext({
    identity: {
      tenantId: claims.tenantId,
      actorId: claims.userId,
      actorRole: claims.role,
      ...(companyIds[0] ? { companyId: companyIds[0] } : {}),
    },
    scope: 'actor',
    source: 'authenticated_actor',
    policy: { allowedCompanyIds: companyIds },
  });
  const selectedCompanyId = companyIds[0];
  const resolution = await app.membership.resolveMembership(tenantContext, {
    actorId: claims.userId,
    tenantId: claims.tenantId,
    ...(selectedCompanyId ? { companyId: selectedCompanyId } : {}),
  });
  if (!resolution.success) {
    if (selectedCompanyId && resolution.code.startsWith('MEMBERSHIP_COMPANY_')) {
      throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
    }
    return undefined;
  }
  if (companyIds.some((companyId) => !resolution.context.allowedCompanyIds.includes(companyId))) {
    throw new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
  }
  return resolution.context;
}

function extractBearerToken(authorization: string): string {
  const [scheme, token, ...extra] = authorization.trim().split(/\s+/u);

  if (scheme !== 'Bearer' || !token || extra.length > 0) {
    throw new AuthPluginError('AUTH_MALFORMED_HEADER', 'Malformed Authorization header.');
  }

  return token;
}

function authErrorFromValidation(errorCode?: string): AuthPluginError {
  if (errorCode === 'JWT_EXPIRED') {
    return new AuthPluginError('AUTH_TOKEN_EXPIRED', 'Authentication token expired.');
  }

  return new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
}

function authErrorFromUserValidation(
  result: Exclude<UserValidationResult, { valid: true }>,
): AuthPluginError {
  if (result.code === 'USER_NOT_FOUND') {
    return new AuthPluginError('AUTH_USER_NOT_FOUND', 'Authenticated user was not found.');
  }

  if (result.code === 'USER_BLOCKED') {
    return new AuthPluginError('AUTH_USER_BLOCKED', 'Authenticated user is blocked.');
  }

  if (
    result.code === 'USER_INACTIVE' ||
    result.code === 'USER_SUSPENDED' ||
    result.code === 'USER_PENDING'
  ) {
    return new AuthPluginError('AUTH_USER_INACTIVE', 'Authenticated user is inactive.');
  }

  return new AuthPluginError('AUTH_INVALID_TOKEN', 'Invalid authentication token.');
}
