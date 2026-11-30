import { describe, expect, it, vi } from 'vitest';

import { DatabaseService } from '../api/src/database/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

function createDatabase() {
  return new DatabaseService(new ConfigService(validEnv()));
}

describe('DatabaseService tenant scope', () => {
  it('sets transaction-local tenant and company context before invoking a repository', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = {
      execute: vi.fn(async () => { events.push('scope'); }),
    };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withTenantScope(
      { tenantId: 'tenant-a', companyId: 'company-a' },
      async (tx) => {
        events.push('handler');
        expect(tx).toBe(transaction);
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('sets a tenant-wide read context with an empty company scope', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withTenantReadScope('tenant-a', async (tx) => {
      events.push('handler');
      expect(tx).toBe(transaction);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty tenant-wide read scope before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withTenantReadScope(' ', async () => undefined))
      .rejects.toThrow('DATABASE_TENANT_SCOPE_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets the transaction-local login email hash before auth-attempt queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const hash = 'a'.repeat(64);
    const result = await database.withLoginEmailHash(hash, async (tx) => {
      events.push('handler');
      expect(tx).toBe(transaction);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid login email hash before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withLoginEmailHash('not-a-sha256', async () => undefined))
      .rejects.toThrow('DATABASE_LOGIN_EMAIL_HASH_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets the transaction-local credential user id before credential queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const userId = '8f07c0c2-1089-4b5b-8a5d-9cb584c2d4a4';
    const result = await database.withCredentialUserId(userId, async (tx) => {
      events.push('handler');
      expect(tx).toBe(transaction);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid credential user id before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withCredentialUserId('not-a-uuid', async () => undefined))
      .rejects.toThrow('DATABASE_CREDENTIAL_USER_ID_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets a transaction-local verified federated subject before identity queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withFederatedSubject('  google-subject-123  ', async (tx) => {
      events.push('handler');
      expect(tx).toBe(transaction);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects unsafe federated subjects before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withFederatedSubject(' ', async () => undefined))
      .rejects.toThrow('DATABASE_FEDERATED_SUBJECT_REQUIRED');
    await expect(database.withFederatedSubject(`subject\nforged`, async () => undefined))
      .rejects.toThrow('DATABASE_FEDERATED_SUBJECT_REQUIRED');
    await expect(database.withFederatedSubject('x'.repeat(256), async () => undefined))
      .rejects.toThrow('DATABASE_FEDERATED_SUBJECT_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets the transaction-local webhook event id before idempotency queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withWebhookEventId('evt_123', async (tx) => {
      events.push('handler');
      expect(tx).toBe(transaction);
      return 'ok';
    });

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid webhook event id before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withWebhookEventId(' ', async () => undefined))
      .rejects.toThrow('DATABASE_WEBHOOK_EVENT_ID_REQUIRED');
    await expect(database.withWebhookEventId('x'.repeat(256), async () => undefined))
      .rejects.toThrow('DATABASE_WEBHOOK_EVENT_ID_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets transaction-local session context before auth-session queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withSessionScope(
      { userId: 'user-a', tenantId: 'tenant-a' },
      async (tx) => {
        events.push('handler');
        expect(tx).toBe(transaction);
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects incomplete session context before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withSessionScope({}, async () => undefined))
      .rejects.toThrow('DATABASE_SESSION_SCOPE_REQUIRED');
    await expect(database.withSessionScope({ tenantId: 'tenant-a' }, async () => undefined))
      .rejects.toThrow('DATABASE_SESSION_SCOPE_REQUIRED');
    await expect(database.withSessionScope({ sessionId: 'session-a', tenantId: 'tenant-a' }, async () => undefined))
      .rejects.toThrow('DATABASE_SESSION_USER_SCOPE_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('sets transaction-local audit identity before auth-session audit queries', async () => {
    const database = createDatabase();
    const events: string[] = [];
    const transaction = { execute: vi.fn(async () => { events.push('scope'); }) };
    vi.spyOn(database, 'getClient').mockReturnValue({
      transaction: async (handler: (tx: typeof transaction) => Promise<unknown>) => handler(transaction),
    } as never);

    const result = await database.withAuthSessionAuditScope(
      { sessionId: 'session-a', userId: 'user-a', tenantId: 'tenant-a' },
      async (tx) => {
        events.push('handler');
        expect(tx).toBe(transaction);
        return 'ok';
      },
    );

    expect(result).toBe('ok');
    expect(events).toEqual(['scope', 'handler']);
    expect(transaction.execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty auth-session audit scope before opening a transaction', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withAuthSessionAuditScope({}, async () => undefined))
      .rejects.toThrow('DATABASE_AUTH_SESSION_AUDIT_SCOPE_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });

  it('fails closed before opening a transaction when scope is incomplete', async () => {
    const database = createDatabase();
    const getClient = vi.spyOn(database, 'getClient');

    await expect(database.withTenantScope(
      { tenantId: 'tenant-a', companyId: ' ' },
      async () => undefined,
    )).rejects.toThrow('DATABASE_TENANT_SCOPE_REQUIRED');
    expect(getClient).not.toHaveBeenCalled();
  });
});
