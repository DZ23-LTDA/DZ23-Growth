import { and, eq } from 'drizzle-orm';

import { aiMemoryAuditEvents } from './ai-memory-audit.schema.js';

import type { DatabaseService, DatabaseTransaction } from '../../../database/index.js';
import type { AiMemorySensitivity } from '../policies/memory-policy.js';
import type { AiMemoryAuditAction, AiMemoryAuditStatus } from './ai-memory-audit.types.js';
import type { AiMemoryAuditEventInsert, AiMemoryAuditEventRow } from './ai-memory-audit.schema.js';
import type { AiMemoryAuditPersistenceClient, AiMemoryAuditPersistenceRow } from './ai-memory-audit.persistence.js';

type InsertExecutor = {
  execute(): Promise<unknown>;
};

type InsertValuesBuilder = {
  values(row: AiMemoryAuditEventInsert): InsertExecutor;
};

type WhereExecutor = {
  execute(): Promise<AiMemoryAuditEventRow[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor;
};

type SelectBuilder = {
  from(table: typeof aiMemoryAuditEvents): SelectFromBuilder;
};

type DrizzleAiMemoryAuditClient = {
  insert(table: typeof aiMemoryAuditEvents): InsertValuesBuilder;
  select(): SelectBuilder;
};

export class DrizzleAiMemoryAuditPersistenceClient implements AiMemoryAuditPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insert(row: AiMemoryAuditPersistenceRow): Promise<void> {
    await this.database.withTenantCompanyScope(row, (transaction) => this.client(transaction)
      .insert(aiMemoryAuditEvents)
      .values(toInsert(row))
      .execute());
  }

  async findByTenant(tenantId: string): Promise<AiMemoryAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, (transaction) => this.client(transaction)
      .select()
      .from(aiMemoryAuditEvents)
      .where(eq(aiMemoryAuditEvents.tenantId, tenantId))
      .execute());

    return rows.map(fromRow);
  }

  async findByMemoryDocumentId(tenantId: string, memoryDocumentId: string): Promise<AiMemoryAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, (transaction) => this.client(transaction)
      .select()
      .from(aiMemoryAuditEvents)
      .where(and(
        eq(aiMemoryAuditEvents.tenantId, tenantId),
        eq(aiMemoryAuditEvents.memoryDocumentId, memoryDocumentId),
      ))
      .execute());

    return rows.map(fromRow);
  }

  async findBySourceObjectKey(tenantId: string, sourceObjectKey: string): Promise<AiMemoryAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, (transaction) => this.client(transaction)
      .select()
      .from(aiMemoryAuditEvents)
      .where(and(
        eq(aiMemoryAuditEvents.tenantId, tenantId),
        eq(aiMemoryAuditEvents.sourceObjectKey, sourceObjectKey),
      ))
      .execute());

    return rows.map(fromRow);
  }

  private client(transaction: DatabaseTransaction): DrizzleAiMemoryAuditClient {
    return transaction as unknown as DrizzleAiMemoryAuditClient;
  }
}

function toInsert(row: AiMemoryAuditPersistenceRow): AiMemoryAuditEventInsert {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    action: row.action as AiMemoryAuditAction,
    status: row.status as AiMemoryAuditStatus,
    module: row.module,
    sensitivity: row.sensitivity as AiMemorySensitivity,
    collectionName: row.collectionName,
    memoryDocumentId: row.memoryDocumentId,
    sourceObjectKey: row.sourceObjectKey,
    queryHash: row.queryHash,
    resultCount: row.resultCount,
    topK: row.topK,
    scoreThreshold: row.scoreThreshold,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}

function fromRow(row: AiMemoryAuditEventRow): AiMemoryAuditPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    action: row.action as AiMemoryAuditAction,
    status: row.status as AiMemoryAuditStatus,
    module: row.module,
    sensitivity: row.sensitivity as AiMemorySensitivity,
    collectionName: row.collectionName,
    memoryDocumentId: row.memoryDocumentId,
    sourceObjectKey: row.sourceObjectKey,
    queryHash: row.queryHash,
    resultCount: row.resultCount,
    topK: row.topK,
    scoreThreshold: row.scoreThreshold,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}
