import { describe, expect, it } from 'vitest';

import {
  JwtTokenIssuer,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

const rawIp = '203.0.113.10';
const rawUserAgent = 'Mozilla/5.0 DZ23 Test Agent';

async function createContext() {
  return buildTestApp();
}

async function createSession(context: Awaited<ReturnType<typeof createContext>>, input: {
  userId?: string;
  deviceName?: string;
  tenantId?: string;
} = {}) {
  return context.sessions.createSession({
    userId: input.userId ?? 'user-1',
    tenantId: input.tenantId ?? 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    metadata: {
      deviceName: input.deviceName ?? 'Desk <script> 1',
      ipHash: hashSessionToken(rawIp),
      userAgentHash: hashSessionToken(rawUserAgent),
    },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
}

async function accessToken(context: Awaited<ReturnType<typeof createContext>>, session: Awaited<ReturnType<typeof createSession>>) {
  return new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
    session,
    allowedRoles: ['manager'],
  });
}

async function get(context: Awaited<ReturnType<typeof createContext>>, url: string, token?: string) {
  return context.app.inject({
    method: 'GET',
    url,
    headers: token ? {
      authorization: `Bearer ${token}`,
      cookie: 'session=test-cookie-secret',
    } : {},
  });
}

describe('Public auth me and sessions endpoints', () => {
  it('returns safe authenticated user context from /api/auth/me', async () => {
    const context = await createContext();
    const session = await createSession(context);
    const token = await accessToken(context, session);
    const response = await get(context, '/api/auth/me', token);
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        user: {
          userId: 'user-1',
          name: 'user-1',
          status: 'active',
        },
        tenant: {
          tenantId: 'tenant_1',
        },
        companies: [{
          companyId: 'company-1',
          name: 'Company One',
          slug: 'company-one',
          createdAt: '2026-07-02T00:00:00.000Z',
        }],
        memberships: {
          tenantRole: 'manager',
          status: 'active',
          roles: expect.arrayContaining(['manager']),
        },
        permissions: expect.arrayContaining(['user:read:self', 'company:read', 'ai:memory:read']),
        effectiveRole: 'manager',
        onboardingRequired: false,
        nextRoute: null,
        currentSession: {
          sessionId: session.id,
          current: true,
          status: 'active',
          createdAt: session.createdAt,
          expiresAt: session.expiresAt,
          deviceLabel: 'Desk script 1',
          ipHint: expect.stringMatching(/^[a-f0-9]{8}\.\.\.$/u),
          userAgentHint: expect.stringMatching(/^[a-f0-9]{8}\.\.\.$/u),
        },
      },
    });
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(rawIp);
    expect(serialized).not.toContain(rawUserAgent);
    expect(serialized).not.toContain(hashSessionToken(rawIp));
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('test-cookie-secret');

    await context.close();
  });

  it('rejects /api/auth/me without token', async () => {
    const context = await createContext();
    const response = await get(context, '/api/auth/me');

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    await context.close();
  });

  it('rejects /api/auth/me with a revoked session', async () => {
    const context = await createContext();
    const session = await createSession(context);
    const token = await accessToken(context, session);
    await context.sessions.revokeSession({ sessionId: session.id });
    const response = await get(context, '/api/auth/me', token);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'SESSION_REVOKED' });

    await context.close();
  });

  it('lists only authenticated user active sessions and marks current session', async () => {
    const context = await createContext();
    const current = await createSession(context, { deviceName: 'Current Device' });
    const secondary = await createSession(context, { deviceName: 'Second Device' });
    const revoked = await createSession(context, { deviceName: 'Revoked Device' });
    await createSession(context, { userId: 'other-user', deviceName: 'Other User Device' });
    const otherTenant = await createSession(context, {
      tenantId: 'tenant_2',
      deviceName: 'Other Tenant Device',
    });
    await context.sessions.revokeSession({ sessionId: revoked.id });
    const token = await accessToken(context, current);
    const response = await get(context, '/api/auth/sessions', token);
    const body = response.json();
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body.data.sessions).toHaveLength(2);
    expect(body.data.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: current.id,
        current: true,
        status: 'active',
        deviceLabel: 'Current Device',
      }),
      expect.objectContaining({
        sessionId: secondary.id,
        current: false,
        status: 'active',
        deviceLabel: 'Second Device',
      }),
    ]));
    expect(serialized).not.toContain(revoked.id);
    expect(serialized).not.toContain('Other User Device');
    expect(serialized).not.toContain(otherTenant.id);
    expect(serialized).not.toContain('Other Tenant Device');
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(hashSessionToken(rawUserAgent));
    expect(serialized).not.toContain('authorization');

    await context.close();
  });

  it('keeps health and version endpoints public', async () => {
    const context = await createContext();

    for (const url of ['/api/health', '/api/live', '/api/ready', '/api/version']) {
      const response = await context.app.inject(url);
      expect(response.statusCode).toBe(200);
      expect(response.json().success).toBe(true);
    }

    await context.close();
  });
});
