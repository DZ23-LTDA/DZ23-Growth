import { describe, expect, it } from 'vitest';

import {
  InMemoryAuthSessionAuditRepository,
  JwtTokenIssuer,
  hashSessionToken,
} from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

const sensitiveToken = 'secret-device-session-token';

async function createContext() {
  const audit = new InMemoryAuthSessionAuditRepository();
  const context = await buildTestApp({}, { authSessionAuditRepository: audit });

  return { ...context, audit };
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
      deviceName: input.deviceName ?? 'Current Device',
      ipHash: hashSessionToken('203.0.113.10'),
      userAgentHash: hashSessionToken('DZ23 Test Agent'),
    },
    expiresAt: '2099-08-01T00:00:00.000Z',
  });
}

async function accessToken(
  context: Awaited<ReturnType<typeof createContext>>,
  session: Awaited<ReturnType<typeof createSession>>,
) {
  return new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
    session,
    allowedRoles: ['manager'],
  });
}

async function patchSession(
  context: Awaited<ReturnType<typeof createContext>>,
  sessionId: string,
  body: unknown,
  token?: string,
) {
  return context.app.inject({
    method: 'PATCH',
    url: `/api/auth/sessions/${sessionId}`,
    headers: token ? {
      authorization: `Bearer ${token}`,
      cookie: `session=${sensitiveToken}`,
    } : {},
    payload: body,
  });
}

async function deleteSession(
  context: Awaited<ReturnType<typeof createContext>>,
  sessionId: string,
  token?: string,
) {
  return context.app.inject({
    method: 'DELETE',
    url: `/api/auth/sessions/${sessionId}`,
    headers: token ? {
      authorization: `Bearer ${token}`,
      cookie: `session=${sensitiveToken}`,
    } : {},
  });
}

async function revokeOtherSessions(
  context: Awaited<ReturnType<typeof createContext>>,
  token?: string,
) {
  return context.app.inject({
    method: 'POST',
    url: '/api/auth/sessions/revoke-others',
    headers: token ? { authorization: `Bearer ${token}` } : {},
    payload: {},
  });
}

describe('Public device session management endpoints', () => {
  it('renames an owned session with a sanitized device label and audit event', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { deviceName: 'Old Device' });
    const token = await accessToken(context, current);
    const response = await patchSession(context, target.id, { deviceLabel: '  Front <Desk> #1!  ' }, token);
    const body = response.json();
    const updated = await context.sessions.getSessionById(target.id);
    const audit = await context.authSessionAudit.listBySession(target.id);
    const serialized = JSON.stringify(body);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        session: {
          sessionId: target.id,
          current: false,
          status: 'active',
          deviceLabel: 'Front Desk 1',
        },
      },
    });
    expect(updated?.metadata.deviceName).toBe('Front Desk 1');
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_device_renamed', status: 'success', sessionId: target.id }),
    ]));
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(sensitiveToken);
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('refreshTokenHash');

    await context.close();
  });

  it('rejects renaming another user session', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { userId: 'other-user', deviceName: 'Other Device' });
    const token = await accessToken(context, current);
    const response = await patchSession(context, target.id, { deviceLabel: 'New Label' }, token);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_SESSION_FORBIDDEN' });
    expect((await context.sessions.getSessionById(target.id))?.metadata.deviceName).toBe('Other Device');

    await context.close();
  });

  it('rejects renaming or revoking the same user session from another tenant', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, {
      tenantId: 'tenant_2',
      deviceName: 'Other Tenant Device',
    });
    const token = await accessToken(context, current);

    const rename = await patchSession(context, target.id, { deviceLabel: 'Cross Tenant' }, token);
    const revoke = await deleteSession(context, target.id, token);

    expect(rename.statusCode).toBe(403);
    expect(revoke.statusCode).toBe(403);
    expect(await context.sessions.getSessionById(target.id)).toMatchObject({
      status: 'active',
      metadata: { deviceName: 'Other Tenant Device' },
    });

    await context.close();
  });

  it('rejects invalid device labels', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const token = await accessToken(context, current);
    const response = await patchSession(context, current.id, { deviceLabel: '<>!!!' }, token);

    expect(response.statusCode).toBe(400);

    await context.close();
  });

  it('revokes an owned session and records audit', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { deviceName: 'Tablet' });
    const token = await accessToken(context, current);
    const response = await deleteSession(context, target.id, token);
    const body = response.json();
    const updated = await context.sessions.getSessionById(target.id);
    const audit = await context.authSessionAudit.listBySession(target.id);

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        revoked: true,
        sessionId: target.id,
        current: false,
      },
    });
    expect(updated?.status).toBe('revoked');
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoked', status: 'success', sessionId: target.id }),
    ]));

    await context.close();
  });

  it('rejects revoking another user session', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { userId: 'other-user' });
    const token = await accessToken(context, current);
    const response = await deleteSession(context, target.id, token);

    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ code: 'AUTH_SESSION_FORBIDDEN' });
    expect((await context.sessions.getSessionById(target.id))?.status).toBe('active');

    await context.close();
  });

  it('revokes the current session as logout for that device', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const token = await accessToken(context, current);
    const response = await deleteSession(context, current.id, token);
    const body = response.json();

    expect(response.statusCode).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: {
        revoked: true,
        sessionId: current.id,
        current: true,
      },
    });
    expect((await context.sessions.getSessionById(current.id))?.status).toBe('revoked');

    await context.close();
  });

  it('revokes every other owned session while preserving the authenticated session', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const tablet = await createSession(context, { deviceName: 'Tablet' });
    const phone = await createSession(context, { deviceName: 'Phone' });
    const otherUser = await createSession(context, { userId: 'other-user' });
    const token = await accessToken(context, current);
    const response = await revokeOtherSessions(context, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, data: {
      revoked: true,
      revokedCount: 2,
      preservedSessionId: current.id,
    } });
    expect((await context.sessions.getSessionById(current.id))?.status).toBe('active');
    expect((await context.sessions.getSessionById(tablet.id))?.status).toBe('revoked');
    expect((await context.sessions.getSessionById(phone.id))?.status).toBe('revoked');
    expect((await context.sessions.getSessionById(otherUser.id))?.status).toBe('active');
    const audit = await context.authSessionAudit.listByUser('user-1');
    expect(audit).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoke_all_requested', sessionId: current.id, reasonCode: 'USER_REVOKED_OTHER_SESSIONS' }),
    ]));

    await context.close();
  });

  it('revokes other sessions only inside the authenticated tenant', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const sameTenant = await createSession(context, { deviceName: 'Same Tenant' });
    const otherTenant = await createSession(context, {
      tenantId: 'tenant_2',
      deviceName: 'Other Tenant',
    });
    const token = await accessToken(context, current);
    const response = await revokeOtherSessions(context, token);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ data: { revokedCount: 1 } });
    expect((await context.sessions.getSessionById(sameTenant.id))?.status).toBe('revoked');
    expect((await context.sessions.getSessionById(otherTenant.id))?.status).toBe('active');

    await context.close();
  });

  it('rejects device session management without token', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const response = await deleteSession(context, current.id);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'AUTH_REQUIRED' });

    await context.close();
  });

  it('rejects requests when the current authenticated session is revoked', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { deviceName: 'Secondary Device' });
    const token = await accessToken(context, current);
    await context.sessions.revokeSession({ sessionId: current.id });
    const response = await patchSession(context, target.id, { deviceLabel: 'Should Fail' }, token);

    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ code: 'SESSION_REVOKED' });

    await context.close();
  });

  it('does not leak token, hashes, headers or secrets on errors', async () => {
    const context = await createContext();
    const current = await createSession(context);
    const target = await createSession(context, { userId: 'other-user' });
    const token = await accessToken(context, current);
    const response = await deleteSession(context, target.id, token);
    const serialized = JSON.stringify(response.json());

    expect(response.statusCode).toBe(403);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(sensitiveToken);
    expect(serialized).not.toContain('authorization');
    expect(serialized).not.toContain('cookie');
    expect(serialized).not.toContain('refreshTokenHash');
    expect(serialized).not.toContain(hashSessionToken('DZ23 Test Agent'));

    await context.close();
  });
});
