import { and, eq } from 'drizzle-orm';

import { sofiaForgetAuditEvents } from './sofia-forget-audit.schema.js';

import type { DatabaseService } from '../../../database/index.js';
import type {
  SofiaForgetAuditEventInsert,
  SofiaForgetAuditEventRow,
} from './sofia-forget-audit.schema.js';
import type {
  SofiaForgetAuditPersistenceClient,
  SofiaForgetAuditPersistenceRow,
  SofiaForgetAuditTargetType,
} from './sofia-forget-audit.persistence.js';
import type { SofiaForgetScope, SofiaForgetStatus } from './sofia-forget.types.js';
import type { AiMemorySensitivity } from '../../memory/index.js';

type InsertExecutor = {
  execute(): Promise<unknown>;
};

type InsertValuesBuilder = {
  values(row: SofiaForgetAuditEventInsert): InsertExecutor;
};

type WhereExecutor = {
  execute(): Promise<SofiaForgetAuditEventRow[]>;
};

type SelectFromBuilder = {
  where(condition: unknown): WhereExecutor;
};

type SelectBuilder = {
  from(table: typeof sofiaForgetAuditEvents): SelectFromBuilder;
};

type DrizzleSofiaForgetAuditClient = {
  insert(table: typeof sofiaForgetAuditEvents): InsertValuesBuilder;
  select(): SelectBuilder;
};

export class DrizzleSofiaForgetAuditPersistenceClient implements SofiaForgetAuditPersistenceClient {
  constructor(private readonly database: DatabaseService) {}

  async insert(row: SofiaForgetAuditPersistenceRow): Promise<void> {
    await this.database.withTenantReadScope(row.tenantId, async (transaction) => {
      await this.client(transaction).insert(sofiaForgetAuditEvents).values(toInsert(row)).execute();
    });
  }

  async findByTenant(tenantId: string): Promise<SofiaForgetAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, async (transaction) =>
      this.client(transaction)
        .select()
        .from(sofiaForgetAuditEvents)
        .where(eq(sofiaForgetAuditEvents.tenantId, tenantId))
        .execute(),
    );

    return rows.map(fromRow);
  }

  async findByTarget(
    tenantId: string,
    targetType: SofiaForgetAuditTargetType,
    targetId: string,
  ): Promise<SofiaForgetAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, async (transaction) =>
      this.client(transaction)
        .select()
        .from(sofiaForgetAuditEvents)
        .where(
          and(
            eq(sofiaForgetAuditEvents.tenantId, tenantId),
            eq(sofiaForgetAuditEvents.targetType, targetType),
            eq(sofiaForgetAuditEvents.targetId, targetId),
          ),
        )
        .execute(),
    );

    return rows.map(fromRow);
  }

  async findByStatus(
    tenantId: string,
    status: SofiaForgetStatus,
  ): Promise<SofiaForgetAuditPersistenceRow[]> {
    const rows = await this.database.withTenantReadScope(tenantId, async (transaction) =>
      this.client(transaction)
        .select()
        .from(sofiaForgetAuditEvents)
        .where(
          and(
            eq(sofiaForgetAuditEvents.tenantId, tenantId),
            eq(sofiaForgetAuditEvents.status, status),
          ),
        )
        .execute(),
    );

    return rows.map(fromRow);
  }

  private client(transaction: unknown): DrizzleSofiaForgetAuditClient {
    return transaction as DrizzleSofiaForgetAuditClient;
  }
}

function toInsert(row: SofiaForgetAuditPersistenceRow): SofiaForgetAuditEventInsert {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    scope: row.scope,
    status: row.status,
    targetType: row.targetType,
    targetId: row.targetId,
    module: row.module,
    sensitivity: row.sensitivity,
    explicitAllowTenantWide: row.explicitAllowTenantWide,
    physicalDeleteRequested: row.physicalDeleteRequested,
    physicalDeleteExecuted: row.physicalDeleteExecuted,
    reasonCode: row.reasonCode,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}

function fromRow(row: SofiaForgetAuditEventRow): SofiaForgetAuditPersistenceRow {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    userId: row.userId,
    requestId: row.requestId,
    scope: row.scope as SofiaForgetScope,
    status: row.status as SofiaForgetStatus,
    targetType: row.targetType as SofiaForgetAuditTargetType,
    targetId: row.targetId,
    module: row.module,
    sensitivity: row.sensitivity as AiMemorySensitivity | null,
    explicitAllowTenantWide: row.explicitAllowTenantWide,
    physicalDeleteRequested: row.physicalDeleteRequested,
    physicalDeleteExecuted: row.physicalDeleteExecuted,
    reasonCode: row.reasonCode,
    errorCode: row.errorCode,
    metadataKeys: row.metadataKeys,
    createdAt: row.createdAt,
  };
}
