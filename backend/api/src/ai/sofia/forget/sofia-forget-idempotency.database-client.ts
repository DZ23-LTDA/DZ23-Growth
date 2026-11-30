import { and, eq, isNull, lte } from 'drizzle-orm';

import { sofiaForgetIdempotencyRecords } from './sofia-forget-idempotency.schema.js';

import type { DatabaseService } from '../../../database/index.js';
import type {
  SofiaForgetIdempotencyRecordInsert,
  SofiaForgetIdempotencyRecordRow,
} from './sofia-forget-idempotency.schema.js';
import type {
  SofiaForgetIdempotencyPersistenceClient,
  SofiaForgetIdempotencyPersistenceRow,
} from './sofia-forget-idempotency.persistence.js';
import type { SofiaForgetIdempotencyScope } from './idempotency/index.js';
import type { SofiaForgetResult, SofiaForgetScope } from './sofia-forget.types.js';

type ExecuteUnknown = {
  execute(): Promise<unknown>;
};

type InsertConflictBuilder = {
  onConflictDoUpdate(input: {
    target: unknown[];
    set: Partial<SofiaForgetIdempotencyRecordInsert>;
  }): ExecuteUnknown;
};

type InsertValuesBuilder = {
  values(row: SofiaForgetIdempotencyRecordInsert): InsertConflictBuilder;
};

type WhereExecutor<T> = {
  execute(): Promise<T[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor<SofiaForgetIdempotencyRecordRow>;
};

type SelectBuilder = {
  from(table: typeof sofiaForgetIdempotencyRecords): SelectFromBuilder;
};

type DeleteReturningBuilder = {
  returning(fields: { id: typeof sofiaForgetIdempotencyRecords.id }): WhereExecutor<{ id: string }>;
};

type DeleteWhereBuilder = {
  where(condition: unknown): DeleteReturningBuilder;
};

type DrizzleSofiaForgetIdempotencyClient = {
  insert(table: typeof sofiaForgetIdempotencyRecords): InsertValuesBuilder;
  select(): SelectBuilder;
  delete(table: typeof sofiaForgetIdempotencyRecords): DeleteWhereBuilder;
};

export class DrizzleSofiaForgetIdempotencyPersistenceClient implements SofiaForgetIdempotencyPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async upsert(row: SofiaForgetIdempotencyPersistenceRow): Promise<void> {
    await this.database.withTenantReadScope(row.tenantId, async (transaction) => {
      await this.client(transaction)
        .insert(sofiaForgetIdempotencyRecords)
        .values(toInsert(row))
        .onConflictDoUpdate({
          target: [
            sofiaForgetIdempotencyRecords.tenantId,
            sofiaForgetIdempotencyRecords.userId,
            sofiaForgetIdempotencyRecords.scope,
            sofiaForgetIdempotencyRecords.targetType,
            sofiaForgetIdempotencyRecords.targetId,
            sofiaForgetIdempotencyRecords.idempotencyKeyHash,
          ],
          set: {
            requestHash: row.requestHash,
            resultStatus: row.resultStatus,
            resultPayload: row.resultPayload,
            updatedAt: row.updatedAt,
            expiresAt: row.expiresAt,
          },
        })
        .execute();
    });
  }

  async findByScope(
    scope: SofiaForgetIdempotencyScope,
  ): Promise<SofiaForgetIdempotencyPersistenceRow | undefined> {
    const rows = await this.database.withTenantReadScope(scope.tenantId, async (transaction) =>
      this.client(transaction)
        .select()
        .from(sofiaForgetIdempotencyRecords)
        .where(scopeCondition(scope))
        .execute(),
    );

    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async exists(scope: SofiaForgetIdempotencyScope): Promise<boolean> {
    return Boolean(await this.findByScope(scope));
  }

  async deleteExpired(tenantId: string, now: Date): Promise<number> {
    const deleted = await this.database.withTenantReadScope(tenantId, async (transaction) =>
      this.client(transaction)
        .delete(sofiaForgetIdempotencyRecords)
        .where(
          and(
            eq(sofiaForgetIdempotencyRecords.tenantId, tenantId),
            lte(sofiaForgetIdempotencyRecords.expiresAt, now),
          ),
        )
        .returning({ id: sofiaForgetIdempotencyRecords.id })
        .execute(),
    );

    return deleted.length;
  }

  private client(transaction: unknown): DrizzleSofiaForgetIdempotencyClient {
    return transaction as DrizzleSofiaForgetIdempotencyClient;
  }
}

function scopeCondition(scope: SofiaForgetIdempotencyScope): unknown {
  return and(
    eq(sofiaForgetIdempotencyRecords.tenantId, scope.tenantId),
    eq(sofiaForgetIdempotencyRecords.userId, scope.userId),
    eq(sofiaForgetIdempotencyRecords.scope, scope.scope),
    eq(sofiaForgetIdempotencyRecords.targetType, scope.targetType),
    scope.targetId === null
      ? isNull(sofiaForgetIdempotencyRecords.targetId)
      : eq(sofiaForgetIdempotencyRecords.targetId, scope.targetId),
    eq(sofiaForgetIdempotencyRecords.idempotencyKeyHash, scope.idempotencyKeyHash),
  );
}

function toInsert(row: SofiaForgetIdempotencyPersistenceRow): SofiaForgetIdempotencyRecordInsert {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    scope: row.scope,
    targetType: row.targetType,
    targetId: row.targetId,
    idempotencyKeyHash: row.idempotencyKeyHash,
    requestHash: row.requestHash,
    resultStatus: row.resultStatus,
    resultPayload: row.resultPayload,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}

function fromRow(row: SofiaForgetIdempotencyRecordRow): SofiaForgetIdempotencyPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    userId: row.userId,
    scope: row.scope as SofiaForgetScope,
    targetType: row.targetType as SofiaForgetScope,
    targetId: row.targetId,
    idempotencyKeyHash: row.idempotencyKeyHash,
    requestHash: row.requestHash,
    resultStatus: row.resultStatus as SofiaForgetResult['status'],
    resultPayload: row.resultPayload,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    expiresAt: row.expiresAt,
  };
}
