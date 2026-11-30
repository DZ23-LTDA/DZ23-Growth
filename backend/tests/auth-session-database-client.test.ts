import { readFile } from 'node:fs/promises';

import { describe, expect, it, vi } from 'vitest';

import { DrizzleSessionPersistenceClient } from '../api/src/auth/sessions/session.database-client.js';

import type { DatabaseService, DatabaseSessionScope } from '../api/src/database/index.js';

const createdAt = new Date('2026-10-09T10:00:00.000Z');
const expiresAt = new Date('2026-10-10T10:00:00.000Z');

const sessionRow = {
  id: 'session-a',
  userId: 'user-a',
  tenantId: 'tenant-a',
  companyId: 'company-a',
  allowedBusinessUnitIds: [],
  role: 'owner',
  status: 'active',
  refreshTokenHash: 'refresh-a',
  previousRefreshTokenHash: null,
  refreshTokenVersion: 1,
  deviceLabel: null,
  ipHash: null,
  userAgentHash: null,
  createdAt,
  updatedAt: createdAt,
  expiresAt,
  revokedAt: null,
  lastUsedAt: null,
  rotatedAt: null,
} as const;

class FakeDrizzleSessionClient {
  rows: unknown[] = [sessionRow];

  select() {
    return { from: () => ({ where: () => ({ execute: async () => this.rows }) }) };
  }

  insert() {
    return {
      values: () => ({ returning: () => ({ execute: async () => this.rows }) }),
    };
  }

  update() {
    return {
      set: () => ({
        where: () => ({ returning: () => ({ execute: async () => this.rows }) }),
      }),
    };
  }
}

function persistence() {
  const transaction = new FakeDrizzleSessionClient();
  const scopes: DatabaseSessionScope[] = [];
  const withSessionScope = vi.fn(async <T>(
    scope: DatabaseSessionScope,
    handler: (client: FakeDrizzleSessionClient) => Promise<T>,
  ) => {
    scopes.push(scope);
    return handler(transaction);
  });
  const database = {
    withSessionScope,
    getClient: () => {
      throw new Error('UNSCOPED_SESSION_DATABASE_ACCESS');
    },
  } as unknown as DatabaseService;

  return {
    client: new DrizzleSessionPersistenceClient(database),
    scopes,
    withSessionScope,
  };
}

describe('DrizzleSessionPersistenceClient', () => {
  it('runs every session operation inside the matching RLS scope', async () => {
    const { client, scopes, withSessionScope } = persistence();

    await expect(client.insertSession({
      userId: 'user-a',
      tenantId: 'tenant-a',
      companyIds: ['company-a'],
      allowedBusinessUnitIds: [],
      role: 'owner',
      expiresAt: expiresAt.toISOString(),
    })).resolves.toMatchObject({ id: 'session-a' });
    await expect(client.findSessionById('session-a')).resolves.toMatchObject({ id: 'session-a' });
    await expect(client.findRefreshTokenHash('session-a')).resolves.toBe('refresh-a');
    await expect(client.findPreviousRefreshTokenHash('session-a')).resolves.toBeUndefined();
    await expect(client.updateSessionMetadata({ sessionId: 'session-a', metadata: {} }))
      .resolves.toMatchObject({ id: 'session-a' });
    await expect(client.markRefreshRotated({ sessionId: 'session-a', refreshTokenHash: 'refresh-b' }))
      .resolves.toMatchObject({ id: 'session-a' });
    await expect(client.revokeSession({ sessionId: 'session-a' }))
      .resolves.toMatchObject({ id: 'session-a' });
    await expect(client.listActiveSessionsByUser('user-a', 'tenant-a'))
      .resolves.toEqual([expect.objectContaining({ id: 'session-a' })]);

    expect(withSessionScope).toHaveBeenCalledTimes(9);
    expect(scopes[0]).toEqual({ userId: 'user-a', tenantId: 'tenant-a' });
    expect(scopes.slice(1, 8)).toEqual(Array.from({ length: 7 }, () => ({ sessionId: 'session-a' })));
    expect(scopes[8]).toEqual({ userId: 'user-a', tenantId: 'tenant-a' });
  });

  it('keeps the privacy export session read inside the user RLS scope', async () => {
    const source = await readFile(new URL('../api/src/plugins/public-privacy.ts', import.meta.url), 'utf8');

    expect(source).toContain('app.database.withSessionScope({ userId: actor.id }');
    expect(source).not.toMatch(/db\.select\([^;]*authSessions/su);
  });

  it('does not reread the session when rotation supplies the next version', async () => {
    const { client, withSessionScope } = persistence();

    await expect(client.markRefreshRotated({
      sessionId: 'session-a',
      refreshTokenHash: 'refresh-b',
      expectedRefreshTokenHash: 'refresh-a',
      refreshTokenVersion: 2,
    })).resolves.toMatchObject({
      id: 'session-a',
      refreshTokenVersion: 1,
    });

    expect(withSessionScope).toHaveBeenCalledTimes(1);
  });
});
