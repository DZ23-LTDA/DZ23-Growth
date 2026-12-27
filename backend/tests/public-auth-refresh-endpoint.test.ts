import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

const endpoint = '/api/auth/refresh';
const initialRefreshToken = 'dz23_rt_public_initial_refresh_token';

async function createContext() {
  const audit = new InMemoryAuthSessionAuditRepository();
  const context = await buildTestApp({}, {
    authSessionAuditRepository: audit,
  });

  return { ...context, audit };
}

async function createRefreshableSession(context: Awaited<ReturnType<typeof createContext>>, overrides: {
  expiresAt?: string;
  revoked?: boolean;
} = {}) {
  const session = await context.sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    expiresAt: overrides.expiresAt ?? '2099-08-01T00:00:00.000Z',
  });
  await context.sessions.markRefreshRotated({
    sessionId: session.id,
    refreshTokenHash: hashSessionToken(initialRefreshToken),
    refreshTokenVersion: 2,
  });

  if (overrides.revoked) {
    await context.sessions.revokeSession({ sessionId: session.id });
  }

  return session;
}

async function refresh(context: Awaited<ReturnType<typeof createContext>>, payload: Record<string, unknown>) {
  const { refreshToken, ...body } = payload;
  return context.app.inject({
    method: 'POST',
    url: endpoint,
    headers: typeof refreshToken === 'string'
      ? { cookie: `dz23_rt=${encodeURIComponent(refreshToken)}` }
      : {},
    payload: body,
  });
}

describe('Public auth refresh endpoint', () => {
  it.each(['validateSession', 'rotateRefreshToken'] as const)('SEG-13: sem conseguir ler a sessão (%s), 503 com "tente de novo", o cookie fica e a próxima renovação funciona', async (step) => {
    const context = await createContext();
    const session = await createRefreshableSession(context);
    vi.spyOn(context.app.sessions, step).mockRejectedValueOnce(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
    const failed = await refresh(context, { sessionId: session.id, refreshToken: initialRefreshToken });
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toMatchObject({ error: { code: 'AUTH_TEMPORARILY_UNAVAILABLE', message: 'Não foi possível conferir o seu acesso agora. Tente de novo em instantes.' } });
    expect(failed.headers['retry-after']).toBe('30');
    expect(failed.headers['set-cookie']).toBeUndefined();
    expect(failed.body).not.toMatch(/57014|accessToken/u);
    expect((await refresh(context, { sessionId: session.id, refreshToken: initialRefreshToken })).statusCode).toBe(200);
    await context.close();
  });

  it('rotates a valid refresh token and returns a safe token pair', async () => {
    const context = await createContext();
    const session = await createRefreshableSession(context);
    const response = await refresh(context, {
      sessionId: session.id,
      refreshToken: initialRefreshToken,
    });
    const body = response.json();
    const serialized = JSON.stringify(body);
    const events = await context.audit.listBySession(session.id);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        accessToken: expect.any(String),
        expiresAt: expect.any(String),
        sessionId: session.id,
        onboardingRequired: false,
        nextRoute: null,
      },
    });
    expect(body.data).not.toHaveProperty('refreshToken');
    expect(response.headers['set-cookie']).toContain('dz23_rt=');
    expect(response.headers['set-cookie']).toContain('HttpOnly');
    expect(response.headers['set-cookie']).toContain('SameSite=Strict');
    expect(serialized).not.toContain(hashSessionToken(initialRefreshToken));
    expect(serialized).not.toContain('refreshTokenHash');
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'refresh_requested', status: 'success' }),
      expect.objectContaining({ action: 'refresh_rotated', status: 'success' }),
    ]));

    await context.close();
  });

  it('detects refresh reuse and revokes the session', async () => {
    const context = await createContext();
    const session = await createRefreshableSession(context);
    const first = await refresh(context, {
      sessionId: session.id,
      refreshToken: initialRefreshToken,
    });
    const reused = await refresh(context, {
      sessionId: session.id,
      refreshToken: initialRefreshToken,
    });
    const serialized = JSON.stringify(reused.json());
    const events = await context.audit.listBySession(session.id);

    expect(first.statusCode).toBe(200);
    expect(reused.statusCode).toBe(401);
    expect(reused.json()).toMatchObject({
      code: 'AUTH_REFRESH_REUSED',
    });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({
      status: 'revoked',
    });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'refresh_reused', status: 'denied' }),
      expect.objectContaining({ action: 'session_revoked', status: 'success' }),
    ]));
    expect(serialized).not.toContain(initialRefreshToken);
    expect(serialized).not.toContain(hashSessionToken(initialRefreshToken));

    await context.close();
  });

  it('does not revoke a session for an arbitrary mismatched refresh token', async () => {
    const context = await createContext();
    const session = await createRefreshableSession(context);
    const response = await refresh(context, {
      sessionId: session.id,
      refreshToken: 'dz23_rt_random_unissued_value',
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REFRESH_INVALID' });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({
      status: 'active',
    });
    await expect(context.audit.listBySession(session.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'refresh_failed', reasonCode: 'REFRESH_TOKEN_INVALID' }),
    ]));

    await context.close();
  });

  it('fails for expired and revoked sessions with audit failure events', async () => {
    const expiredContext = await createContext();
    const expired = await createRefreshableSession(expiredContext, {
      expiresAt: '2026-07-01T00:00:00.000Z',
    });
    const expiredResponse = await refresh(expiredContext, {
      sessionId: expired.id,
      refreshToken: initialRefreshToken,
    });

    expect(expiredResponse.statusCode).toBe(401);
    expect(expiredResponse.json()).toMatchObject({
      code: 'AUTH_REFRESH_SESSION_EXPIRED',
    });
    await expect(expiredContext.audit.listBySession(expired.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_expired', status: 'denied' }),
    ]));
    await expiredContext.close();

    const revokedContext = await createContext();
    const revoked = await createRefreshableSession(revokedContext, { revoked: true });
    const revokedResponse = await refresh(revokedContext, {
      sessionId: revoked.id,
      refreshToken: initialRefreshToken,
    });

    expect(revokedResponse.statusCode).toBe(401);
    expect(revokedResponse.json()).toMatchObject({
      code: 'AUTH_REFRESH_SESSION_REVOKED',
    });
    await expect(revokedContext.audit.listBySession(revoked.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoked', status: 'denied' }),
    ]));
    await revokedContext.close();
  });

  it('rejects invalid bodies', async () => {
    const context = await createContext();
    const missingRefresh = await refresh(context, { sessionId: 'session-1' });
    const missingSession = await refresh(context, { refreshToken: initialRefreshToken });

    expect(missingRefresh.statusCode).toBe(401);
    expect(missingSession.statusCode).toBe(400);

    await context.close();
  });

  it('fails safely when the session is missing without leaking token or hash', async () => {
    const context = await createContext();
    const response = await refresh(context, {
      sessionId: 'missing-session',
      refreshToken: 'dz23_rt_public_wrong_refresh_token',
    });
    const serialized = JSON.stringify(response.json());
    const events = await context.audit.listBySession('missing-session');

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'AUTH_REFRESH_INVALID',
    });
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_expired', status: 'failed', reasonCode: 'SESSION_NOT_FOUND' }),
    ]));
    expect(serialized).not.toContain('dz23_rt_public_wrong_refresh_token');
    expect(serialized).not.toContain(hashSessionToken('dz23_rt_public_wrong_refresh_token'));
    expect(serialized).not.toContain('refreshTokenHash');
    expect(serialized).not.toContain('placeholder-jwt-secret');

    await context.close();
  });

  it('records refresh_failed when the session has no stored refresh hash', async () => {
    const context = await createContext();
    const session = await context.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    const response = await refresh(context, {
      sessionId: session.id,
      refreshToken: initialRefreshToken,
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'AUTH_REFRESH_INVALID',
    });
    await expect(context.audit.listBySession(session.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'refresh_requested', status: 'success' }),
      expect.objectContaining({ action: 'refresh_failed', status: 'failed', reasonCode: 'REFRESH_TOKEN_INVALID' }),
    ]));
    expect(serialized).not.toContain(initialRefreshToken);
    expect(serialized).not.toContain(hashSessionToken(initialRefreshToken));

    await context.close();
  });
});
