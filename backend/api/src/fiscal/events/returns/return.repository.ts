/**
 * F4-E4: pedidos de devolução e complementar em `public.fiscal_return_requests` (migração 20261210001310, só-inserção, RLS
 * por empresa) e o equivalente em memória (testes e app de teste sem banco). Roda na transação de quem chama
 * (`withTenantScope`, dz23_app); a leitura do saldo junta `fiscal_documents` (D4) pela origem `devolucao` + id do pedido.
 */

import { sql } from 'drizzle-orm';

import { mirroredPartsOf, mirroredTaxesOf, takenOfSnapshot } from './return-mirror.js';
import { LIVE_FISCAL_STATUSES, isLiveFiscalStatus } from '../../issuance/state-machine.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseService, DatabaseTransaction } from '../../../database/index.js';
import type { InMemoryFiscalIssuanceBackend } from '../../issuance/in-memory-fiscal-document.repository.js';
import type { FiscalScope } from '../../issuance/fiscal-document.types.js';
import type { TaxCalculationRepository, TaxCalculationTaxLine } from '../../tax-engine/calculation.repository.js';
import type { FiscalReturnBackend, HeldReturnTask, ReturnLine, ReturnRequestRepository, ReturnRequestRow, ReturnedLine } from './return.types.js';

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

export type InMemoryFiscalReturnBackend = FiscalReturnBackend<unknown> & { readonly memory: { requests(): ReturnRequestRow[]; held(): HeldReturnTask[] } };

/** `documents` e `calculations` = os mesmos armazenamentos da emissão (o saldo conta as notas vivas e o que elas copiaram da original). */
export function inMemoryFiscalReturnBackend(documents: InMemoryFiscalIssuanceBackend, calculations?: Pick<TaxCalculationRepository<unknown>, 'get'>): InMemoryFiscalReturnBackend {
  let rows = new Map<string, ReturnRequestRow>();
  const held = new Map<string, HeldReturnTask>();
  const documentsOf = (scope: FiscalScope, request: ReturnRequestRow) => documents.memory.documents()
    .filter((doc) => doc.tenantId === scope.tenantId && doc.companyId === scope.companyId && doc.origin.kind === request.kind && doc.origin.id === request.id);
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
    async hold(_tx, _scope, _actorId, task) {
      if (held.has(task.id)) return false;
      held.set(task.id, clone(task));
      return true;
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
      }
      return out;
    },
    async listForOriginal(_tx, scope, original) {
      return [...rows.values()]
        .filter((row) => sameScope(row, scope) && sameOriginal(row, original))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .map((row) => ({ ...clone(row), latestDocumentId: documentsOf(scope, row).sort((a, b) => b.attempt - a.attempt)[0]?.id ?? null }));
    },
  };
  return {
    requests,
    transaction: async (_scope, work) => {
      const snapshot = clone(rows);
      try {
        return await work(undefined);
      } catch (error) {
        rows = snapshot;
        throw error;
      }
    },
    memory: { requests: () => [...rows.values()].map(clone), held: () => [...held.values()].map(clone) },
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
  items?: Array<{ itemId: string; taxes: TaxCalculationTaxLine[] }> | null;
};

const SELECT = sql`SELECT r.id::text AS id, r.tenant_id::text AS tenant_id, r.company_id::text AS company_id, r.kind, r.source,
  r.original_document_id::text AS original_document_id, r.original_received_id::text AS original_received_id, r.original_access_key,
  r.establishment_id::text AS establishment_id, r.fact_date::text AS fact_date, r.operation_rule_id::text AS operation_rule_id, r.owner_user_id,
  r.original, r.lines, r.complement, r.idempotency_key_hash, r.request_hash, r.created_by,
  to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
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
    keyHash: row.idempotency_key_hash, requestHash: row.request_hash, createdBy: row.created_by, createdAt: row.created_at,
  };
}

export class PostgresReturnRequestRepository implements ReturnRequestRepository<DatabaseTransaction> {
  private async rows(tx: DatabaseTransaction, query: SQL): Promise<DbRow[]> {
    return (await (tx as unknown as Executor).execute(query)).rows as DbRow[];
  }

  async findById(tx: DatabaseTransaction, scope: FiscalScope, id: string): Promise<ReturnRequestRow | null> {
    if (!/^[0-9a-f-]{36}$/iu.test(id)) return null;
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
          establishment_id, fact_date, operation_rule_id, owner_user_id, original, lines, complement, idempotency_key_hash, request_hash, created_by, created_at)
      VALUES (${row.id}::uuid, ${row.tenantId}::uuid, ${row.companyId}::uuid, ${row.kind}, ${row.source}, ${row.originalDocumentId}::uuid,
          ${row.originalReceivedId}::uuid, ${row.originalAccessKey}, ${row.establishmentId}::uuid, ${row.factDate}::date, ${row.operationRuleId}::uuid,
          ${row.ownerUserId}, ${JSON.stringify(row.original)}::jsonb, ${JSON.stringify(row.lines)}::jsonb,
          ${row.complement === null ? null : JSON.stringify(row.complement)}::jsonb, ${row.keyHash}, ${row.requestHash}, ${row.createdBy},
          ${row.createdAt}::timestamptz)
      ON CONFLICT DO NOTHING
      RETURNING id`);
    return result.rows.length > 0;
  }

  async hold(tx: DatabaseTransaction, scope: FiscalScope, actorId: string, task: HeldReturnTask): Promise<boolean> {
    const result = await (tx as unknown as Executor).execute(sql`INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by, created_at, updated_at)
      VALUES (${task.id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'tasks', ${JSON.stringify(task.data)}::jsonb, ${actorId}, ${actorId}, now(), now())
      ON CONFLICT (id) DO NOTHING RETURNING id`);
    return result.rows.length > 0;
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
      CROSS JOIN LATERAL (SELECT c.result -> 'items' AS items FROM public.fiscal_documents AS d
          LEFT JOIN public.fiscal_tax_calculations AS c ON c.id = d.calculation_id AND c.tenant_id = d.tenant_id::text AND c.company_id = d.company_id::text
         WHERE d.tenant_id = r.tenant_id AND d.company_id = r.company_id AND d.model_version = 2 AND d.origin_kind = 'devolucao'
           AND d.origin_id = r.id::text AND d.canonical_status = ANY (${liveStatuses}) ORDER BY d.attempt DESC LIMIT 1) AS live
      WHERE ${scopeWhere(scope)} AND r.kind = 'devolucao' AND ${originalWhere(original)}
        AND (${exceptRequestId}::uuid IS NULL OR r.id <> ${exceptRequestId}::uuid)`);
    return rows.flatMap((row) => returnedLines(row.lines, row.items ?? []));
  }

  async listForOriginal(tx: DatabaseTransaction, scope: FiscalScope, original: OriginalRef): Promise<Array<ReturnRequestRow & { latestDocumentId: string | null }>> {
    const rows = await this.rows(tx, sql`SELECT q.*, (SELECT d.id::text FROM public.fiscal_documents AS d
        WHERE d.tenant_id = q.tenant_id::uuid AND d.company_id = q.company_id::uuid AND d.model_version = 2 AND d.origin_kind = q.kind AND d.origin_id = q.id
        ORDER BY d.attempt DESC LIMIT 1) AS latest_document_id
      FROM (${SELECT} WHERE ${scopeWhere(scope)} AND ${originalWhere(original)}) AS q ORDER BY q.created_at, q.id`);
    return rows.map((row) => ({ ...fromRow(row), latestDocumentId: row.latest_document_id ?? null }));
  }
}

export function postgresFiscalReturnBackend(database: DatabaseService): FiscalReturnBackend<DatabaseTransaction> {
  return { requests: new PostgresReturnRequestRepository(), transaction: (scope, work) => database.withTenantScope(scope, work) };
}
