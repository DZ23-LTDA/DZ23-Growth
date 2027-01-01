import { decodeJwt } from 'jose';
import { describe, expect, it } from 'vitest';

import { JwtTokenIssuer } from '../api/src/auth/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { requireRecentStrongAuthentication } from '../api/src/security/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { issueStepUpAccess } from '../api/src/routes/auth/index.js';
import { validEnv } from './helpers/env.js';

import type { AuthSession } from '../api/src/auth/index.js';
import type { AuthContext } from '../api/src/security/index.js';
import type { FastifyRequest } from 'fastify';
import type { FastifyInstance } from 'fastify';

const now = new Date('2026-08-09T20:00:00.000Z');

describe('strong authentication step-up', () => {
  it('issues standard amr and auth_time claims only for an explicitly strong authentication', async () => {
    const issuer = new JwtTokenIssuer(createJwtAuthConfig(ConfigService.fromEnv(validEnv())));
    const token = await issuer.issueAccessToken({
      session: session(),
      allowedRoles: ['platform_owner'],
      issuedAt: now,
      authenticationMethods: ['webauthn'],
      authenticatedAt: now,
    });
    expect(decodeJwt(token)).toMatchObject({
      amr: ['webauthn'],
      auth_time: Math.floor(now.getTime() / 1000),
    });

    const ordinary = await issuer.issueAccessToken({ session: session(), allowedRoles: ['platform_owner'], issuedAt: now });
    expect(decodeJwt(ordinary)).not.toHaveProperty('amr');
    expect(decodeJwt(ordinary)).not.toHaveProperty('auth_time');
  });

  it('accepts only a recent WebAuthn context and rejects ordinary, stale or future claims', () => {
    expect(() => requireRecentStrongAuthentication(request(context({
      authenticationMethods: ['webauthn'], authenticatedAt: Math.floor(now.getTime() / 1000) - 60,
    })), { now })).not.toThrow();
    expect(() => requireRecentStrongAuthentication(request(context({ authenticationMethods: [] })), { now })).toThrow('Recent strong authentication is required.');
    expect(() => requireRecentStrongAuthentication(request(context({
      authenticationMethods: ['webauthn'], authenticatedAt: Math.floor(now.getTime() / 1000) - 301,
    })), { now })).toThrow('Recent strong authentication is required.');
    expect(() => requireRecentStrongAuthentication(request(context({
      authenticationMethods: ['webauthn'], authenticatedAt: Math.floor(now.getTime() / 1000) + 1,
    })), { now })).toThrow('Recent strong authentication is required.');
  });

  it('reinforces the same validated session without changing tenant, companies or role', async () => {
    const activeSession = session();
    const audit: unknown[] = [];
    const app = {
      config: ConfigService.fromEnv(validEnv()),
      sessions: { getSessionById: async (id: string) => id === activeSession.id ? activeSession : undefined },
      authSessionAudit: { record: async (event: unknown) => { audit.push(event); } },
    } as unknown as FastifyInstance;
    const authContext = context({ sessionId: activeSession.id, authenticationMethods: [] });
    const result = await issueStepUpAccess(app, request(authContext), ['webauthn']);
    expect(decodeJwt(result.accessToken)).toMatchObject({
      sub: activeSession.userId,
      tenantId: activeSession.tenantId,
      role: 'platform_owner',
      allowedCompanyIds: [{ companyId: activeSession.companyIds[0], tenantId: activeSession.tenantId }],
      sessionId: activeSession.id,
      amr: ['webauthn'],
    });
    expect(audit).toHaveLength(1);
  });

  it('rejects a step-up when the persisted session does not belong to the authenticated actor', async () => {
    const activeSession = { ...session(), userId: 'another-user' };
    const app = {
      config: ConfigService.fromEnv(validEnv()),
      sessions: { getSessionById: async () => activeSession },
      authSessionAudit: { record: async () => undefined },
    } as unknown as FastifyInstance;
    await expect(issueStepUpAccess(app, request(context({ sessionId: activeSession.id })), ['webauthn'])).rejects.toMatchObject({
      code: 'PASSKEY_SESSION_INVALID', statusCode: 409,
    });
  });
});

function session(): AuthSession {
  return {
    id: '33333333-3333-4333-8333-333333333333', userId: 'platform-owner',
    tenantId: '11111111-1111-4111-8111-111111111111', companyIds: ['22222222-2222-4222-8222-222222222222'],
    role: 'platform_owner', status: 'active', refreshTokenVersion: 0,
    metadata: {}, createdAt: now.toISOString(), lastSeenAt: now.toISOString(), expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
  };
}

function context(overrides: Partial<AuthContext>): AuthContext {
  return {
    actorId: 'platform-owner', tenantId: '11111111-1111-4111-8111-111111111111', role: 'platform_owner',
    allowedRoles: ['platform_owner'], companyIds: ['22222222-2222-4222-8222-222222222222'],
    issuedAt: Math.floor(now.getTime() / 1000), expiresAt: Math.floor(now.getTime() / 1000) + 600,
    isPlatformActor: true, isSystemActor: false, authenticationMethods: [],
    ...overrides,
  };
}

function request(authContext: AuthContext): FastifyRequest {
  return { id: 'request-step-up', ip: '127.0.0.1', headers: {}, authenticated: true, actor: { id: 'platform-owner', role: 'platform_owner', tenantId: authContext.tenantId, companyIds: authContext.companyIds }, authContext } as unknown as FastifyRequest;
}
