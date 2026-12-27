import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { previousOwnerRecordSql } from '../omnichannel/previous-owner.js';
import { COMPANY_LAYOUT_TYPE, PERSONAL_LAYOUT_TYPE, companyLayoutWithOnboarding, companyLayoutWithoutOwner, layoutForPerson, personalLayoutData, personalLayoutExport } from './personal-layout.js';
import { workspaceRecords } from './workspace-records.schema.js';
import type { StoredLayout, WorkspaceLayout } from './personal-layout.js';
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

type LayoutScope = { tenantId: string; companyId: string; userId: string };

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
        notPersonalLayout(),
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
        notPersonalLayout(),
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
      // FIX-O10B (B-01): o estoque inicial de `products` saiu daqui. `products` foi para o catálogo na F2
      // (410 nas rotas e o gatilho trg_workspace_records_moved_resources recusa o INSERT acima), e
      // movimento de estoque só nasce pelo razão (inventory/ledger) — varredura em
      // backend/tests/stock-ledger-single-writer-sweep.test.ts.
      const record = toFrontendRecord(row);
      // F1-D3: auditoria na mesma transação; erro aqui desfaz o cadastro.
      await input.afterWrite?.(record, tx);
      return record;
    });
  }

  async update(input: WorkspaceRecordUpdateInput): Promise<WorkspaceRecordData | undefined> {
    const now = new Date();
    return this.database.withTenantScope(input, async (tx) => {
      await input.beforeWrite?.(tx);
      const current = await this.getRow(input, tx, true);
      if (!current) return undefined;
      const data = { ...(current.data as WorkspaceRecordData), ...input.data };
      const rows = await tx.update(workspaceRecords).set({ data, updatedBy: input.actorId, updatedAt: now }).where(and(
        eq(workspaceRecords.id, input.id), eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
        notPersonalLayout(),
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
      await input.beforeWrite?.(tx);
      const current = await this.getRow(input, tx, true);
      if (!current) return false;
      const rows = await tx.update(workspaceRecords).set({ deletedAt: now, updatedBy: input.actorId, updatedAt: now }).where(and(
        eq(workspaceRecords.id, input.id), eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
        notPersonalLayout(),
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
        notPersonalLayout(),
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
        notPersonalLayout(),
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

  /** Favoritos, recentes e preferências desta pessoa nesta empresa (personal-layout.ts). */
  async readLayout(input: LayoutScope): Promise<WorkspaceLayout> {
    return this.database.withTenantScope(input, async (tx) => {
      const { personal, company } = await layoutRows(tx, input);
      return layoutForPerson(input.userId, personal, company);
    });
  }

  /**
   * Grava só o registro desta pessoa. canWriteCompany: quem grava dados da empresa também muda o cadastro inicial (initialOnboarding);
   * para os demais essa parte é ignorada. A trava é da empresa: duas telas gravando juntas não criam dois registros nem perdem o cadastro inicial.
   */
  async saveLayout(input: LayoutScope & { patch: Partial<WorkspaceLayout>; canWriteCompany: boolean }): Promise<WorkspaceLayout> {
    return this.database.withTenantScope(input, async (tx) => {
      await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${layoutLock(input)}, 0))`);
      const { personal, company } = await layoutRows(tx, input);
      const current = layoutForPerson(input.userId, personal, company);
      await this.writeLayout(tx, input, personal?.id, personalLayoutData(input.userId, current, input.patch));
      const companyData = input.canWriteCompany ? companyLayoutWithOnboarding(company, input.patch) : undefined;
      if (companyData) await this.writeLayout(tx, input, company?.id, companyData);
      const saved = await layoutRows(tx, input);
      return layoutForPerson(input.userId, saved.personal, saved.company);
    });
  }

  /** LGPD: os atalhos guardados desta pessoa nesta empresa, para a exportação dos dados dela. */
  async exportLayout(input: LayoutScope): Promise<WorkspaceLayout | undefined> {
    return this.database.withTenantScope(input, async (tx) => {
      const { personal, company } = await layoutRows(tx, input);
      return personalLayoutExport(input.userId, personal, company);
    });
  }

  private async writeLayout(tx: DatabaseTransaction, input: LayoutScope, id: string | undefined, data: WorkspaceRecordData): Promise<void> {
    const now = new Date();
    if (id === undefined) {
      await tx.insert(workspaceRecords).values({
        id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId, resource: 'modules', data, createdBy: input.userId, updatedBy: input.userId, createdAt: now, updatedAt: now,
      }).returning();
      return;
    }
    await tx.update(workspaceRecords).set({ data, updatedBy: input.userId, updatedAt: now }).where(and(
      eq(workspaceRecords.id, id), eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, 'modules'),
    )).returning();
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
    const fieldConditions = Object.entries(input.fields ?? {})
      .map(([field, value]) => sql<boolean>`${workspaceRecords.data}->>${field}::text = ${value}`);
    const unitCondition = businessUnitCondition(input.businessUnitIds);
    return and(
        eq(workspaceRecords.tenantId, input.tenantId),
        eq(workspaceRecords.companyId, input.companyId),
        eq(workspaceRecords.resource, input.resource),
        isNull(workspaceRecords.deletedAt),
        notPersonalLayout(),
        recordTypeCondition,
        queryCondition,
        ...fieldConditions,
        input.currentOwnerOnly ? sql<boolean>`NOT ${previousOwnerRecordSql(sql`${workspaceRecords.data}`)}` : undefined,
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
        notPersonalLayout(),
      ))
      .orderBy(desc(workspaceRecords.updatedAt));
    const rows = await (lockForUpdate ? query.for('update') : query).execute() as WorkspaceRecordRow[];

    return rows[0];
  }

  private client(transaction?: DatabaseTransaction): WorkspaceRecordDrizzleClient {
    return (transaction ?? this.database.getClient()) as unknown as WorkspaceRecordDrizzleClient;
  }
}

async function layoutRows(tx: DatabaseTransaction, input: LayoutScope): Promise<{ personal?: StoredLayout & { id: string }; company?: StoredLayout & { id: string } }> {
  const rows = await (tx as unknown as WorkspaceRecordDrizzleClient).select().from(workspaceRecords).where(and(
    eq(workspaceRecords.tenantId, input.tenantId),
    eq(workspaceRecords.companyId, input.companyId),
    eq(workspaceRecords.resource, 'modules'),
    isNull(workspaceRecords.deletedAt),
    or(
      eq(sql<string>`${workspaceRecords.data}->>'recordType'`, COMPANY_LAYOUT_TYPE),
      // Autor conferido: um registro criado por outra pessoa em nome desta não vale.
      and(eq(sql<string>`${workspaceRecords.data}->>'recordType'`, PERSONAL_LAYOUT_TYPE), eq(sql<string>`${workspaceRecords.data}->>'userId'`, input.userId), eq(workspaceRecords.createdBy, input.userId)),
    ),
  )).orderBy(desc(workspaceRecords.updatedAt)).execute() as WorkspaceRecordRow[];
  const stored = (type: string) => {
    const row = rows.find((item) => (item.data as WorkspaceRecordData).recordType === type);
    return row ? { id: row.id, data: row.data as WorkspaceRecordData, createdBy: row.createdBy ?? null, updatedBy: row.updatedBy ?? null } : undefined;
  };
  const personal = stored(PERSONAL_LAYOUT_TYPE);
  const company = stored(COMPANY_LAYOUT_TYPE);
  return { ...(personal ? { personal } : {}), ...(company ? { company } : {}) };
}

/**
 * LGPD: a pessoa saiu da empresa. Na transação que muda o vínculo, os atalhos dela são apagados de verdade: fica só a casca do registro
 * (sem conteúdo e sem de quem era), para a linha do tempo da empresa continuar sabendo que aquilo era menu de alguém e não mostrar.
 */
export async function eraseLayoutOfPerson(tx: DatabaseTransaction, input: LayoutScope): Promise<void> {
  await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${layoutLock(input)}, 0))`);
  const now = new Date();
  await tx.update(workspaceRecords).set({ data: { recordType: PERSONAL_LAYOUT_TYPE }, createdBy: null, updatedBy: null, updatedAt: now, deletedAt: now }).where(and(
    eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId), eq(workspaceRecords.resource, 'modules'),
    eq(sql<string>`${workspaceRecords.data}->>'recordType'`, PERSONAL_LAYOUT_TYPE), eq(sql<string>`${workspaceRecords.data}->>'userId'`, input.userId),
  ));
  const { company } = await layoutRows(tx, input);
  const cleaned = companyLayoutWithoutOwner(input.userId, company);
  if (company && cleaned) await tx.update(workspaceRecords).set({ data: cleaned, updatedAt: now }).where(and(eq(workspaceRecords.id, company.id), eq(workspaceRecords.tenantId, input.tenantId), eq(workspaceRecords.companyId, input.companyId)));
}

const layoutLock = (input: LayoutScope): string => `dz23:workspace_layout:${input.tenantId}:${input.companyId}`;

/** O registro de atalhos de uma pessoa não é registro da empresa: nenhuma rota de registros o lista, lê, muda ou apaga (J2-D3). */
function notPersonalLayout(): SQL {
  return sql`${workspaceRecords.data}->>'recordType' IS DISTINCT FROM ${PERSONAL_LAYOUT_TYPE}`;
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
