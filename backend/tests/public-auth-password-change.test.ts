import { describe, expect, it } from 'vitest';

import {
  Argon2PasswordVerifier,
  InMemoryAuthSessionAuditRepository,
  InMemoryCredentialRepository,
  JwtTokenIssuer,
} from '../api/src/auth/index.js';
import { createJwtAuthConfig } from '../api/src/security/index.js';
import { buildTestApp } from './helpers/app.js';

const currentPassword = 'SenhaAtual!Segura2026';
const newPassword = 'NovaSenha!Segura2026';

async function setup() {
  const verifier = new Argon2PasswordVerifier();
  const credentialRepository = new InMemoryCredentialRepository({
    credentials: [{
      id: 'credential-user-1',
      userId: 'user-1',
      passwordHash: await verifier.hashPassword(currentPassword),
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
      createdAt: '2026-07-01T00:00:00.000Z',
      updatedAt: '2026-07-01T00:00:00.000Z',
    }],
  });
  const audit = new InMemoryAuthSessionAuditRepository();
  const context = await buildTestApp({}, { credentialRepository, authSessionAuditRepository: audit });
  const current = await context.sessions.createSession({
    userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager',
    metadata: { deviceName: 'Notebook atual' }, expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const other = await context.sessions.createSession({
    userId: 'user-1', tenantId: 'tenant_1', companyIds: ['company-1'], role: 'manager',
    metadata: { deviceName: 'Celular antigo' }, expiresAt: '2099-08-01T00:00:00.000Z',
  });
  const token = await new JwtTokenIssuer(createJwtAuthConfig(context.config)).issueAccessToken({
    session: current,
    allowedRoles: ['manager'],
  });
  return { ...context, verifier, current, other, token };
}

describe('Authenticated password change', () => {
  it('verifies the current password, rotates the hash and revokes only other sessions', async () => {
    const context = await setup();
    const response = await context.app.inject({
      method: 'POST',
      url: '/api/auth/password/change',
      headers: { authorization: `Bearer ${context.token}` },
      payload: { currentPassword, newPassword },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ success: true, data: {
      passwordChanged: true,
      revokedOtherSessions: 1,
      preservedSessionId: context.current.id,
    } });
    expect((await context.sessions.getSessionById(context.current.id))?.status).toBe('active');
    expect((await context.sessions.getSessionById(context.other.id))?.status).toBe('revoked');
    const credential = await context.credentials.getByUserId('user-1');
    expect(credential?.passwordVersion).toBe(2);
    expect(await context.verifier.verifyPassword({ password: newPassword, passwordHash: credential!.passwordHash })).toMatchObject({ valid: true });
    expect(await context.verifier.verifyPassword({ password: currentPassword, passwordHash: credential!.passwordHash })).toMatchObject({ valid: false });
    expect(await context.authSessionAudit.listByUser('user-1')).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoke_all_requested', reasonCode: 'PASSWORD_CHANGED', sessionId: context.current.id }),
    ]));
    await context.close();
  });

  it('rejects an incorrect current password without rotating or revoking sessions', async () => {
    const context = await setup();
    const response = await context.app.inject({
      method: 'POST', url: '/api/auth/password/change',
      headers: { authorization: `Bearer ${context.token}` },
      payload: { currentPassword: 'SenhaIncorreta!2026', newPassword },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ code: 'AUTH_PASSWORD_CURRENT_INVALID' });
    expect((await context.credentials.getByUserId('user-1'))?.passwordVersion).toBe(1);
    expect((await context.sessions.getSessionById(context.other.id))?.status).toBe('active');
    await context.close();
  });

  it('enforces the production password policy and authentication', async () => {
    const context = await setup();
    const weak = await context.app.inject({
      method: 'POST', url: '/api/auth/password/change',
      headers: { authorization: `Bearer ${context.token}` },
      payload: { currentPassword, newPassword: 'curta' },
    });
    const anonymous = await context.app.inject({
      method: 'POST', url: '/api/auth/password/change',
      payload: { currentPassword, newPassword },
    });
    expect(weak.statusCode).toBe(400);
    expect(anonymous.statusCode).toBe(401);
    expect((await context.credentials.getByUserId('user-1'))?.passwordVersion).toBe(1);
    await context.close();
  });
});
