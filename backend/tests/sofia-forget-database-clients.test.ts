import { type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import {
  DrizzleSofiaForgetAuditPersistenceClient,
  DrizzleSofiaForgetIdempotencyPersistenceClient,
} from '../api/src/ai/sofia/index.js';

import type {
  SofiaForgetAuditPersistenceRow,
  SofiaForgetIdempotencyPersistenceRow,
} from '../api/src/ai/sofia/index.js';
import type { DatabaseService } from '../api/src/database/index.js';

function scopedDatabase(transaction: unknown): {
  database: DatabaseService;
  withTenantReadScope: ReturnType<typeof vi.fn>;
  getClient: ReturnType<typeof vi.fn>;
} {
  const withTenantReadScope = vi.fn(
    async (_tenantId: string, handler: (client: unknown) => Promise<unknown>) => handler(transaction),
  );
  const getClient = vi.fn(() => {
    throw new Error('unscoped database client must not be used');
  });

  return {
    database: { withTenantReadScope, getClient } as unknown as DatabaseService,
    withTenantReadScope,
    getClient,
  };
}

function auditRow(): SofiaForgetAuditPersistenceRow {
  return {
    id: '123e4567-e89b-12d3-a456-426614174100',
    tenantId: 'tenant_1',
    companyId: 'company-1',
    userId: 'user-1',
    requestId: 'request-1',
    scope: 'memory_document',
    status: 'scheduled',
    targetType: 'memory_document',
    targetId: 'memory-1',
    module: 'support',
    sensitivity: 'internal',
    explicitAllowTenantWide: false,
    physicalDeleteRequested: false,
    physicalDeleteExecuted: false,
    reasonCode: null,
    errorCode: null,
    metadataKeys: ['source'],
    createdAt: new Date('2026-07-01T22:00:00.000Z'),
  };
}

function idempotencyRow(): SofiaForgetIdempotencyPersistenceRow {
  return {
    id: '123e4567-e89b-12d3-a456-426614174200',
    tenantId: 'tenant_1',
    userId: 'user-1',
    scope: 'memory_document',
    targetType: 'memory_document',
    targetId: 'memory-1',
    idempotencyKeyHash: 'a'.repeat(64),
    requestHash: 'b'.repeat(64),
    resultStatus: 'scheduled',
    resultPayload: {
      success: true,
      status: 'scheduled',
      scope: 'memory_document',
      tenantId: 'tenant_1',
      documentId: 'memory-1',
      retentionDays: 365,
      physicalDeleteExecuted: false,
    },
    createdAt: new Date('2026-07-01T22:00:00.000Z'),
    updatedAt: new Date('2026-07-01T22:00:00.000Z'),
    expiresAt: new Date('2026-07-02T22:00:00.000Z'),
  };
}

describe('Sofia forget database clients', () => {
  it('runs every audit operation through the requested tenant read scope', async () => {
    const executeInsert = vi.fn(async () => undefined);
    const executeSelect = vi.fn(async () => []);
    const transaction = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({ execute: executeInsert })),
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ execute: executeSelect })),
        })),
      })),
    };
    const scoped = scopedDatabase(transaction);
    const client = new DrizzleSofiaForgetAuditPersistenceClient(scoped.database);

    await client.insert(auditRow());
    await client.findByTenant('tenant_1');
    await client.findByTarget('tenant_1', 'memory_document', 'memory-1');
    await client.findByStatus('tenant_1', 'scheduled');

    expect(scoped.withTenantReadScope.mock.calls.map(([tenantId]) => tenantId)).toEqual([
      'tenant_1',
      'tenant_1',
      'tenant_1',
      'tenant_1',
    ]);
    expect(scoped.getClient).not.toHaveBeenCalled();
    expect(executeInsert).toHaveBeenCalledOnce();
    expect(executeSelect).toHaveBeenCalledTimes(3);
  });

  it('runs idempotency reads and writes through tenant scope', async () => {
    const row = idempotencyRow();
    const executeInsert = vi.fn(async () => undefined);
    const executeSelect = vi.fn(async () => [row]);
    const transaction = {
      insert: vi.fn(() => ({
        values: vi.fn(() => ({
          onConflictDoUpdate: vi.fn(() => ({ execute: executeInsert })),
        })),
      })),
      select: vi.fn(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({ execute: executeSelect })),
        })),
      })),
    };
    const scoped = scopedDatabase(transaction);
    const client = new DrizzleSofiaForgetIdempotencyPersistenceClient(scoped.database);

    await client.upsert(row);
    await client.findByScope({
      tenantId: row.tenantId,
      userId: row.userId,
      scope: row.scope,
      targetType: row.targetType,
      targetId: row.targetId,
      idempotencyKeyHash: row.idempotencyKeyHash,
    });

    expect(scoped.withTenantReadScope.mock.calls.map(([tenantId]) => tenantId)).toEqual([
      'tenant_1',
      'tenant_1',
    ]);
    expect(scoped.getClient).not.toHaveBeenCalled();
    expect(executeInsert).toHaveBeenCalledOnce();
    expect(executeSelect).toHaveBeenCalledOnce();
  });

  it('deletes only the requested tenant and returns the RETURNING row count', async () => {
    const now = new Date('2026-07-02T23:00:00.000Z');
    let capturedCondition: unknown;
    const executeDelete = vi.fn(async () => [{ id: 'record-1' }, { id: 'record-2' }]);
    const returning = vi.fn(() => ({ execute: executeDelete }));
    const where = vi.fn((condition: unknown) => {
      capturedCondition = condition;
      return { returning };
    });
    const transaction = {
      delete: vi.fn(() => ({ where })),
    };
    const scoped = scopedDatabase(transaction);
    const client = new DrizzleSofiaForgetIdempotencyPersistenceClient(scoped.database);

    await expect(client.deleteExpired('tenant_1', now)).resolves.toBe(2);

    expect(scoped.withTenantReadScope).toHaveBeenCalledWith('tenant_1', expect.any(Function));
    expect(scoped.getClient).not.toHaveBeenCalled();
    expect(returning).toHaveBeenCalledWith(expect.objectContaining({ id: expect.anything() }));
    expect(executeDelete).toHaveBeenCalledOnce();

    const query = new PgDialect().sqlToQuery(capturedCondition as SQL);
    expect(query.sql).toContain('"sofia_forget_idempotency_records"."tenant_id"');
    expect(query.sql).toContain('"sofia_forget_idempotency_records"."expires_at"');
    expect(query.params).toEqual(['tenant_1', now.toISOString()]);
  });
});
