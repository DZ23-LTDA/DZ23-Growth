import { describe, expect, it, vi } from 'vitest';

import { DrizzleAuthSessionAuditPersistenceClient } from '../api/src/auth/session-audit/auth-session-audit.database-client.js';

import type { DatabaseAuthSessionAuditScope, DatabaseService } from '../api/src/database/index.js';

const createdAt = new Date('2026-10-09T10:00:00.000Z');
const eventRow = {
  id: 'event-a',
  userId: 'user-a',
  tenantId: 'tenant-a',
  companyId: 'company-a',
  sessionId: 'session-a',
  action: 'session_created',
  status: 'success',
  reasonCode: null,
  requestId: null,
  ipHash: null,
  userAgentHash: null,
  createdAt,
};

class FakeDrizzleAuthSessionAuditClient {
  rows: unknown[] = [eventRow];

  select() {
    return { from: () => ({ where: () => ({ execute: async () => this.rows }) }) };
  }

  insert() {
    return {
      values: () => ({ returning: () => ({ execute: async () => this.rows }) }),
    };
  }
}

function persistence() {
  const transaction = new FakeDrizzleAuthSessionAuditClient();
  const scopes: DatabaseAuthSessionAuditScope[] = [];
  const withAuthSessionAuditScope = vi.fn(async <T>(
    scope: DatabaseAuthSessionAuditScope,
    handler: (client: FakeDrizzleAuthSessionAuditClient) => Promise<T>,
  ) => {
    scopes.push(scope);
    return handler(transaction);
  });
  const database = {
    withAuthSessionAuditScope,
    getClient: () => {
      throw new Error('UNSCOPED_AUTH_SESSION_AUDIT_DATABASE_ACCESS');
    },
  } as unknown as DatabaseService;

  return {
    client: new DrizzleAuthSessionAuditPersistenceClient(database),
    scopes,
    withAuthSessionAuditScope,
  };
}

describe('DrizzleAuthSessionAuditPersistenceClient', () => {
  it('runs inserts and reads inside the matching RLS audit scope', async () => {
    const { client, scopes, withAuthSessionAuditScope } = persistence();

    await expect(client.insertEvent({
      userId: 'user-a',
      tenantId: 'tenant-a',
      companyId: 'company-a',
      sessionId: 'session-a',
      action: 'session_created',
      status: 'success',
    })).resolves.toMatchObject({ id: 'event-a' });
    await expect(client.listBySession('session-a')).resolves.toHaveLength(1);
    await expect(client.listByUser('user-a')).resolves.toHaveLength(1);
    await expect(client.listByTenant('tenant-a')).resolves.toHaveLength(1);

    expect(withAuthSessionAuditScope).toHaveBeenCalledTimes(4);
    expect(scopes).toEqual([
      { sessionId: 'session-a', userId: 'user-a', tenantId: 'tenant-a' },
      { sessionId: 'session-a' },
      { userId: 'user-a' },
      { tenantId: 'tenant-a' },
    ]);
  });
});
