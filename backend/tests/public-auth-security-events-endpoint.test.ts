import { describe, expect, it } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  JwtTokenIssuer,
} from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

describe('Public auth security events endpoint', () => {
  it('returns only meaningful events for the authenticated user and tenant', async () => {
    const audit = new InMemoryAuthSessionAuditRepository();
    const context = await buildTestApp({}, { authSessionAuditRepository: audit });
    const session = await context.sessions.createSession({
      userId: 'user-1',
      tenantId: 'tenant_1',
      companyIds: ['company-1'],
      role: 'manager',
      expiresAt: '2099-08-01T00:00:00.000Z',
    });
    const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
      session,
      allowedRoles: ['manager'],
    });
    await audit.record({
      userId: 'user-1',
      tenantId: 'tenant_1',
      action: 'passkey_registered',
      status: 'success',
      userAgentHash: 'a'.repeat(64),
      createdAt: '2026-07-28T10:00:00.000Z',
    });
    await audit.record({
      userId: 'user-1',
      tenantId: 'tenant_1',
      action: 'session_validated',
      status: 'success',
      createdAt: '2026-07-28T10:01:00.000Z',
    });
    await audit.record({
      userId: 'user-1',
      tenantId: 'tenant_other',
      action: 'passkey_removed',
      status: 'success',
      createdAt: '2026-07-28T10:02:00.000Z',
    });
    await audit.record({
      userId: 'other-user',
      tenantId: 'tenant_1',
      action: 'passkey_removed',
      status: 'success',
      createdAt: '2026-07-28T10:03:00.000Z',
    });

    const response = await context.app.inject({
      method: 'GET',
      url: '/api/auth/security-events',
      headers: { authorization: `Bearer ${token}` },
    });
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        events: expect.arrayContaining([
          expect.objectContaining({ action: 'session_created', status: 'success' }),
          expect.objectContaining({
            action: 'passkey_registered',
            status: 'success',
            deviceHint: 'aaaaaaaa...',
          }),
        ]),
      },
    });
    expect(response.json().data.events).toHaveLength(2);
    expect(serialized).not.toContain('session_validated');
    expect(serialized).not.toContain('tenant_other');
    expect(serialized).not.toContain('other-user');
    expect(serialized).not.toContain('a'.repeat(64));

    await context.close();
  });

  it('requires an authenticated session', async () => {
    const context = await buildTestApp();
    const response = await context.app.inject({ method: 'GET', url: '/api/auth/security-events' });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    await context.close();
  });
});
