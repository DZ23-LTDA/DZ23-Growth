import { and, eq } from 'drizzle-orm';

import { storageAuditEvents } from './storage-audit.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { StorageModule } from '../policies/upload-policy.js';
import type { StorageAuditAction, StorageAuditStatus } from './storage-audit.types.js';
import type { StorageAuditEventInsert, StorageAuditEventRow } from './storage-audit.schema.js';
import type { StorageAuditPersistenceClient, StorageAuditPersistenceRow } from './storage-audit.persistence.js';

type InsertExecutor = {
  execute(): Promise<unknown>;
};

type InsertValuesBuilder = {
  values(row: StorageAuditEventInsert): InsertExecutor;
};

type WhereExecutor = {
  execute(): Promise<StorageAuditEventRow[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor;
};

type SelectBuilder = {
  from(table: typeof storageAuditEvents): SelectFromBuilder;
};

type DrizzleAuditClient = {
  insert(table: typeof storageAuditEvents): InsertValuesBuilder;
  select(): SelectBuilder;
};

export class DrizzleStorageAuditPersistenceClient implements StorageAuditPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insert(row: StorageAuditPersistenceRow): Promise<void> {
    await this.database.withTenantScope({ tenantId: row.tenantId, companyId: row.companyId }, (transaction) => this.client(transaction)
      .insert(storageAuditEvents)
      .values(toInsert(row))
      .execute());
  }

  async findByObjectKey(tenantId: string, companyId: string, objectKey: string): Promise<StorageAuditPersistenceRow[]> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, (transaction) => this.client(transaction)
      .select()
      .from(storageAuditEvents)
      .where(and(
        eq(storageAuditEvents.tenantId, tenantId),
        eq(storageAuditEvents.companyId, companyId),
        eq(storageAuditEvents.objectKey, objectKey),
      ))
      .execute());

    return rows.map(fromRow);
  }

  async findByTenant(tenantId: string): Promise<StorageAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, (transaction) => this.client(transaction)
      .select()
      .from(storageAuditEvents)
      .where(eq(storageAuditEvents.tenantId, tenantId))
      .execute());

    return rows.map(fromRow);
  }

  private client(transaction: DatabaseTransaction): DrizzleAuditClient {
    return transaction as unknown as DrizzleAuditClient;
  }
}

function toInsert(row: StorageAuditPersistenceRow): StorageAuditEventInsert {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    action: row.action as StorageAuditAction,
    status: row.status as StorageAuditStatus,
    module: row.module as StorageModule,
    bucket: row.bucket,
    objectKey: row.objectKey,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}

function fromRow(row: StorageAuditEventRow): StorageAuditPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    action: row.action as StorageAuditAction,
    status: row.status as StorageAuditStatus,
    module: row.module as StorageModule,
    bucket: row.bucket,
    objectKey: row.objectKey,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}
