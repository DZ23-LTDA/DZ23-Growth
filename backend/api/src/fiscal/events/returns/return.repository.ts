/**
 * F4-E4: pedidos de devolução e complementar em `public.fiscal_return_requests` (migração 20261210001310, só-inserção, RLS
 * por empresa) e o equivalente em memória (testes e app de teste sem banco). Roda na transação de quem chama
 * (`withTenantScope`, dz23_app); a leitura do saldo junta `fiscal_documents` (D4) pela origem `devolucao` + id do pedido.
 */

import { sql } from 'drizzle-orm';

import { mirroredPartsOf, mirroredTaxesOf, takenOfSnapshot } from './return-mirror.js';
import { posMirrorSaleId } from '../../../pos/pos-mirror-id.js';
import { LIVE_FISCAL_STATUSES, isLiveFiscalStatus } from '../../issuance/state-machine.js';
import { heldReturnStands } from './live-return.query.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../../database/index.js';
import type { InMemoryFiscalIssuanceBackend } from '../../issuance/in-memory-fiscal-document.repository.js';
import type { FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { TaxCalculationRepository, TaxCalculationTaxLine } from '../../tax-engine/calculation.repository.js';
import type { FiscalReturnBackend, HeldReturnTask, ListedReturnRequest, ReturnDifferenceTask, ReturnHold, ReturnHoldState, ReturnLine, ReturnRequestRepository, ReturnRequestRow,
  ReturnedLine } from './return.types.js';

type OriginalRef = { documentId: string | null; receivedId: string | null };
const sameOriginal = (row: ReturnRequestRow, original: OriginalRef) =>
  (original.documentId !== null && row.originalDocumentId === original.documentId) || (original.receivedId !== null && row.originalReceivedId === original.receivedId);
const sameScope = (row: FiscalScope, scope: FiscalScope) => row.tenantId === scope.tenantId && row.companyId === scope.companyId;
/** As linhas do pedido com os valores que a nota viva dele levou e o que ela copiou da original (R27-JAN). */
function returnedLines(lines: ReturnLine[], items: ReadonlyArray<{ itemId: string; taxes: TaxCalculationTaxLine[] }>): ReturnedLine[] {
  const parts = mirroredPartsOf(items);
  return lines.map((line) => {
    const mirrored = parts.get(line.itemId);
    const item = items.find((entry) => entry.itemId === line.itemId);
    const mirroredTaxes = mirroredTaxesOf(item?.taxes ?? []);
    return { itemId: line.itemId, quantity: line.quantity, ...(item ? { taken: takenOfSnapshot(item) } : {}), ...(mirrored ? { mirrored } : {}), ...(mirroredTaxes.length > 0 ? { mirroredTaxes } : {}) };
  });
}
const clone = <T>(value: T): T => structuredClone(value);

/* ------------------------------------------------------------------------------------------------
 * Memória
 * ---------------------------------------------------------------------------------------------- */

export type InMemoryFiscalReturnBackend = FiscalReturnBackend<unknown> & { readonly memory: { requests(): ReturnRequestRow[]; tasks(): Array<HeldReturnTask | ReturnDifferenceTask>; holds(): ReturnHold[] } };

/** `documents` e `calculations` = os mesmos armazenamentos da emissão (o saldo conta as notas vivas e o que elas copiaram da original). */
export function inMemoryFiscalReturnBackend(documents: InMemoryFiscalIssuanceBackend, calculations?: Pick<TaxCalculationRepository<unknown>, 'get'>): InMemoryFiscalReturnBackend {
  let rows = new Map<string, ReturnRequestRow>();
  let tasks = new Map<string, HeldReturnTask | ReturnDifferenceTask>();
  let holds = new Map<string, ReturnHold & { undone: ReturnHoldState['undone'] }>();
  const documentsOf = (scope: FiscalScope, request: ReturnRequestRow) => documents.memory.documents()
    .filter((doc) => doc.tenantId === scope.tenantId && doc.companyId === scope.companyId && doc.origin.kind === request.kind && doc.origin.id === request.id);
  const stateOf = (scope: FiscalScope, row: ReturnRequestRow): ReturnHoldState | null => {
    const hold = holds.get(row.id);
    if (!hold) return null;
    return { ...clone(hold), waiting: hold.undone === null && !documentsOf(scope, row).some((doc) => doc.status === 'cancelada' || isLiveFiscalStatus(doc.status)) };
  };
  const requests: ReturnRequestRepository<unknown> = {
    async findById(_tx, scope, id) {
      const row = rows.get(id);
      return row && sameScope(row, scope) ? clone(row) : null;
    },
    async findByKey(_tx, scope, keyHash) {
      const row = [...rows.values()].find((item) => sameScope(item, scope) && item.keyHash === keyHash);
      return row ? clone(row) : null;
    },
    async insert(_tx, row) {
      if (rows.has(row.id) || [...rows.values()].some((item) => sameScope(item, row) && item.keyHash === row.keyHash)) return false;
      rows.set(row.id, clone(row));
      return true;
    },
    async openTask(_tx, _scope, _actorId, task) {
      if (tasks.has(task.id)) return false;
      tasks.set(task.id, clone(task));
      return true;
    },
    async closeTask(_tx, _scope, _actorId, taskId) {
      const task = tasks.get(taskId);
      if (task) task.data.status = 'done';
    },
    async lockSales() {
      // Em memória a venda é conferida na leitura da nota original.
      return true;
    },
    async insertHold(_tx, scope, hold) {
      const same = [...holds.values()].some((other) => rows.has(other.requestId) && sameScope(rows.get(other.requestId)!, scope) && other.sameKey === hold.sameKey && other.sequence === hold.sequence);
      if (holds.has(hold.requestId) || same) return false;
      holds.set(hold.requestId, { ...clone(hold), undone: null });
      return true;
    },
    async insertHoldUndo(_tx, _scope, requestId, undone) {
      const hold = holds.get(requestId);
      if (!hold || hold.undone) return false;
      hold.undone = clone(undone);
      return true;
    },
    async findHold(_tx, scope, requestId) {
      const row = rows.get(requestId);
      return row && sameScope(row, scope) ? stateOf(scope, row) : null;
    },
    async hasCancelledNote(_tx, scope, requestId, exceptDocumentId) {
      const row = rows.get(requestId);
      return row !== undefined && documentsOf(scope, row).some((doc) => doc.status === 'cancelada' && doc.id !== exceptDocumentId);
    },
    async originalStatus(_tx, scope, original) {
      // A nota recebida não está neste armazenamento: a fonte dela já conferiu a situação na leitura.
      if (original.documentId === null) return 'autorizada';
      return documents.memory.documents().find((doc) => sameScope(doc, scope) && doc.id === original.documentId)?.status ?? null;
    },
    async lockOriginal() {
      // Em memória não há concorrência entre transações.
    },
    async liveReturnedLines(_tx, scope, original, exceptRequestId) {
      const out: ReturnedLine[] = [];
      for (const row of rows.values()) {
        if (!sameScope(row, scope) || row.kind !== 'devolucao' || !sameOriginal(row, original) || row.id === exceptRequestId) continue;
        const live = documentsOf(scope, row).find((doc) => isLiveFiscalStatus(doc.status));
        if (live) out.push(...returnedLines(row.lines, (await calculations?.get(undefined, scope, live.calculationId))?.result.items ?? []));
        else if (stateOf(scope, row)?.waiting) out.push(...returnedLines(row.lines, []));
      }
      return out;
    },
    async listForOriginal(_tx, scope, original) {
      return [...rows.values()]
        .filter((row) => sameScope(row, scope) && sameOriginal(row, original))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map((row) => ({ ...clone(row), latestDocumentId: documentsOf(scope, row).sort((a, b) => b.attempt - a.attempt)[0]?.id ?? null, hold: stateOf(scope, row) }));
    },
  };
  return {
    requests,
    transaction: async (_scope, work) => {
      const [rowsBefore, holdsBefore, tasksBefore] = [clone(rows), clone(holds), clone(tasks)];
      try {
        return await work(undefined);
      } catch (error) {
        [rows, holds, tasks] = [rowsBefore, holdsBefore, tasksBefore];
        throw error;
      }
    },
    memory: { requests: () => [...rows.values()].map(clone), tasks: () => [...tasks.values()].map(clone), holds: () => [...holds.values()].map(clone) },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

type Executor = { execute(query: SQL): Promise<{ rows: unknown[] }> };

type DbRow = {
  id: string; tenant_id: string; company_id: string; kind: ReturnRequestRow['kind']; source: ReturnRequestRow['source'];
  original_document_id: string | null; original_received_id: string | null; original_access_key: string; establishment_id: string; fact_date: string;
  operation_rule_id: string; owner_user_id: string; original: ReturnRequestRow['original']; lines: ReturnLine[]; complement: ReturnRequestRow['complement'];
  idempotency_key_hash: string; request_hash: string; created_by: string; created_at: string; latest_document_id?: string | null;
  items?: Array<{ itemId: string; taxes: TaxCalculationTaxLine[] }> | null; settled_by_hand_cents: string | number;
};
type HoldRow = { request_id: string; same_key: string; sequence: number; amount_cents: string | number; environment: ReturnHold['environment']; task_id: string; created_by: string; created_at: string;
  undone_reason: string | null; undone_by: string | null; undone_at: string | null; waiting: boolean };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const isoUtc = (at: SQL) => sql`to_char(${at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const SELECT = sql`SELECT r.id::text AS id, r.tenant_id::text AS tenant_id, r.company_id::text AS company_id, r.kind, r.source,
  r.original_document_id::text AS original_document_id, r.original_received_id::text AS original_received_id, r.original_access_key,
  r.establishment_id::text AS establishment_id, r.fact_date::text AS fact_date, r.operation_rule_id::text AS operation_rule_id, r.owner_user_id,
  r.original, r.lines, r.complement, r.settled_by_hand_cents, r.idempotency_key_hash, r.request_hash, r.created_by,
  ${isoUtc(sql`r.created_at`)} AS created_at
  FROM public.fiscal_return_requests AS r`;

const scopeWhere = (scope: FiscalScope) => sql`r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid`;
const originalWhere = (original: OriginalRef) => (original.documentId !== null
  ? sql`r.original_document_id = ${original.documentId}::uuid`
  : sql`r.original_received_id = ${original.receivedId}::uuid`);
const liveStatuses = sql.raw(`ARRAY[${LIVE_FISCAL_STATUSES.map((status) => `'${status}'`).join(', ')}]::text[]`);

function fromRow(row: DbRow): ReturnRequestRow {
  return {
    id: row.id, tenantId: row.tenant_id, companyId: row.company_id, kind: row.kind, source: row.source, originalDocumentId: row.original_document_id,
    originalReceivedId: row.original_received_id, originalAccessKey: row.original_access_key, establishmentId: row.establishment_id, factDate: row.fact_date,
    operationRuleId: row.operation_rule_id, ownerUserId: row.owner_user_id, original: row.original, lines: row.lines, complement: row.complement,
    settledByHandCents: Number(row.settled_by_hand_cents), keyHash: row.idempotency_key_hash, requestHash: row.request_hash, createdBy: row.created_by, createdAt: row.created_at,
  };
}

export class PostgresReturnRequestRepository implements ReturnRequestRepository<DatabaseTransaction> {
  private async rows(tx: DatabaseTransaction, query: SQL): Promise<DbRow[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as DbRow[];
  }

  async findById(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<ReturnRequestRow | null> {
    if (!UUID.test(id)) return null;
    const [row] = await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND r.id = ${id}::uuid`);
    return row ? fromRow(row) : null;
  }

  async findByKey(tx: DatabaseTransaction, scope: FiscalScope, keyHash: string): Promise<ReturnRequestRow | null> {
    const [row] = await this.rows(tx, sql`${SELECT} WHERE ${scopeWhere(scope)} AND r.idempotency_key_hash = ${keyHash}`);
    return row ? fromRow(row) : null;
  }

  async insert(tx: DatabaseTransaction, row: ReturnRequestRow): Promise<boolean> {
    const result = await (tx as unknown as Executor).execute(sql`
      INSERT INTO public.fiscal_return_requests (id, tenant_id, company_id, kind, source, original_document_id, original_received_id, original_access_key,
          establishment_id, fact_date, operation_rule_id, owner_user_id, original, lines, complement, settled_by_hand_cents, idempotency_key_hash, request_hash, created_by, created_at)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.kind}, ${row.source}, ${row.originalDocumentId}::uuid,
          ${row.originalReceivedId}::uuid, ${row.originalAccessKey}, ${row.establishmentId}::uuid, ${row.factDate}::date, ${row.operationRuleId}::uuid,
          ${row.ownerUserId}, ${JSON.stringify(row.original)}::jsonb, ${JSON.stringify(row.lines)}::jsonb,
          ${row.complement === null ? null : JSON.stringify(row.complement)}::jsonb, ${row.settledByHandCents}, ${row.keyHash}, ${row.requestHash}, ${row.createdBy},
          ${row.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING
      RETURNING id`);
    return result.rows.length > 0;
  }

  async openTask(tx: DatabaseTransaction, scope: FiscalScope, actorId: string, task: HeldReturnTask | ReturnDifferenceTask): Promise<boolean> {
    const result = await (tx as unknown as Executor).execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${task.id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks', ${JSON.stringify(task.data)}::jsonb, ${actorId}, ${actorId}, now(), now())
      ON CONFLICT (id) DO NOTHING RETURNING id`);
    return result.rows.length > 0;
  }

  async closeTask(tx: DatabaseTransaction, scope: FiscalScope, actorId: string, taskId: string): Promise<void> {
    await (tx as unknown as Executor).execute(sql`UPDATE public.workspace_records SET data = data || '{"status":"done"}'::jsonb, updated_at = now(), updated_by = ${actorId}
      WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${taskId}::uuid AND resource = 'tasks' AND deleted_at IS NULL AND data ->> 'status' <> 'done'`);
  }

  async lockSales(tx: DatabaseTransaction, scope: FiscalScope, original: { documentId: string; itemIds: string[] }): Promise<boolean> {
    const executor = tx as unknown as Executor;
    const { rows } = await executor.execute(sql`SELECT d.origin_kind AS kind, d.origin_id AS id FROM public.fiscal_documents AS d
      WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${original.documentId}::uuid`);
    const origin = rows[0] as { kind: string; id: string } | undefined;
    const known = origin?.kind === 'pdv' ? [posMirrorSaleId(scope, origin.id)] : origin?.kind === 'venda' ? [origin.id] : [];
    const uuids = (values: string[]) => sql`${`{${values.filter((value) => UUID.test(value)).join(',')}}`}::uuid[]`;
    // A mesma linha que o cancelamento da venda trava; na ordem do id, como as outras travas de venda.
    const sales = await executor.execute(sql`SELECT s.status FROM public.sales_documents AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId}
        AND (s.id = ANY(${uuids(known)})
          OR s.id IN (SELECT i.document_id FROM public.sales_document_items AS i WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ANY(${uuids(original.itemIds)}))
          OR s.id IN (SELECT o.sales_document_id FROM public.fiscal_document_origins AS o
                       WHERE o.tenant_id = ${scope.tenantId}::uuid AND o.company_id = ${scope.companyId}::uuid AND o.fiscal_document_id = ${original.documentId}::uuid))
      ORDER BY s.id FOR UPDATE`);
    return (sales.rows as Array<{ status: string }>).every((sale) => sale.status !== 'cancelada');
  }

  async insertHold(tx: DatabaseTransaction, scope: FiscalScope, hold: ReturnHold): Promise<boolean> {
    const result = await (tx as unknown as Executor).execute(sql`
      INSERT INTO public.fiscal_return_holds (request_id, event, tenant_id, company_id, same_key, sequence, amount_cents, environment, task_id, created_by, created_at)
      VALUES (${hold.requestId}::uuid, 'guardada', ${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${hold.sameKey}, ${hold.sequence}, ${hold.amountCents}, ${hold.environment},
          ${hold.taskId}::uuid, ${hold.createdBy}, ${hold.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING request_id`);
    return result.rows.length > 0;
  }

  async insertHoldUndo(tx: DatabaseTransaction, scope: FiscalScope, requestId: string, undone: NonNullable<ReturnHoldState['undone']>): Promise<boolean> {
    const result = await (tx as unknown as Executor).execute(sql`
      INSERT INTO public.fiscal_return_holds (request_id, event, tenant_id, company_id, held_event, reason, created_by, created_at)
      VALUES (${requestId}::uuid, 'desfeita', ${scope.tenantId}::uuid, ${scope.companyId}::uuid, 'guardada', ${undone.reason}, ${undone.by}, ${undone.at}::timestamptz)
      ON CONFLICT DO NOTHING RETURNING request_id`);
    return result.rows.length > 0;
  }

  async findHold(tx: DatabaseTransaction, scope: FiscalScope, requestId: string): Promise<ReturnHoldState | null> {
    if (!UUID.test(requestId)) return null;
    return (await this.holds(tx, scope, sql`r.id = ${requestId}::uuid`)).get(requestId.toLowerCase()) ?? null;
  }

  private async holds(tx: DatabaseTransaction, scope: FiscalScope, which: SQL): Promise<Map<string, ReturnHoldState>> {
    const { rows } = await (tx as unknown as Executor).execute(sql`SELECT h.request_id::text AS request_id, h.same_key, h.sequence, h.amount_cents, h.environment, h.task_id::text AS task_id,
        h.created_by, ${isoUtc(sql`h.created_at`)} AS created_at, u.reason AS undone_reason, u.created_by AS undone_by, ${isoUtc(sql`u.created_at`)} AS undone_at,
        ${heldReturnStands} AND NOT EXISTS (SELECT 1 FROM public.fiscal_documents AS d WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.model_version = 2
          AND d.origin_kind = 'devolucao' AND d.origin_id = r.id::text AND d.canonical_status = ANY (${liveStatuses})) AS waiting
      FROM public.fiscal_return_requests AS r
      JOIN public.fiscal_return_holds AS h ON h.tenant_id = r.tenant_id AND h.company_id = r.company_id AND h.request_id = r.id AND h.event = 'guardada'
      LEFT JOIN public.fiscal_return_holds AS u ON u.tenant_id = r.tenant_id AND u.company_id = r.company_id AND u.request_id = r.id AND u.event = 'desfeita'
      WHERE ${scopeWhere(scope)} AND ${which}`);
    return new Map((rows as HoldRow[]).map((row) => [row.request_id, {
      requestId: row.request_id, sameKey: row.same_key, sequence: row.sequence, amountCents: Number(row.amount_cents), environment: row.environment, taskId: row.task_id,
      createdBy: row.created_by, createdAt: row.created_at, waiting: row.waiting,
      undone: row.undone_at === null ? null : { reason: row.undone_reason!, by: row.undone_by!, at: row.undone_at },
    }]));
  }

  async hasCancelledNote(tx: DatabaseTransaction, scope: FiscalScope, requestId: string, exceptDocumentId: string): Promise<boolean> {
    const { rows } = await (tx as unknown as Executor).execute(sql`SELECT 1 FROM public.fiscal_documents AS d WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
      AND d.model_version = 2 AND d.origin_kind = 'devolucao' AND d.origin_id = ${requestId.toLowerCase()} AND d.canonical_status = 'cancelada' AND d.id <> ${exceptDocumentId}::uuid LIMIT 1`);
    return rows.length > 0;
  }

  async originalStatus(tx: DatabaseTransaction, scope: FiscalScope, original: OriginalRef): Promise<string | null> {
    const result = await (tx as unknown as Executor).execute(original.documentId !== null
      ? sql`SELECT d.canonical_status AS status FROM public.fiscal_documents AS d
          WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${original.documentId}::uuid FOR SHARE`
      : sql`SELECT r.provider_status AS status FROM public.fiscal_received_documents AS r
          WHERE r.tenant_id = ${scope.tenantId}::uuid AND r.company_id = ${scope.companyId}::uuid AND r.id = ${original.receivedId}::uuid FOR SHARE`);
    return (result.rows as Array<{ status: string }>)[0]?.status ?? null;
  }

  async lockOriginal(tx: DatabaseTransaction, scope: FiscalScope, original: OriginalRef): Promise<void> {
    const key = `dz23:fiscal-return:${scope.tenantId}:${scope.companyId}:${original.documentId ?? original.receivedId ?? ''}`;
    await (tx as unknown as Executor).execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`);
  }

  async liveReturnedLines(tx: DatabaseTransaction, scope: FiscalScope, original: OriginalRef, exceptRequestId: string | null): Promise<ReturnedLine[]> {
    const rows = await this.rows(tx, sql`SELECT r.lines, live.items FROM public.fiscal_return_requests AS r
      LEFT JOIN LATERAL (SELECT d.id, c.result -> 'items' AS items FROM public.fiscal_documents AS d
          LEFT JOIN public.fiscal_tax_calculations AS c ON c.id = d.calculation_id AND c.tenant_id = d.tenant_id::text AND c.company_id = d.company_id::text
         WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.model_version = 2 AND d.origin_kind = 'devolucao'
           AND d.origin_id = r.id::text AND d.canonical_status = ANY (${liveStatuses}) ORDER BY d.attempt DESC LIMIT 1) AS live ON true
      WHERE ${scopeWhere(scope)} AND r.kind = 'devolucao' AND ${originalWhere(original)} AND (live.id IS NOT NULL OR ${heldReturnStands})
        AND (${exceptRequestId}::uuid IS NULL OR r.id <> ${exceptRequestId}::uuid)`);
    return rows.flatMap((row) => returnedLines(row.lines, row.items ?? []));
  }

  async listForOriginal(tx: DatabaseTransaction, scope: FiscalScope, original: OriginalRef): Promise<ListedReturnRequest[]> {
    const rows = await this.rows(tx, sql`SELECT q.*, (SELECT d.id::text FROM public.fiscal_documents AS d
        WHERE d.tenant_id = q.tenant_id::uuid AND d.company_id = q.company_id::uuid AND d.model_version = 2 AND d.origin_kind = q.kind AND d.origin_id = q.id
        ORDER BY d.attempt DESC LIMIT 1) AS latest_document_id
      FROM (${SELECT} WHERE ${scopeWhere(scope)} AND ${originalWhere(original)}) AS q ORDER BY q.created_at, q.id`);
    const holds = await this.holds(tx, scope, originalWhere(original));
    return rows.map((row) => ({ ...fromRow(row), latestDocumentId: row.latest_document_id ?? null, hold: holds.get(row.id) ?? null }));
  }
}

export function postgresFiscalReturnBackend(database: DatabaseService): FiscalReturnBackend<DatabaseTransaction> {
  return { requests: new PostgresReturnRequestRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}
