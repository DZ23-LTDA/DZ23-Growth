import { sql } from 'drizzle-orm';
import { z } from 'zod';

import { accountChangesFor, hashSessionToken, JwtTokenIssuer, PasskeyError, PasskeyService, SessionPolicy, sessionMetadataFromRequest, setAuthRefreshCookie } from '../auth/index.js';
import { successResponse } from '../core/responses.js';
import { effectiveMembershipRole } from '../membership/context/effective-role.js';
import { assertEmailProven, auditLoginOrRevoke, enrollCredential, permissionsForRole } from '../routes/auth/public-auth.handlers.js';
import { assertAllowedAuthOrigin, requireAuthentication } from '../security/index.js';
import { createJwtAuthConfig } from '../security/index.js';
import { createTenantContext } from '../tenant/index.js';

import type { ConfigService } from '../config/config.service.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ActorRole } from '../security/index.js';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';

const emailSchema = z.object({ email: z.string().trim().email().transform((value) => value.toLowerCase()) }).strict();
const registrationVerifySchema = z.object({ name: z.string().trim().min(1).max(80), response: z.unknown() }).strict();
const authenticationVerifySchema = emailSchema.extend({ response: z.unknown() });
const idSchema = z.object({ id: z.string().uuid() }).strict();

declare module 'fastify' { interface FastifyInstance { passkeys: PasskeyService } }

export async function registerPublicPasskeyRoutes(app: FastifyInstance, config: ConfigService): Promise<void> {
  app.decorate('passkeys', new PasskeyService(app.database, resolvePasskeyConfig(config)));
  const limited = { config: { rateLimit: { max: Math.min(config.get('RATE_LIMIT_MAX'), 10), timeWindow: config.get('RATE_LIMIT_WINDOW') } } };

  app.post('/api/auth/passkeys/registration/options', { ...limited, schema: securedPasskeySchema('Cria opções para cadastrar uma passkey') }, async (request) => {
    const actor = requireAuthentication(request);
    await assertEmailProven(app, actor.id);
    const user = await app.users.getUserById(actor.id);
    if (!user) throw new PasskeyError('PASSKEY_USER_NOT_FOUND', 'Usuário não encontrado.', 404);
    return successResponse(await app.passkeys.registrationOptions(user), request.id);
  });
  app.post('/api/auth/passkeys/registration/verify', { ...limited, schema: securedPasskeySchema('Valida e cadastra uma passkey', registrationVerifyBody) }, async (request) => {
    const actor = requireAuthentication(request);
    const body = registrationVerifySchema.parse(request.body);
    await assertEmailProven(app, actor.id);
    const user = await app.users.getUserById(actor.id);
    if (!user) throw new PasskeyError('PASSKEY_USER_NOT_FOUND', 'Usuário não encontrado.', 404);
    const passkey = await app.passkeys.verifyRegistration(user, body.response as RegistrationResponseJSON, body.name, (save) => enrollCredential(request, app, (database) => save(database ?? app.database)));
    await app.authSessionAudit.record({
      action: 'passkey_registered',
      status: 'success',
      userId: actor.id,
      ...(actor.tenantId ? { tenantId: actor.tenantId } : {}),
      ...(actor.companyId ? { companyId: actor.companyId } : {}),
      requestId: request.id,
      ...requestAuditMetadata(request),
    });
    return successResponse(passkey, request.id);
  });
  app.post('/api/auth/passkeys/authentication/options', { ...limited, schema: publicPasskeySchema('Cria opções para autenticação por passkey', emailBody) }, async (request) => {
    const { email } = emailSchema.parse(request.body);
    const user = await app.users.getUserByEmail(email);
    return successResponse(await app.passkeys.authenticationOptions(user), request.id);
  });
  app.post('/api/auth/passkeys/authentication/verify', { ...limited, schema: publicPasskeySchema('Valida uma passkey e inicia a sessão', authenticationVerifyBody) }, async (request, reply) => {
    assertAllowedAuthOrigin(request, config);
    const body = authenticationVerifySchema.parse(request.body);
    const user = await app.users.getUserByEmail(body.email);
    if (!user || user.status !== 'active') throw invalidAuthentication();
    const accounts = accountChangesFor(app);
    const credential = await accounts.credentialMark(user.id);
    let passkeyId: string;
    try {
      passkeyId = (await app.passkeys.verifyAuthentication(user, body.response as AuthenticationResponseJSON)).id;
    } catch (error) {
      await app.authSessionAudit.record({
        action: 'passkey_authentication_failed',
        status: 'denied',
        userId: user.id,
        requestId: request.id,
        reasonCode: 'PASSKEY_AUTHENTICATION_INVALID',
        ...requestAuditMetadata(request),
      });
      throw error;
    }
    const issued = await issuePasskeySession(app, request, user.id, user.profile.displayName ?? user.email, {
      ip: request.ip,
      ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
      requestId: request.id,
    }, async (sessionId) => {
      // A senha, a conta ou a própria chave pode ter deixado de valer enquanto a sessão nascia.
      const unchanged = await accounts.keepSessionIfUnchanged({ userId: user.id, sessionId, credential });
      if (unchanged && (await app.passkeys.list(user.id)).some((passkey) => passkey.id === passkeyId)) return;
      if (unchanged) await app.sessions.revokeSession({ sessionId }, { reasonCode: 'CREDENTIAL_CHANGED' });
      throw invalidAuthentication();
    });
    setAuthRefreshCookie(reply, config, issued.refreshToken);
    const { refreshToken: _refreshToken, ...publicSession } = issued;
    void _refreshToken;
    return successResponse(publicSession, request.id);
  });
  app.post('/api/auth/passkeys/step-up/options', { ...limited, schema: securedPasskeySchema('Cria opções para reforçar a sessão atual') }, async (request) => {
    const actor = requireAuthentication(request);
    const user = await app.users.getUserById(actor.id);
    if (!user || user.status !== 'active') throw invalidAuthentication();
    return successResponse(await app.passkeys.authenticationOptions(user), request.id);
  });
  app.post('/api/auth/passkeys/step-up/verify', { ...limited, schema: securedPasskeySchema('Valida uma passkey e reforça a sessão atual', stepUpVerifyBody) }, async (request) => {
    assertAllowedAuthOrigin(request, config);
    const actor = requireAuthentication(request);
    const user = await app.users.getUserById(actor.id);
    if (!user || user.status !== 'active') throw invalidAuthentication();
    const body = z.object({ response: z.unknown() }).strict().parse(request.body);
    try {
      await app.passkeys.verifyAuthentication(user, body.response as AuthenticationResponseJSON);
    } catch (error) {
      await app.authSessionAudit.record({
        action: 'passkey_authentication_failed', status: 'denied', userId: actor.id,
        ...(actor.tenantId ? { tenantId: actor.tenantId } : {}),
        ...(actor.companyId ? { companyId: actor.companyId } : {}),
        ...(request.authContext?.sessionId ? { sessionId: request.authContext.sessionId } : {}),
        requestId: request.id, reasonCode: 'PASSKEY_STEP_UP_INVALID', ...requestAuditMetadata(request),
      });
      throw error;
    }
    return successResponse(await issuePasskeyStepUpAccess(app, request), request.id);
  });
  app.get('/api/auth/passkeys', { schema: securedPasskeySchema('Lista as passkeys do usuário') }, async (request) => { const actor = requireAuthentication(request); return successResponse({ passkeys: await app.passkeys.list(actor.id) }, request.id); });
  app.delete('/api/auth/passkeys/:id', { ...limited, schema: { ...securedPasskeySchema('Remove uma passkey'), params: idParams } }, async (request) => {
    const actor = requireAuthentication(request);
    const { id } = idSchema.parse(request.params);
    const removed = await app.passkeys.remove(actor.id, id);
    await app.authSessionAudit.record({
      action: 'passkey_removed',
      status: removed ? 'success' : 'failed',
      userId: actor.id,
      ...(actor.tenantId ? { tenantId: actor.tenantId } : {}),
      ...(actor.companyId ? { companyId: actor.companyId } : {}),
      requestId: request.id,
      ...(!removed ? { reasonCode: 'PASSKEY_NOT_FOUND' } : {}),
      ...requestAuditMetadata(request),
    });
    if (!removed) throw new PasskeyError('PASSKEY_NOT_FOUND', 'Passkey não encontrada.', 404);
    return successResponse({ removed: true }, request.id);
  });
}

export async function issuePasskeyStepUpAccess(app: FastifyInstance, request: FastifyRequest) {
  const actor = requireAuthentication(request);
  const context = request.authContext;
  if (!context?.sessionId) throw new PasskeyError('PASSKEY_SESSION_REQUIRED', 'A sessão atual não pode ser reforçada.', 409);
  const session = await app.sessions.getSessionById(context.sessionId);
  if (!session || session.status !== 'active' || session.userId !== actor.id || session.tenantId !== context.tenantId) {
    throw new PasskeyError('PASSKEY_SESSION_INVALID', 'A sessão atual não pode ser reforçada.', 409);
  }
  const now = new Date();
  const scopedSession = { ...session, tenantId: context.tenantId, companyIds: [...context.companyIds], role: context.role };
  const accessToken = await new JwtTokenIssuer(createJwtAuthConfig(app.config)).issueAccessToken({
    session: scopedSession,
    allowedRoles: [...context.allowedRoles],
    issuedAt: now,
    authenticationMethods: ['webauthn'],
    authenticatedAt: now,
  });
  await app.authSessionAudit.record({
    action: 'passkey_authenticated', status: 'success', userId: actor.id, tenantId: context.tenantId,
    ...(context.companyIds[0] ? { companyId: context.companyIds[0] } : {}),
    sessionId: session.id, requestId: request.id, ...requestAuditMetadata(request),
  });
  return {
    accessToken,
    sessionId: session.id,
    expiresAt: new SessionPolicy().accessTokenExpiresAt(now).toISOString(),
    authenticationMethods: ['webauthn'],
    authenticatedAt: now.toISOString(),
  };
}

export function resolvePasskeyConfig(config: Pick<ConfigService, 'get'>) {
  const configuredOrigin = config.get('WEBAUTHN_ORIGIN') ?? config.get('APP_PUBLIC_URL');
  const originUrl = new URL(configuredOrigin);
  if (originUrl.origin !== configuredOrigin.replace(/\/$/u, '') || (originUrl.protocol !== 'https:' && originUrl.hostname !== 'localhost')) {
    throw new Error('WEBAUTHN_ORIGIN_INVALID');
  }
  const rpId = (config.get('WEBAUTHN_RP_ID') ?? originUrl.hostname).toLowerCase();
  const hostname = originUrl.hostname.toLowerCase();
  if (hostname !== rpId && !hostname.endsWith(`.${rpId}`)) throw new Error('WEBAUTHN_RP_ID_ORIGIN_MISMATCH');
  return { rpName: 'DZ23', rpId, origin: originUrl.origin };
}

async function issuePasskeySession(app: FastifyInstance, request: FastifyRequest, userId: string, name: string, requestMetadata: { ip?: string; userAgent?: string; requestId?: string }, confirmSession: (sessionId: string) => Promise<void>) {
  const tenantResult = await app.database.getClient().execute(sql`
    SELECT tenant_id, role
    FROM list_login_tenants(${userId})
  `);
  const tenants = tenantResult.rows.flatMap((raw) => {
    const row = raw as Record<string, unknown>;
    return typeof row.tenant_id === 'string' && typeof row.role === 'string'
      ? [{ tenantId: row.tenant_id, role: row.role }]
      : [];
  });
  if (tenants.length !== 1 || !tenants[0]) throw new PasskeyError('PASSKEY_TENANT_SELECTION_REQUIRED', 'Selecione a organização usando o login convencional antes de usar esta passkey.', 409);
  const tenant = tenants[0];
  const companyResult = await app.database.getClient().execute(sql`
    SELECT company_id, role
    FROM list_login_companies(${userId}, ${tenant.tenantId})
  `);
  const companies = companyResult.rows.flatMap((raw) => {
    const row = raw as Record<string, unknown>;
    return typeof row.company_id === 'string' && typeof row.role === 'string'
      ? [{ companyId: row.company_id, role: row.role }]
      : [];
  });
  const companyIds = companies.map((company) => company.companyId);
  const role = actorRole(companies[0]?.role ?? tenant.role);
  const selectedCompanyId = companyIds[0];
  let allowedBusinessUnitIds: string[] = [];
  if (selectedCompanyId) {
    const membership = await app.membership.resolveMembership(createTenantContext({
      identity: { tenantId: tenant.tenantId, companyId: selectedCompanyId, actorId: userId, actorRole: role },
      scope: 'actor',
      source: 'authenticated_actor',
      policy: { allowedCompanyIds: companyIds },
    }), { actorId: userId, tenantId: tenant.tenantId, companyId: selectedCompanyId });
    if (!membership.success) throw new PasskeyError('PASSKEY_MEMBERSHIP_INVALID', 'Não foi possível validar seu acesso à empresa.', 403);
    allowedBusinessUnitIds = membership.context.allowedBusinessUnitIds ?? [];
  }
  const now = new Date();
  const session = await app.sessions.createSession({ userId, tenantId: tenant.tenantId, companyIds, allowedBusinessUnitIds, role, metadata: sessionMetadataFromRequest(requestMetadata), expiresAt: new SessionPolicy().refreshTokenExpiresAt(now).toISOString() });
  const issued = await new JwtTokenIssuer(createJwtAuthConfig(app.config)).issueTokenPair({
    session,
    allowedRoles: [role],
    issuedAt: now,
    authenticationMethods: ['webauthn'],
    authenticatedAt: now,
  });
  if (!issued.success) throw new PasskeyError('PASSKEY_SESSION_FAILED', 'Não foi possível iniciar a sessão.', 503);
  await app.sessions.markRefreshRotated({ sessionId: session.id, refreshTokenHash: hashSessionToken(issued.tokens.refreshToken), refreshTokenVersion: session.refreshTokenVersion + 1, rotatedAt: now.toISOString() });
  await confirmSession(session.id);
  await app.authSessionAudit.record({
    action: 'passkey_authenticated',
    status: 'success',
    userId,
    tenantId: tenant.tenantId,
    ...(companyIds[0] ? { companyId: companyIds[0] } : {}),
    sessionId: session.id,
    ...(requestMetadata.requestId ? { requestId: requestMetadata.requestId } : {}),
    ...(session.metadata.ipHash ? { ipHash: session.metadata.ipHash } : {}),
    ...(session.metadata.userAgentHash ? { userAgentHash: session.metadata.userAgentHash } : {}),
  });
  // F1-FIX5 item 2.8: o login por passkey também entra na trilha da empresa (auth.login), pelo
  // mesmo caminho do login com senha e Google; se a trilha falhar, a sessão nova é revogada.
  await auditLoginOrRevoke(request, app, {
    sessionId: session.id,
    userId,
    tenantId: tenant.tenantId,
    companyIds,
    effectiveRole: effectiveMembershipRole(tenant.role, companies[0]?.role ?? tenant.role),
    method: 'passkey',
  });
  return { ...issued.tokens, expiresAt: new Date(now.getTime() + issued.tokens.expiresIn * 1000).toISOString(), user: { userId, name, status: 'active' }, tenant: { tenantId: tenant.tenantId }, companies: companyIds.map((companyId) => ({ companyId })), permissions: permissionsForRole(role), effectiveRole: role, onboardingRequired: false, nextRoute: null };
}

function requestAuditMetadata(request: FastifyRequest) {
  const metadata = sessionMetadataFromRequest({
    ip: request.ip,
    ...(typeof request.headers['user-agent'] === 'string' ? { userAgent: request.headers['user-agent'] } : {}),
  });
  return {
    ...(metadata.ipHash ? { ipHash: metadata.ipHash } : {}),
    ...(metadata.userAgentHash ? { userAgentHash: metadata.userAgentHash } : {}),
  };
}

function actorRole(role: string): ActorRole {
  if (role === 'company_owner' || role === 'company_admin') return 'manager';
  if (role === 'lawyer' || role === 'accountant') return 'operator';
  if (role === 'platform_owner' || role === 'tenant_owner' || role === 'tenant_admin' || role === 'manager' || role === 'operator' || role === 'viewer' || role === 'system') return role;
  return 'viewer';
}
function invalidAuthentication() { return new PasskeyError('PASSKEY_AUTHENTICATION_INVALID', 'Não foi possível autenticar com esta passkey.', 401); }

const emailBody = { type: 'object', additionalProperties: false, required: ['email'], properties: { email: { type: 'string', format: 'email', maxLength: 254 } } } as const;
const registrationVerifyBody = { type: 'object', additionalProperties: false, required: ['name', 'response'], properties: { name: { type: 'string', minLength: 1, maxLength: 80 }, response: { type: 'object', additionalProperties: true } } } as const;
const authenticationVerifyBody = { type: 'object', additionalProperties: false, required: ['email', 'response'], properties: { email: { type: 'string', format: 'email', maxLength: 254 }, response: { type: 'object', additionalProperties: true } } } as const;
const stepUpVerifyBody = { type: 'object', additionalProperties: false, required: ['response'], properties: { response: { type: 'object', additionalProperties: true } } } as const;
const idParams = { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } as const;
const envelope = { type: 'object', required: ['success', 'data', 'error', 'meta', 'requestId', 'timestamp'], additionalProperties: false, properties: { success: { type: 'boolean', const: true }, data: { type: 'object', additionalProperties: true }, error: { type: 'null' }, meta: { type: 'object', additionalProperties: true }, requestId: { type: 'string' }, timestamp: { type: 'string', format: 'date-time' } } } as const;
const errorEnvelope = { type: 'object', additionalProperties: true } as const;

function publicPasskeySchema(summary: string, body?: object) {
  return { tags: ['authentication'], summary, ...(body ? { body } : {}), response: { 200: envelope, 400: errorEnvelope, 401: errorEnvelope, 409: errorEnvelope, 422: errorEnvelope, 429: errorEnvelope } };
}

function securedPasskeySchema(summary: string, body?: object) {
  return { ...publicPasskeySchema(summary, body), security: [{ bearerAuth: [] }] };
}
