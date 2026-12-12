import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { IMPORT_ROW_STATUSES } from './import.types.js';

import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type {
  ColumnMapEntry,
  ImportBatch,
  ImportBatchPatch,
  ImportCommitResult,
  ImportRepository,
  ImportRow,
  ImportRowStatus,
  ImportRowUpdate,
  ImportRowsQuery,
  ImportScope,
  ImportSource,
  ImportTarget,
  ImportUndoResult,
  NewImportBatch,
  RowError,
} from './import.types.js';

/**
 * F2-E1: lotes e linhas da importação — Postgres (RLS por empresa, transação de quem escreve) e
 * memória (app de teste, mesmo contrato: isolamento por empresa, transações em série com desfazer).
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const INSERT_CHUNK = 500;

function emptyCounts(): Record<ImportRowStatus, number> {
  return Object.fromEntries(IMPORT_ROW_STATUSES.map((status) => [status, 0])) as Record<ImportRowStatus, number>;
}

/* ------------------------------------------------------------------------------------------------
 * Memória
 * ---------------------------------------------------------------------------------------------- */

type StoredBatch = { scopeKey: string; batch: ImportBatch };

const scopeKey = (scope: ImportScope) => JSON.stringify([scope.tenantId, scope.companyId]);

export class InMemoryImportRepository implements ImportRepository<unknown> {
  private batches = new Map<string, StoredBatch>();
  private rows = new Map<string, Map<number, ImportRow>>();
  private queue: Promise<unknown> = Promise.resolve();
  private clock = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Em série; a que falhar desfaz tudo o que gravou (como o ROLLBACK). */
  transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const batches = structuredClone(this.batches);
      const rows = structuredClone(this.rows);
      try {
        return await work({});
      } catch (error) {
        this.batches = batches;
        this.rows = rows;
        throw error;
      }
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  snapshot(): { batches: ImportBatch[]; rows: ImportRow[] } {
    return {
      batches: [...this.batches.values()].map((stored) => structuredClone(stored.batch)),
      rows: [...this.rows.values()].flatMap((map) => [...map.values()].map((row) => structuredClone(row))),
    };
  }

  private timestamp(): string {
    this.clock = Math.max(this.clock + 1, this.now());
    return new Date(this.clock).toISOString();
  }

  private stored(scope: ImportScope, id: string): StoredBatch | null {
    const stored = this.batches.get(id);
    return stored && stored.scopeKey === scopeKey(scope) ? stored : null;
  }

  async insertBatch(_tx: unknown, scope: ImportScope, batch: NewImportBatch, actorId: string): Promise<ImportBatch> {
    const id = batch.id ?? randomUUID();
    const at = this.timestamp();
    const created: ImportBatch = {
      ...structuredClone(batch),
      id,
      status: 'previa',
      createdCount: 0,
      updatedCount: 0,
      duplicateMode: null,
      commitKey: null,
      commitResult: null,
      undoResult: null,
      createdBy: actorId,
      createdAt: at,
      updatedAt: at,
    };
    this.batches.set(id, { scopeKey: scopeKey(scope), batch: created });
    this.rows.set(id, new Map());
    return structuredClone(created);
  }

  async insertRows(_tx: unknown, scope: ImportScope, batchId: string, rows: readonly ImportRow[]): Promise<void> {
    if (!this.stored(scope, batchId)) throw new Error('IMPORT_BATCH_SCOPE');
    const map = this.rows.get(batchId)!;
    for (const row of rows) {
      if (map.has(row.rowNumber)) throw new Error('IMPORT_ROW_DUPLICATE');
      map.set(row.rowNumber, structuredClone(row));
    }
  }

  async getBatch(scope: ImportScope, id: string): Promise<ImportBatch | null> {
    const stored = this.stored(scope, id);
    return stored ? structuredClone(stored.batch) : null;
  }

  async lockBatch(_tx: unknown, scope: ImportScope, id: string): Promise<ImportBatch | null> {
    return this.getBatch(scope, id);
  }

  async updateBatch(_tx: unknown, scope: ImportScope, id: string, patch: ImportBatchPatch): Promise<ImportBatch> {
    const stored = this.stored(scope, id);
    if (!stored) throw new Error('IMPORT_BATCH_SCOPE');
    stored.batch = { ...stored.batch, ...structuredClone(patch), updatedAt: this.timestamp() };
    return structuredClone(stored.batch);
  }

  async listRows(scope: ImportScope, batchId: string, query: ImportRowsQuery): Promise<{ items: ImportRow[]; total: number }> {
    if (!this.stored(scope, batchId)) return { items: [], total: 0 };
    const all = [...this.rows.get(batchId)!.values()]
      .filter((row) => !query.statuses || query.statuses.includes(row.status))
      .sort((left, right) => left.rowNumber - right.rowNumber);
    const offset = (query.page - 1) * query.pageSize;
    return { items: all.slice(offset, offset + query.pageSize).map((row) => structuredClone(row)), total: all.length };
  }

  async updateRows(_tx: unknown, scope: ImportScope, batchId: string, updates: readonly ImportRowUpdate[]): Promise<void> {
    if (!this.stored(scope, batchId)) throw new Error('IMPORT_BATCH_SCOPE');
    const map = this.rows.get(batchId)!;
    for (const update of updates) {
      const row = map.get(update.rowNumber);
      if (!row) throw new Error('IMPORT_ROW_NOT_FOUND');
      map.set(update.rowNumber, { ...row, ...structuredClone(update) });
    }
  }

  async countRows(scope: ImportScope, batchId: string): Promise<Record<ImportRowStatus, number>> {
    const counts = emptyCounts();
    if (!this.stored(scope, batchId)) return counts;
    for (const row of this.rows.get(batchId)!.values()) counts[row.status] += 1;
    return counts;
  }
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type BatchRow = {
  id: string;
  target: ImportTarget;
  source: ImportSource;
  status: ImportBatch['status'];
  file_name: string;
  file_sha256: string;
  total: number;
  valid: number;
  invalid: number;
  duplicates: number;
  created_count: number;
  updated_count: number;
  column_map: ColumnMapEntry[];
  duplicate_mode: ImportBatch['duplicateMode'];
  commit_key: string | null;
  commit_result: ImportCommitResult | null;
  undo_result: ImportUndoResult | null;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
};

type RowRow = {
  row_number: number;
  status: ImportRowStatus;
  errors: RowError[];
  raw: string[];
  formula_columns: number[] | string | null;
  normalized: Record<string, unknown> | null;
  record_id: string | null;
};

const BATCH_COLUMNS = sql.raw(`id::text AS id, target, source, status, file_name, file_sha256, total, valid, invalid, duplicates,
  created_count, updated_count, column_map, duplicate_mode, commit_key, commit_result, undo_result, created_by, created_at, updated_at`);

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toBatch(row: BatchRow): ImportBatch {
  return {
    id: row.id,
    target: row.target,
    source: row.source,
    status: row.status,
    fileName: row.file_name,
    fileSha256: row.file_sha256,
    counts: { total: Number(row.total), valid: Number(row.valid), invalid: Number(row.invalid), duplicates: Number(row.duplicates) },
    createdCount: Number(row.created_count),
    updatedCount: Number(row.updated_count),
    columnMap: row.column_map ?? [],
    duplicateMode: row.duplicate_mode,
    commitKey: row.commit_key,
    commitResult: row.commit_result,
    undoResult: row.undo_result,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function parseIntArray(value: number[] | string | null): number[] {
  if (Array.isArray(value)) return value.map(Number);
  if (typeof value === 'string') return value.replace(/^\{|\}$/gu, '').split(',').filter(Boolean).map(Number);
  return [];
}

function toRow(row: RowRow): ImportRow {
  return {
    rowNumber: Number(row.row_number),
    status: row.status,
    errors: row.errors ?? [],
    raw: row.raw ?? [],
    formulaColumns: parseIntArray(row.formula_columns),
    normalized: row.normalized,
    recordId: row.record_id,
  };
}

const json = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

function intArray(values: readonly number[]): string {
  return `{${values.map((value) => Math.trunc(value)).join(',')}}`;
}

export class DrizzleImportRepository implements ImportRepository<DatabaseTransaction> {
  businessTimeZone(tx: DatabaseTransaction, scope: ImportScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  constructor(private readonly database: DatabaseService) {}

  async insertBatch(tx: DatabaseTransaction, scope: ImportScope, batch: NewImportBatch, actorId: string): Promise<ImportBatch> {
    const result = await tx.execute(sql`
      INSERT INTO public.data_import_batches (
        id, tenant_id, company_id, target, source, status, file_name, file_sha256, total, valid, invalid, duplicates,
        column_map, created_by, updated_by
      ) VALUES (
        COALESCE(${batch.id ?? null}::uuid, pg_catalog.gen_random_uuid()), ${scope.tenantId}, ${scope.companyId}, ${batch.target}, ${batch.source}, 'previa',
        ${batch.fileName}, ${batch.fileSha256}, ${batch.counts.total}, ${batch.counts.valid}, ${batch.counts.invalid}, ${batch.counts.duplicates},
        ${json(batch.columnMap)}::jsonb, ${actorId}, ${actorId}
      )
      RETURNING ${BATCH_COLUMNS}
    `);
    return toBatch(result.rows[0] as BatchRow);
  }

  async insertRows(tx: DatabaseTransaction, scope: ImportScope, batchId: string, rows: readonly ImportRow[], actorId: string): Promise<void> {
    for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
      const values = sql.join(rows.slice(start, start + INSERT_CHUNK).map((row) => sql`(
        ${scope.tenantId}, ${scope.companyId}, ${batchId}::uuid, ${row.rowNumber}, ${row.status}, ${json(row.errors)}::jsonb, ${json(row.raw)}::jsonb,
        ${intArray(row.formulaColumns)}::integer[], ${json(row.normalized)}::jsonb, ${row.recordId}::uuid, ${actorId}, ${actorId}
      )`), sql`, `);
      await tx.execute(sql`
        INSERT INTO public.data_import_rows (
          tenant_id, company_id, batch_id, row_number, status, errors, raw, formula_columns, normalized, record_id, created_by, updated_by
        ) VALUES ${values}
      `);
    }
  }

  async getBatch(scope: ImportScope, id: string): Promise<ImportBatch | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const result = await this.database.withTenantScope(scope, (tx) => tx.execute(sql`
      SELECT ${BATCH_COLUMNS} FROM public.data_import_batches
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
    `));
    const row = result.rows[0] as BatchRow | undefined;
    return row ? toBatch(row) : null;
  }

  async lockBatch(tx: DatabaseTransaction, scope: ImportScope, id: string): Promise<ImportBatch | null> {
    if (!UUID_PATTERN.test(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${BATCH_COLUMNS} FROM public.data_import_batches
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
       FOR UPDATE
    `);
    const row = result.rows[0] as BatchRow | undefined;
    return row ? toBatch(row) : null;
  }

  async updateBatch(tx: DatabaseTransaction, scope: ImportScope, id: string, patch: ImportBatchPatch, actorId: string): Promise<ImportBatch> {
    const sets = [sql`updated_at = pg_catalog.now()`, sql`updated_by = ${actorId}`];
    if (patch.status !== undefined) sets.push(sql`status = ${patch.status}`);
    if (patch.counts !== undefined) {
      sets.push(sql`total = ${patch.counts.total}`, sql`valid = ${patch.counts.valid}`, sql`invalid = ${patch.counts.invalid}`, sql`duplicates = ${patch.counts.duplicates}`);
    }
    if (patch.createdCount !== undefined) sets.push(sql`created_count = ${patch.createdCount}`);
    if (patch.updatedCount !== undefined) sets.push(sql`updated_count = ${patch.updatedCount}`);
    if (patch.columnMap !== undefined) sets.push(sql`column_map = ${json(patch.columnMap)}::jsonb`);
    if (patch.duplicateMode !== undefined) sets.push(sql`duplicate_mode = ${patch.duplicateMode}`);
    if (patch.commitKey !== undefined) sets.push(sql`commit_key = ${patch.commitKey}`);
    if (patch.commitResult !== undefined) sets.push(sql`commit_result = ${json(patch.commitResult)}::jsonb`);
    if (patch.undoResult !== undefined) sets.push(sql`undo_result = ${json(patch.undoResult)}::jsonb`);
    const result = await tx.execute(sql`
      UPDATE public.data_import_batches SET ${sql.join(sets, sql`, `)}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND deleted_at IS NULL
       RETURNING ${BATCH_COLUMNS}
    `);
    const row = result.rows[0] as BatchRow | undefined;
    if (!row) throw new Error('IMPORT_BATCH_SCOPE');
    return toBatch(row);
  }

  async listRows(scope: ImportScope, batchId: string, query: ImportRowsQuery): Promise<{ items: ImportRow[]; total: number }> {
    if (!UUID_PATTERN.test(batchId)) return { items: [], total: 0 };
    const statuses = query.statuses && query.statuses.length > 0 ? sql`AND status IN (${sql.join(query.statuses.map((status) => sql`${status}`), sql`, `)})` : sql``;
    const offset = (query.page - 1) * query.pageSize;
    return this.database.withTenantScope(scope, async (tx) => {
      const items = await tx.execute(sql`
        SELECT row_number, status, errors, raw, formula_columns, normalized, record_id::text AS record_id
          FROM public.data_import_rows
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND batch_id = ${batchId}::uuid AND deleted_at IS NULL ${statuses}
         ORDER BY row_number
         LIMIT ${query.pageSize} OFFSET ${offset}
      `);
      const total = await tx.execute(sql`
        SELECT pg_catalog.count(*)::integer AS total FROM public.data_import_rows
         WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND batch_id = ${batchId}::uuid AND deleted_at IS NULL ${statuses}
      `);
      return { items: (items.rows as RowRow[]).map(toRow), total: Number((total.rows[0] as { total: number }).total) };
    });
  }

  async updateRows(tx: DatabaseTransaction, scope: ImportScope, batchId: string, updates: readonly ImportRowUpdate[], actorId: string): Promise<void> {
    for (let start = 0; start < updates.length; start += INSERT_CHUNK) {
      const values = sql.join(updates.slice(start, start + INSERT_CHUNK).map((update) => sql`(
        ${update.rowNumber}::integer, ${update.status}::text, ${json(update.errors)}::jsonb, ${json(update.normalized)}::jsonb, ${update.recordId}::uuid
      )`), sql`, `);
      await tx.execute(sql`
        UPDATE public.data_import_rows AS r
           SET status = v.status, errors = v.errors, normalized = v.normalized, record_id = v.record_id,
               updated_at = pg_catalog.now(), updated_by = ${actorId}
          FROM (VALUES ${values}) AS v(row_number, status, errors, normalized, record_id)
         WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.batch_id = ${batchId}::uuid
           AND r.row_number = v.row_number AND r.deleted_at IS NULL
      `);
    }
  }

  async countRows(scope: ImportScope, batchId: string): Promise<Record<ImportRowStatus, number>> {
    const counts = emptyCounts();
    if (!UUID_PATTERN.test(batchId)) return counts;
    const result = await this.database.withTenantScope(scope, (tx) => tx.execute(sql`
      SELECT status, pg_catalog.count(*)::integer AS total FROM public.data_import_rows
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND batch_id = ${batchId}::uuid AND deleted_at IS NULL
       GROUP BY status
    `));
    for (const row of result.rows as Array<{ status: ImportRowStatus; total: number }>) counts[row.status] = Number(row.total);
    return counts;
  }
}
