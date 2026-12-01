import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { workspaceRecords } from './workspace-records.schema.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { SQL } from 'drizzle-orm';
import type { WorkspaceRecordRow } from './workspace-records.schema.js';
import type {
  WorkspaceRecordCreateInput,
  WorkspaceRecordBulkDeleteInput,
  WorkspaceRecordBulkUpdateInput,
  WorkspaceRecordData,
  WorkspaceRecordDeleteInput,
  WorkspaceRecordListInput,
  WorkspaceRecordListResult,
  WorkspaceRecordUpdateInput,
} from './workspace-records.types.js';

type ExecuteRows<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): ExecuteRows<TRow> & {
    orderBy(condition: unknown): ExecuteRows<TRow> & {
      for(lock: 'update'): ExecuteRows<TRow>;
      limit(value: number): ExecuteRows<TRow> & {
        offset(value: number): ExecuteRows<TRow>;
      };
    };
  };
};

type SelectBuilder = {
  from(table: unknown): SelectFromBuilder<Record<string, unknown>>;
};

type ReturningExecutor<TRow> = {
  returning(): ExecuteRows<TRow>;
};

type InsertBuilder<TRow> = {
  values(value: Record<string, unknown>): ReturningExecutor<TRow>;
};

type UpdateBuilder<TRow> = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor<TRow>;
  };
};

type WorkspaceRecordDrizzleClient = {
  select(selection?: Record<string, unknown>): SelectBuilder;
  insert(table: unknown): InsertBuilder<Record<string, unknown>>;
  update(table: unknown): UpdateBuilder<Record<string, unknown>>;
};

export class WorkspaceRecordsRepository {
  constructor(private readonly database: DatabaseService) {}

  async list(input: WorkspaceRecordListInput): Promise<WorkspaceRecordListResult> {
    const condition = this.scopeCondition(input);
    const offset = (input.page - 1) * input.pageSize;
    return this.database.withTenantScope(input, async (transaction) => {
      const client = this.client(transaction);
      const rows = await client.select()
        .from(workspaceRecords)
        .where(condition)
        .orderBy(desc(workspaceRecords.updatedAt))
        .limit(input.pageSize)
        .offset(offset)
        .execute() as WorkspaceRecordRow[];
      const totals = await client.select({ total: count() })
        .from(workspaceRecords)
        .where(condition)
        .execute() as Array<{ total: number }>;

      return {
        items: rows.map(toFrontendRecord),
        total: Number(totals[0]?.total ?? 0),
        page: input.page,
        pageSize: input.pageSize,
      };
    });
  }

  async listAll(input: Omit<WorkspaceRecordListInput, 'page' | 'pageSize'>): Promise<WorkspaceRecordData[]> {
    const rows = await this.scopedRows({ ...input, page: 1, pageSize: 1 });
    return rows.map(toFrontendRecord);
  }

  async get(input: Omit<WorkspaceRecordUpdateInput, 'data' | 'actorId'>): Promise<WorkspaceRecordData | undefined> {
    const row = await this.getRow(input);

    return row ? toFrontendRecord(row) : undefined;
  }

  /**
   * F1-FIX19 item 1: vários registros de um recurso pelo id, numa consulta só (sem os apagados).
   * Quem confere acesso de muitos itens de uma vez (lista de ações da Sofia) usa este, não `get`.
   */
  async getMany(input: Pick<WorkspaceRecordUpdateInput, 'tenantId' | 'companyId' | 'resource'> & { ids: string[] }): Promise<WorkspaceRecordData[]> {
    if (input.ids.length === 0) return [];
    const rows = await this.database.withTenantScope(input, async (transaction) => this.client(transaction).select()
      .from(workspaceRecords)
      .where(and(
        inArray(workspaceRecords.id, input.ids),
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
      ))
      .orderBy(desc(workspaceRecords.updatedAt))
      .execute() as Promise<WorkspaceRecordRow[]>);
    return rows.map(toFrontendRecord);
  }

  async findByRecordTypeAndIdempotencyKey(input: {
    tenantId: string;
    companyId: string;
    resource: WorkspaceRecordListInput['resource'];
    recordType: string;
    idempotencyKey: string;
  }): Promise<WorkspaceRecordData | undefined> {
    const rows = await this.database.withTenantScope(input, async (transaction) => this.client(transaction).select()
        .from(workspaceRecords)
        .where(and(
          eq(workspaceRecords.tenantId, input.tenantId),
          eq(workspaceRecords.companyId, input.companyId),
          eq(workspaceRecords.resource, input.resource),
          eq(sql<string>`${workspaceRecords.data}->>'recordType'`, input.recordType),
          eq(sql<string>`${workspaceRecords.data}->>'idempotencyKey'`, input.idempotencyKey),
          isNull(workspaceRecords.deletedAt),
        ))
        .orderBy(desc(workspaceRecords.updatedAt))
        .execute() as Promise<WorkspaceRecordRow[]>);

    return rows[0] ? toFrontendRecord(rows[0]) : undefined;
  }

  async reclaimAutomationEventReceipt(input: {
    tenantId: string;
    companyId: string;
    id: string;
    staleBefore: Date;
    leaseToken: string;
    actorId: string;
    startedAt: string;
  }): Promise<WorkspaceRecordData | undefined> {
    const rows = await this.database.withTenantScope(input, async (transaction) => this.client(transaction).update(workspaceRecords).set({
      data: sql`${workspaceRecords.data} || ${JSON.stringify({
        status: 'running',
        leaseToken: input.leaseToken,
        startedAt: input.startedAt,
        finishedAt: null,
      })}::jsonb`,
      updatedBy: input.actorId,
      updatedAt: new Date(input.startedAt),
    }).where(and(
      eq(workspaceRecords.id, input.id),
      eq(workspaceRecords.tenantId, input.tenantId),
      eq(workspaceRecords.companyId, input.companyId),
      eq(workspaceRecords.resource, 'automations'),
      eq(sql<string>`${workspaceRecords.data}->>'recordType'`, 'automation_event_receipt'),
      eq(sql<string>`${workspaceRecords.data}->>'status'`, 'running'),
      lt(workspaceRecords.updatedAt, input.staleBefore),
      isNull(workspaceRecords.deletedAt),
    )).returning().execute() as Promise<WorkspaceRecordRow[]>);

    return rows[0] ? toFrontendRecord(rows[0]) : undefined;
  }

  async completeAutomationEventReceipt(input: {
    tenantId: string;
    companyId: string;
    id: string;
    leaseToken: string;
    actorId: string;
    data: WorkspaceRecordData;
  }): Promise<boolean> {
    const now = new Date();
    const rows = await this.database.withTenantScope(input, async (transaction) => this.client(transaction).update(workspaceRecords).set({
      data: sql`${workspaceRecords.data} || ${JSON.stringify(input.data)}::jsonb`,
      updatedBy: input.actorId,
      updatedAt: now,
    }).where(and(
      eq(workspaceRecords.id, input.id),
      eq(workspaceRecords.tenantId, input.tenantId),
      eq(workspaceRecords.companyId, input.companyId),
      eq(workspaceRecords.resource, 'automations'),
      eq(sql<string>`${workspaceRecords.data}->>'recordType'`, 'automation_event_receipt'),
      eq(sql<string>`${workspaceRecords.data}->>'status'`, 'running'),
      eq(sql<string>`${workspaceRecords.data}->>'leaseToken'`, input.leaseToken),
      isNull(workspaceRecords.deletedAt),
    )).returning().execute() as Promise<WorkspaceRecordRow[]>);

    return Boolean(rows[0]);
  }

  async create(input: WorkspaceRecordCreateInput): Promise<WorkspaceRecordData> {
    const now = new Date();
    const id = randomUUID();
    return this.database.withTenantScope(input, async (tx) => {
      const rows = await tx.insert(workspaceRecords).values({
        id, tenantId: input.tenantId, companyId: input.companyId, resource: input.resource,
        data: input.data, createdBy: input.actorId, updatedBy: input.actorId, createdAt: now, updatedAt: now,
      }).returning();
      const row = requiredRow(rows);
      const openingStock = input.resource === 'products' && input.data.catalogType !== 'service'
        ? finiteStock(input.data.stock)
        : 0;
      if (openingStock > 0) {
        await tx.execute(sql`
          INSERT INTO inventory_stock_movements (
            id, tenant_id, company_id, product_id, movement_type, quantity,
            previous_stock, resulting_stock, reason, effect_key, created_by, created_at
          ) VALUES (
            ${randomUUID()}::uuid, ${input.tenantId}, ${input.companyId}, ${row.id}::uuid,
            'entry', ${openingStock}, 0, ${openingStock}, 'Estoque inicial do cadastro do produto',
            ${`product-opening:${row.id}`}, ${input.actorId}, ${now}
          )
        `);
      }
      const record = toFrontendRecord(row);
      // F1-D3: auditoria na mesma transação; erro aqui desfaz o cadastro.
      await input.afterWrite?.(record, tx);
      return record;
    });
  }

  async update(input: WorkspaceRecordUpdateInput): Promise<WorkspaceRecordData | undefined> {
    const now = new Date();
    return this.database.withTenantScope(input, async (tx) => {
      const current = await this.getRow(input, tx, true);
      if (!current) return undefined;
      const data = { ...(current.data as WorkspaceRecordData), ...input.data };
      const rows = await tx.update(workspaceRecords).set({ data, updatedBy: input.actorId, updatedAt: now }).where(and(
        eq(workspaceRecords.id, input.id), eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
      )).returning();
      if (!rows[0]) return undefined;
      const record = toFrontendRecord(rows[0]);
      await input.afterWrite?.(record, toFrontendRecord(current), tx);
      return record;
    });
  }

  async delete(input: WorkspaceRecordDeleteInput): Promise<boolean> {
    const now = new Date();
    return this.database.withTenantScope(input, async (tx) => {
      const current = await this.getRow(input, tx, true);
      if (!current) return false;
      const rows = await tx.update(workspaceRecords).set({ deletedAt: now, updatedBy: input.actorId, updatedAt: now }).where(and(
        eq(workspaceRecords.id, input.id), eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
      )).returning();
      if (!rows[0]) return false;
      await input.afterWrite?.(toFrontendRecord(current), tx);
      return true;
    });
  }

  async updateMany(input: WorkspaceRecordBulkUpdateInput): Promise<number> {
    if (input.ids.length === 0) return 0;
    const now = new Date();
    return this.database.withTenantScope(input, async (tx) => {
      const rows = await tx.update(workspaceRecords).set({
        data: sql`${workspaceRecords.data} || ${JSON.stringify(input.data)}::jsonb`,
        updatedBy: input.actorId,
        updatedAt: now,
      }).where(and(
        inArray(workspaceRecords.id, input.ids),
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        businessUnitCondition(input.businessUnitIds),
        isNull(workspaceRecords.deletedAt),
      )).returning();
      if (rows.length > 0) await input.afterWrite?.(rows.map(toFrontendRecord), tx);
      return rows.length;
    });
  }

  async deleteMany(input: WorkspaceRecordBulkDeleteInput): Promise<number> {
    if (input.ids.length === 0) return 0;
    const now = new Date();
    return this.database.withTenantScope(input, async (tx) => {
      const rows = await tx.update(workspaceRecords).set({
        deletedAt: now,
        updatedBy: input.actorId,
        updatedAt: now,
      }).where(and(
        inArray(workspaceRecords.id, input.ids),
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        businessUnitCondition(input.businessUnitIds),
        isNull(workspaceRecords.deletedAt),
      )).returning();
      // F1-D3: exclusão lógica (deleted_at); a trilha recebe o registro como estava.
      if (rows.length > 0) await input.afterWrite?.(rows.map(toFrontendRecord), tx);
      return rows.length;
    });
  }

  async listAutomationScopes(): Promise<Array<{ tenantId: string; companyId: string }>> {
    const result = await this.database.getSchedulerClient().execute<{ tenant_id: string; company_id: string }>(sql`
      SELECT tenant_id, company_id
      FROM dz23_private.list_active_automation_scopes()
    `);
    return result.rows.map((row) => ({ tenantId: row.tenant_id, companyId: row.company_id }));
  }

  private async scopedRows(input: WorkspaceRecordListInput): Promise<WorkspaceRecordRow[]> {
    return this.database.withTenantScope(input, async (transaction) => this.client(transaction).select()
      .from(workspaceRecords)
      .where(this.scopeCondition(input))
      .orderBy(desc(workspaceRecords.updatedAt))
      .execute() as Promise<WorkspaceRecordRow[]>);
  }

  private scopeCondition(input: WorkspaceRecordListInput): unknown {
    const recordTypeCondition = input.recordTypes?.length
      ? inArray(sql<string>`${workspaceRecords.data}->>'recordType'`, input.recordTypes)
      : undefined;
    const queryCondition = input.q?.trim()
      ? sql<boolean>`${workspaceRecords.data}::text ILIKE ${`%${escapeLikePattern(input.q.trim())}%`} ESCAPE '\\'`
      : undefined;
    const unitCondition = businessUnitCondition(input.businessUnitIds);
    return and(
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
        recordTypeCondition,
        queryCondition,
        unitCondition,
      );
  }

  private async getRow(
    input: Pick<WorkspaceRecordUpdateInput, 'tenantId' | 'companyId' | 'resource' | 'id'>,
    transaction?: DatabaseTransaction,
    lockForUpdate = false,
  ): Promise<WorkspaceRecordRow | undefined> {
    if (!transaction) {
      return this.database.withTenantScope(input, async (scopedTransaction) => this.getRow(input, scopedTransaction));
    }
    const query = this.client(transaction).select()
      .from(workspaceRecords)
      .where(and(
        eq(workspaceRecords.id, input.id),
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
      ))
      .orderBy(desc(workspaceRecords.updatedAt));
    const rows = await (lockForUpdate ? query.for('update') : query).execute() as WorkspaceRecordRow[];

    return rows[0];
  }

  private client(transaction?: DatabaseTransaction): WorkspaceRecordDrizzleClient {
    return (transaction ?? this.database.getClient()) as unknown as WorkspaceRecordDrizzleClient;
  }
}

function businessUnitCondition(ids: string[] | undefined): SQL | undefined {
  if (ids === undefined) return undefined;
  const unitId = sql<string>`${workspaceRecords.data}->>'businessUnitId'`;
  return ids.length > 0
    ? or(isNull(unitId), inArray(unitId, ids))
    : isNull(unitId);
}

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function finiteStock(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function toFrontendRecord(row: WorkspaceRecordRow): WorkspaceRecordData {
  return {
    ...(row.data as WorkspaceRecordData),
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function requiredRow<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new Error('WORKSPACE_RECORD_WRITE_FAILED');
  }

  return rows[0];
}
