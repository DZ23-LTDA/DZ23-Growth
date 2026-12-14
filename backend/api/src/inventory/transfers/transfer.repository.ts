/**
 * F5-B4: armazenamento da transferência. A interface `TransferRepository<Tx>` é o que o serviço usa; a implementação
 * Postgres SÓ usa a transação recebida (nunca abre conexão). RLS do `dz23_app` limita tudo à empresa da transação.
 * T1 = `lock` (a transferência `FOR UPDATE`); as linhas são só-inserção (lidas depois da trava, ordem `line_no`).
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { translateLedgerDatabaseError } from '../ledger/index.js';
import { pageTotal, uuidList } from '../ledger/sql-lists.js';

import type { LedgerSqlClient } from '../ledger/index.js';
import type { InventoryScope, Transfer, TransferItem, TransferStatus } from './transfer.types.js';

export type TransferRow = Transfer & { idempotencyKey: string; requestSha256: string; completeIdempotencyKey: string | null };

export interface NewTransferRow {
  fromLocationId: string;
  toLocationId: string;
  reason: string | null;
  idempotencyKey: string;
  requestSha256: string;
  items: Array<{ lineNo: number; productId: string; lotId: string | null; qtyMilli: number }>;
}

export interface TransferListFilter {
  /** Depósitos que a pessoa enxerga: só aparecem transferências com origem E destino visíveis. */
  locationIds: readonly string[];
  status?: TransferStatus;
  limit: number;
  offset: number;
}

export interface TransferRepository<Tx> {
  findByIdempotencyKey(tx: Tx, scope: InventoryScope, idempotencyKey: string): Promise<TransferRow | null>;
  /** Grava cabeçalho e linhas; devolve o id. Chave repetida em corrida → 23505 (o serviço relê e repete). */
  insert(tx: Tx, scope: InventoryScope, actorId: string, row: NewTransferRow): Promise<string>;
  get(tx: Tx, scope: InventoryScope, id: string): Promise<TransferRow | null>;
  /** T1: a transferência `FOR UPDATE` (e as linhas, sem trava: só-inserção). */
  lock(tx: Tx, scope: InventoryScope, id: string): Promise<TransferRow | null>;
  markCompleted(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: { version: number; idempotencyKey: string; valueCents: number }): Promise<void>;
  markCancelled(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void>;
  list(tx: Tx, scope: InventoryScope, filter: TransferListFilter): Promise<{ rows: TransferRow[]; total: number }>;
  /** Linhas de várias transferências (lista). */
  itemsOf(tx: Tx, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, TransferItem[]>>;
  /** Impasse, serialização, trava curta e chave única repetida → 409 INVENTORY_CONCURRENT_UPDATE. */
  translateError(error: unknown): unknown;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string => typeof value === 'string' && UUID.test(value);
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown): string | null => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const cents = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const number = Number(String(value));
  if (!/^\d+$/u.test(String(value)) || !Number.isSafeInteger(number)) throw new Error('valor da transferência fora do formato de centavos');
  return number;
};

const HEADER_COLUMNS = sql`t.id::text AS id, t.from_location_id::text AS from_location_id, t.to_location_id::text AS to_location_id, t.status, t.version,
  t.reason, t.idempotency_key, t.request_sha256, t.completed_at, t.completed_by, t.complete_idempotency_key, t.completed_value_cents::text AS completed_value_cents,
  t.cancelled_at, t.cancelled_by, t.cancel_reason, t.created_at, t.created_by`;

function toRow(row: Record<string, unknown>, items: TransferItem[]): TransferRow {
  return {
    id: String(row.id), fromLocationId: String(row.from_location_id), toLocationId: String(row.to_location_id), status: String(row.status) as TransferStatus,
    version: Number(row.version), reason: text(row.reason), items, createdAt: iso(row.created_at)!, createdBy: String(row.created_by), completedAt: iso(row.completed_at),
    completedBy: text(row.completed_by), completedValueCents: cents(row.completed_value_cents), cancelledAt: iso(row.cancelled_at), cancelledBy: text(row.cancelled_by),
    cancelReason: text(row.cancel_reason), idempotencyKey: String(row.idempotency_key), requestSha256: String(row.request_sha256),
    completeIdempotencyKey: text(row.complete_idempotency_key),
  };
}

export class PostgresTransferRepository implements TransferRepository<LedgerSqlClient> {
  async findByIdempotencyKey(tx: LedgerSqlClient, scope: InventoryScope, idempotencyKey: string): Promise<TransferRow | null> {
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS} FROM public.inventory_transfers AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.idempotency_key = ${idempotencyKey}
    `);
    const row = rowsOf(result)[0];
    return row ? toRow(row, (await this.itemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []) : null;
  }

  async insert(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewTransferRow): Promise<string> {
    const header = await tx.execute(sql`
      INSERT INTO public.inventory_transfers (tenant_id, company_id, from_location_id, to_location_id, reason, idempotency_key, request_sha256, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.fromLocationId}::uuid, ${row.toLocationId}::uuid, ${row.reason}, ${row.idempotencyKey}, ${row.requestSha256},
        ${actorId}, ${actorId})
      RETURNING id::text AS id
    `);
    const id = String(rowsOf(header)[0]!.id);
    await tx.execute(sql`
      INSERT INTO public.inventory_transfer_items (tenant_id, company_id, transfer_id, line_no, product_id, lot_id, quantity, created_by)
      VALUES ${sql.join(row.items.map((item) => sql`(${scope.tenantId}, ${scope.companyId}, ${id}::uuid, ${item.lineNo}, ${item.productId}::uuid, ${item.lotId}::uuid,
        ${quantityToDecimalString(item.qtyMilli)}::numeric, ${actorId})`), sql`, `)}
    `);
    return id;
  }

  async get(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<TransferRow | null> {
    return this.read(tx, scope, id, false);
  }

  async lock(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<TransferRow | null> {
    return this.read(tx, scope, id, true);
  }

  async markCompleted(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: { version: number; idempotencyKey: string; valueCents: number }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_transfers
         SET status = 'concluida', version = ${change.version}, completed_at = now(), completed_by = ${actorId}, complete_idempotency_key = ${change.idempotencyKey},
             completed_value_cents = ${String(change.valueCents)}::bigint, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'rascunho'
    `);
  }

  async markCancelled(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_transfers
         SET status = 'cancelada', version = ${change.version}, cancelled_at = now(), cancelled_by = ${actorId}, cancel_reason = ${change.reason}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'rascunho'
    `);
  }

  async list(tx: LedgerSqlClient, scope: InventoryScope, filter: TransferListFilter): Promise<{ rows: TransferRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const status = filter.status ? sql`AND t.status = ${filter.status}` : sql``;
    const fromWhere = sql`FROM public.inventory_transfers AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId}
         AND t.from_location_id = ANY(${uuidList(locations)}) AND t.to_location_id = ANY(${uuidList(locations)}) ${status}`;
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS}, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    const items = await this.itemsOf(tx, scope, rows.map((row) => String(row.id)));
    return { rows: rows.map((row) => toRow(row, items.get(String(row.id)) ?? [])), total: await pageTotal(tx, rows, filter.offset, fromWhere) };
  }

  async itemsOf(tx: LedgerSqlClient, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, TransferItem[]>> {
    const valid = [...new Set(ids)].filter(isUuid);
    const map = new Map<string, TransferItem[]>();
    if (valid.length === 0) return map;
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.transfer_id::text AS transfer_id, i.line_no, i.product_id::text AS product_id, i.lot_id::text AS lot_id, i.quantity::text AS quantity
        FROM public.inventory_transfer_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.transfer_id = ANY(${uuidList(valid)})
       ORDER BY i.transfer_id, i.line_no, i.id
    `);
    for (const row of rowsOf(result)) {
      const key = String(row.transfer_id);
      map.set(key, [...(map.get(key) ?? []), {
        id: String(row.id), lineNo: Number(row.line_no), productId: String(row.product_id), lotId: text(row.lot_id), qtyMilli: numericToQtyMilli(String(row.quantity)),
      }]);
    }
    return map;
  }

  translateError(error: unknown): unknown {
    return translateLedgerDatabaseError(error);
  }

  private async read(tx: LedgerSqlClient, scope: InventoryScope, id: string, forUpdate: boolean): Promise<TransferRow | null> {
    if (!isUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS} FROM public.inventory_transfers AS t
       WHERE t.tenant_id = ${scope.tenantId} AND t.company_id = ${scope.companyId} AND t.id = ${id}::uuid
       ${forUpdate ? sql`FOR UPDATE` : sql``}
    `);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return toRow(row, (await this.itemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }
}
