import { describe, expect, it } from 'vitest';

import {
  AuthSessionAuditService,
  InMemoryAuthSessionAuditRepository,
  InMemorySessionRepository,
  SessionsService,
  hashSessionToken,
  validateSessionAuditRetentionPolicy,
} from '../api/src/auth/index.js';

const now = new Date('2026-07-02T00:00:00.000Z');
const token = 'dz23_rt_cleanup_secret_token';

async function createSession(
  sessions: SessionsService,
  expiresAt = '2099-08-01T00:00:00.000Z',
) {
  return sessions.createSession({
    userId: 'user-1',
    tenantId: 'tenant_1',
    companyIds: ['company-1'],
    role: 'manager',
    expiresAt,
  });
}

describe('Auth session retention and cleanup', () => {
  it('expires old active sessions and records audit', async () => {
    const auditRepository = new InMemoryAuthSessionAuditRepository();
    const audit = new AuthSessionAuditService(auditRepository);
    const sessions = new SessionsService(new InMemorySessionRepository(), audit);
    const session = await createSession(sessions, '2026-07-01T00:00:00.000Z');

    const result = await sessions.expireOldSessions(now);

    expect(result).toEqual({
      expiredCount: 1,
      cleanedCount: 0,
      cleanedSessionIds: [],
    });
    await expect(sessions.getSessionById(session.id)).resolves.toMatchObject({
      status: 'expired',
    });
    await expect(audit.listBySession(session.id)).resolves.toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: 'session_expired',
        status: 'success',
      }),
    ]));
  });

  it('cleanup removes expired sessions only after retention', async () => {
    const repository = new InMemorySessionRepository();
    const sessions = new SessionsService(repository);
    const oldExpired = await createSession(sessions, '2025-01-01T00:00:00.000Z');
    const recentExpired = await createSession(sessions, '2026-06-20T00:00:00.000Z');

    await repository.markSessionExpired(oldExpired.id, '2025-01-02T00:00:00.000Z');
    await repository.markSessionExpired(recentExpired.id, '2026-06-21T00:00:00.000Z');

    const result = await sessions.cleanupExpiredSessions(now);

    expect(result.cleanedSessionIds).toEqual([oldExpired.id]);
    await expect(sessions.getSessionById(oldExpired.id)).resolves.toBeUndefined();
    await expect(sessions.getSessionById(recentExpired.id)).resolves.toMatchObject({
      status: 'expired',
    });
  });

  it('does not remove revoked sessions before retention window', async () => {
    const sessions = new SessionsService(new InMemorySessionRepository());
    const revoked = await createSession(sessions);

    await sessions.revokeSession({
      sessionId: revoked.id,
      revokedAt: '2026-06-20T00:00:00.000Z',
    });

    const result = await sessions.cleanupExpiredSessions(now);

    expect(result.cleanedCount).toBe(0);
    await expect(sessions.getSessionById(revoked.id)).resolves.toMatchObject({
      status: 'revoked',
    });
  });

  it('keeps refresh_reused events longer than regular audit events', async () => {
    const repository = new InMemoryAuthSessionAuditRepository();
    const audit = new AuthSessionAuditService(repository);

    const regular = await audit.record({
      tenantId: 'tenant_1',
      action: 'refresh_rotated',
      status: 'success',
      createdAt: '2025-01-01T00:00:00.000Z',
    });
    const critical = await audit.record({
      tenantId: 'tenant_1',
      action: 'refresh_reused',
      status: 'denied',
      createdAt: '2025-01-01T00:00:00.000Z',
    });

    const result = await audit.cleanupOldEvents(now);

    expect(result.cleanedEventIds).toEqual([regular.id]);
    await expect(repository.listEvents()).resolves.toEqual([
      expect.objectContaining({ id: critical.id }),
    ]);
  });

  it('revokeAllUserSessions returns result and records audit without token material', async () => {
    const auditRepository = new InMemoryAuthSessionAuditRepository();
    const audit = new AuthSessionAuditService(auditRepository);
    const sessions = new SessionsService(new InMemorySessionRepository(), audit);
    const first = await createSession(sessions);
    const second = await createSession(sessions);

    await sessions.markRefreshRotated({
      sessionId: first.id,
      refreshTokenHash: hashSessionToken(token),
    });

    const result = await sessions.revokeAllUserSessions({
      userId: 'user-1',
      revokedAt: now.toISOString(),
      reasonCode: 'SECURITY_REVOKE_ALL',
    });
    const events = await audit.listByUser('user-1');
    const serialized = JSON.stringify(events);

    expect(result).toMatchObject({
      userId: 'user-1',
      revokedCount: 2,
    });
    expect(result.revokedSessionIds).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'session_revoke_all_requested' }),
      expect.objectContaining({ action: 'session_revoked', reasonCode: 'SECURITY_REVOKE_ALL' }),
    ]));
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(hashSessionToken(token));
  });

  it('blocks zero or too-short retention for critical audit events', () => {
    expect(() => validateSessionAuditRetentionPolicy({
      defaultRetentionDays: 1,
      criticalEventRetentionDays: 0,
      minimumCriticalRetentionDays: 365,
    })).toThrow(/SESSION_AUDIT_CRITICAL_RETENTION_TOO_SHORT/u);
  });
});
