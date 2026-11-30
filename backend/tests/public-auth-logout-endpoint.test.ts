import { describe, expect, it } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  JwtTokenIssuer,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

const endpoint = '/api/auth/logout';

async function createContext() {
  const audit = new InMemoryAuthSessionAuditRepository();
  const context = await buildTestApp({}, {
    authSessionAuditRepository: audit,
  });

  return { ...context, audit };
}

async function createSession(context: Awaited<ReturnType<typeof createContext>>, userId = 'user-1') {
  const session = await context.sessions.createSession({
    userId,
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
  await context.sessions.markRefreshRotated({
    sessionId: session.id,
    refreshTokenHash: hashSessionToken(`refresh-${session.id}`),
  });
  return session;
}

async function accessToken(context: Awaited<ReturnType<typeof createContext>>, session: Awaited<ReturnType<typeof createSession>>) {
  return new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
    session,
    allowedRoles: ['manager'],
  });
}

async function logout(
  context: Awaited<ReturnType<typeof createContext>>,
  token: string | undefined,
  payload: Record<string, unknown>,
  cookieSessionId: string | null = String(payload.sessionId ?? ''),
) {
  return context.app.inject({
    method: 'POST',
    url: endpoint,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(cookieSessionId ? { cookie: `dz23_rt=refresh-${cookieSessionId}` } : {}),
    },
    payload,
  });
}

describe('Public auth logout endpoint', () => {
  it('revokes the current session for a valid authenticated logout', async () => {
    const context = await createContext();
    const session = await createSession(context);
    const token = await accessToken(context, session);
    const response = await logout(context, token, { sessionId: session.id });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        loggedOut: true,
        revokedAllDevices: false,
      },
    });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({
      status: 'revoked',
    });
    await expect(context.audit.listBySession(session.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoked', status: 'success' }),
    ]));

    await context.close();
  });

  it('requires the HttpOnly refresh credential rather than an access token', async () => {
    const context = await createContext();
    const session = await createSession(context);
    const response = await logout(context, undefined, { sessionId: session.id }, null);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_LOGOUT_SESSION_MISMATCH' });

    await context.close();
  });

  it('rejects divergent sessionId from the authenticated token', async () => {
    const context = await createContext();
    const currentSession = await createSession(context);
    const otherSession = await createSession(context);
    const token = await accessToken(context, currentSession);
    const response = await logout(context, token, { sessionId: otherSession.id }, currentSession.id);
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_LOGOUT_SESSION_MISMATCH' });
    await expect(context.sessions.getSessionById(currentSession.id)).resolves.toMatchObject({ status: 'active' });
    await expect(context.sessions.getSessionById(otherSession.id)).resolves.toMatchObject({ status: 'active' });
    expect(serialized).not.toContain(token);

    await context.close();
  });

  it('does not let a user revoke another user session', async () => {
    const context = await createContext();
    const currentSession = await createSession(context, 'user-1');
    const otherUserSession = await createSession(context, 'other-user');
    const token = await accessToken(context, currentSession);
    const response = await logout(context, token, { sessionId: otherUserSession.id }, currentSession.id);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_LOGOUT_SESSION_MISMATCH' });
    await expect(context.sessions.getSessionById(otherUserSession.id)).resolves.toMatchObject({ status: 'active' });

    await context.close();
  });

  it('is idempotent for an already revoked current session', async () => {
    const context = await createContext();
    const session = await createSession(context);
    const token = await accessToken(context, session);
    await context.sessions.revokeSession({ sessionId: session.id });
    const response = await logout(context, token, { sessionId: session.id });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        loggedOut: true,
        revokedAllDevices: false,
      },
    });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({ status: 'revoked' });

    await context.close();
  });

  it('revokes all user sessions when requested', async () => {
    const context = await createContext();
    const first = await createSession(context);
    const second = await createSession(context);
    const token = await accessToken(context, first);
    const response = await logout(context, token, {
      sessionId: first.id,
      revokeAllDevices: true,
    });
    const events = await context.audit.listByUser('user-1');

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        loggedOut: true,
        revokedAllDevices: true,
      },
    });
    await expect(context.sessions.listActiveSessionsByUser('user-1')).resolves.toEqual([]);
    await expect(context.sessions.getSessionById(first.id)).resolves.toMatchObject({ status: 'revoked' });
    await expect(context.sessions.getSessionById(second.id)).resolves.toMatchObject({ status: 'revoked' });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoke_all_requested', status: 'success' }),
      expect.objectContaining({ action: 'session_revoked', status: 'success', sessionId: first.id }),
      expect.objectContaining({ action: 'session_revoked', status: 'success', sessionId: second.id }),
    ]));

    await context.close();
  });

  it('does not leak token, hash or headers in logout errors', async () => {
    const context = await createContext();
    const currentSession = await createSession(context);
    const otherSession = await createSession(context);
    const token = await accessToken(context, currentSession);
    const response = await context.app.inject({
      method: 'POST',
      url: endpoint,
      headers: {
        authorization: `Bearer ${token}`,
        cookie: 'session=test-cookie-secret',
      },
      payload: {
        sessionId: otherSession.id,
      },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(hashSessionToken(token));
    expect(serialized).not.toContain('test-cookie-secret');
    expect(serialized).not.toContain('authorization');

    await context.close();
  });
});
