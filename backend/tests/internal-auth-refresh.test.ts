import { describe, expect, it } from 'vitest';

import { hashSessionToken } from '../api/src/auth/index.js';
import { buildTestApp } from './helpers/app.js';

const internalServiceToken = 'dz23-test-internal-token-7fcd6a9e4b218530';
const initialRefreshToken = 'dz23_rt_initial_refresh_token';

async function createRefreshableSession(context: Awaited<ReturnType<typeof buildTestApp>>, overrides: {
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

async function refresh(context: Awaited<ReturnType<typeof buildTestApp>>, payload: Record<string, unknown>) {
  return context.app.inject({
    method: 'POST',
    url: '/api/internal/auth/refresh',
    headers: { 'x-internal-service-token': internalServiceToken },
    payload,
  });
}

describe('Internal auth refresh route', () => {
  it('does not register in production even when flag is true', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'production',
      INTERNAL_ROUTES_ENABLED: 'true',
      INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS: 'production,test,development',
    });
    const response = await refresh(context, {
      sessionId: 'session-1',
      refreshToken: initialRefreshToken,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('does not register in test when flag is false', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'false',
    });
    const response = await refresh(context, {
      sessionId: 'session-1',
      refreshToken: initialRefreshToken,
    });

    expect(response.statusCode).toBe(404);
    await context.close();
  });

  it('registers in test when flag is true and requires service token', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/internal/auth/refresh',
      payload: {
        sessionId: 'session-1',
        refreshToken: initialRefreshToken,
      },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'INTERNAL_SERVICE_AUTH_REQUIRED',
    });
    await context.close();
  });

  it('rejects missing refreshToken and missing sessionId', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const missingRefresh = await refresh(context, { sessionId: 'session-1' });
    const missingSession = await refresh(context, { refreshToken: initialRefreshToken });

    expect(missingRefresh.statusCode).toBe(400);
    expect(missingSession.statusCode).toBe(400);
    await context.close();
  });

  it('returns a new token pair for a valid refresh without exposing hashes', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const session = await createRefreshableSession(context);
    const response = await refresh(context, {
      sessionId: session.id,
      refreshToken: initialRefreshToken,
    });
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        tokenType: 'Bearer',
        issued: true,
        sessionId: session.id,
        refreshTokenVersion: 3,
      },
    });
    expect(body.data.accessToken).toBeTypeOf('string');
    expect(body.data.refreshToken).toMatch(/^dz23_rt_[A-Za-z0-9_-]+$/u);
    expect(body.data.refreshToken).not.toBe(initialRefreshToken);
    expect(serialized).not.toContain(hashSessionToken(initialRefreshToken));
    expect(serialized).not.toContain('refreshTokenHash');

    await context.close();
  });

  it('detects refresh token reuse and revokes the session', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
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

    expect(first.statusCode).toBe(200);
    expect(reused.statusCode).toBe(401);
    expect(reused.json()).toMatchObject({
      code: 'AUTH_REFRESH_REUSED',
    });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({
      status: 'revoked',
    });
    expect(serialized).not.toContain(initialRefreshToken);
    expect(serialized).not.toContain(hashSessionToken(initialRefreshToken));

    await context.close();
  });

  it('fails for revoked and expired sessions', async () => {
    const revokedContext = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const revoked = await createRefreshableSession(revokedContext, { revoked: true });
    const revokedResponse = await refresh(revokedContext, {
      sessionId: revoked.id,
      refreshToken: initialRefreshToken,
    });

    expect(revokedResponse.statusCode).toBe(401);
    expect(revokedResponse.json()).toMatchObject({
      code: 'AUTH_REFRESH_SESSION_REVOKED',
    });
    await revokedContext.close();

    const expiredContext = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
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
    await expiredContext.close();
  });

  it('does not leak token, hash or service secret in errors', async () => {
    const context = await buildTestApp({
      NODE_ENV: 'test',
      INTERNAL_ROUTES_ENABLED: 'true',
    });
    const session = await createRefreshableSession(context);
    const response = await refresh(context, {
      sessionId: session.id,
      refreshToken: 'dz23_rt_wrong_refresh_token',
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      code: 'AUTH_REFRESH_INVALID',
    });
    await expect(context.sessions.getSessionById(session.id)).resolves.toMatchObject({ status: 'active' });
    expect(serialized).not.toContain('dz23_rt_wrong_refresh_token');
    expect(serialized).not.toContain(hashSessionToken('dz23_rt_wrong_refresh_token'));
    expect(serialized).not.toContain(internalServiceToken);
    await context.close();
  });
});
