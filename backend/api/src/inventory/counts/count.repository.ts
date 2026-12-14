/**
 * F5-B5: armazenamento do inventário. A interface `CountRepository<Tx>` é o que o serviço usa; a implementação Postgres SÓ
 * usa a transação recebida (nunca abre conexão; `f5-sem-segunda-conexao.test.ts`). RLS do `dz23_app` limita tudo à empresa
 * da transação. T1 = `lock` (o inventário `FOR UPDATE`); as linhas são lidas depois da trava, em ordem total.
 *
 * "Movimentos entre o snapshot e a contagem" sem relógio: a abertura grava `pg_current_snapshot()` (a MESMA leitura que tira o
 * saldo do depósito × lote, num comando só) e cada contagem grava o seu; um movimento do razão está "dentro" do intervalo
 * quando a transação dele (`ledger_xact_id`, migração 000370) é visível na marca da contagem e NÃO era visível na marca da
 * abertura (`pg_visible_in_snapshot`). Movimento que começou antes e confirmou depois da abertura entra; o do próprio retrato
 * não entra duas vezes. Determinístico: uma marca antiga nunca passa a ver transação nova.
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { databaseErrorCode, translateLedgerDatabaseError } from '../ledger/index.js';
import { pageTotal, uuidList } from '../ledger/sql-lists.js';
import { InventoryCountError } from './count.types.js';

import type { LedgerSqlClient } from '../ledger/index.js';
import type { CountNewLot, CountStatus, InventoryCount, InventoryScope } from './count.types.js';

export interface CountItemRow {
  id: string;
  countId: string;
  lineKey: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  snapshotQtyMilli: number;
  countedQtyMilli: number | null;
  countedBy: string | null;
  countedAt: string | null;
  /** Marca do razão no instante da contagem (texto de `pg_snapshot`; em memória, a posição do razão). */
  countedMark: string | null;
  recountOf: string | null;
  createdAt: string;
  createdBy: string;
}

export type CountRow = Omit<InventoryCount, 'lines'> & {
  snapshotMark: string;
  idempotencyKey: string;
  requestSha256: string;
  approveIdempotencyKey: string | null;
  approvePreviewHash: string | null;
  /** Ordem total: produto, sem lote, lotes existentes, lotes novos (código), criado em, id. */
  items: CountItemRow[];
};

export interface NewCountRow {
  locationId: string;
  productIds: string[] | null;
  blind: boolean;
  reason: string | null;
  snapshotMark: string;
  idempotencyKey: string;
  requestSha256: string;
  lines: Array<{ lineKey: string; productId: string; lotId: string | null; snapshotQtyMilli: number }>;
}

export interface NewCountItem {
  countId: string;
  lineKey: string;
  productId: string;
  lotId: string | null;
  newLot: CountNewLot | null;
  snapshotQtyMilli: number;
  countedQtyMilli: number;
  recountOf: string | null;
}

export interface CountSnapshot {
  mark: string;
  rows: Array<{ productId: string; lotId: string | null; onHandMilli: number }>;
}

export interface CountDeltaQuery {
  key: string;
  productId: string;
  lotId: string | null;
  fromMark: string;
  toMark: string;
}

export interface CountListFilter {
  /** Depósitos que a pessoa enxerga; lista vazia = nada (nunca "sem filtro"). */
  locationIds: readonly string[];
  status?: CountStatus;
  limit: number;
  offset: number;
}

/** Quem pode, em tese, aprovar (membros ativos da empresa e dono/administrador do inquilino); o perfil decide depois. */
export interface ApproverCandidate {
  userId: string;
  companyRole: string | null;
  tenantRole: string | null;
  /** Unidades com vínculo ATIVO nesta empresa (FIX-F5-O4 M1: quem não é dono só aprova depósito de unidade que alcança). */
  businessUnitIds: string[];
}

export interface CountRepository<Tx> {
  /** Num comando só: a marca do razão e o saldo de cada depósito × lote do depósito (ou só dos produtos). */
  captureSnapshot(tx: Tx, scope: InventoryScope, locationId: string, productIds: readonly string[] | null): Promise<CountSnapshot>;
  findByIdempotencyKey(tx: Tx, scope: InventoryScope, idempotencyKey: string): Promise<CountRow | null>;
  /** Inventário ativo (aberta | contando | em_revisao) do depósito. */
  findActiveByLocation(tx: Tx, scope: InventoryScope, locationId: string): Promise<string | null>;
  /** Grava cabeçalho e linhas do retrato; devolve o id. Corrida da chave ou do depósito → 23505 (o serviço traduz). */
  insert(tx: Tx, scope: InventoryScope, actorId: string, row: NewCountRow): Promise<string>;
  get(tx: Tx, scope: InventoryScope, id: string): Promise<CountRow | null>;
  /** T1: o inventário `FOR UPDATE` (e as linhas, lidas depois da trava). */
  lock(tx: Tx, scope: InventoryScope, id: string): Promise<CountRow | null>;
  /** Grava a contagem numa linha ainda não contada (uma vez só); `false` se já estava contada. */
  markCounted(tx: Tx, scope: InventoryScope, actorId: string, itemId: string, qtyMilli: number): Promise<boolean>;
  /** Linha nova já contada (achada na contagem ou recontagem). */
  insertItem(tx: Tx, scope: InventoryScope, actorId: string, item: NewCountItem): Promise<string>;
  advance(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: { version: number; status: CountStatus; closing: boolean }): Promise<void>;
  markApproved(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: {
    version: number; idempotencyKey: string; previewHash: string; shortageCents: number; surplusCents: number; selfApproved: boolean;
  }): Promise<void>;
  markCancelled(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void>;
  /** Σ (com sinal) dos movimentos do razão do depósito × lote entre duas marcas, por chave. */
  movementDeltas(tx: Tx, scope: InventoryScope, locationId: string, queries: readonly CountDeltaQuery[]): Promise<Map<string, number>>;
  list(tx: Tx, scope: InventoryScope, filter: CountListFilter): Promise<{ rows: CountRow[]; total: number }>;
  approverCandidates(tx: Tx, scope: InventoryScope): Promise<ApproverCandidate[]>;
  /** Impasse/serialização → INVENTORY_CONCURRENT_UPDATE; índices únicos do inventário → o código do domínio. */
  translateError(error: unknown): unknown;
}

/** Chave da linha: produto × lote × lote novo (o código normalizado). */
export function countLineKey(productId: string, lotId: string | null, newLotCode: string | null): string {
  return `${productId.toLowerCase()}|${lotId?.toLowerCase() ?? ''}|${newLotCode ?? ''}`;
}

/** Ordem total das linhas (a mesma do `ORDER BY` do Postgres). */
export function compareCountItems(left: CountItemRow, right: CountItemRow): number {
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return byText(left.productId, right.productId)
    || Number(left.newLot !== null) - Number(right.newLot !== null)
    || (left.lotId === right.lotId ? 0 : left.lotId === null ? -1 : right.lotId === null ? 1 : byText(left.lotId, right.lotId))
    || byText(left.newLot?.code ?? '', right.newLot?.code ?? '')
    || byText(left.createdAt, right.createdAt)
    || byText(left.id, right.id);
}

/** Traduz a violação dos índices únicos do inventário para o código do domínio; o resto segue a tradução do razão. */
export function translateCountDatabaseError(error: unknown): unknown {
  if (databaseErrorCode(error) === '23505') {
    const constraint = constraintOf(error);
    if (constraint === 'inventory_counts_one_active_per_location') return new InventoryCountError('INVENTORY_COUNT_LOCATION_BUSY');
    if (constraint === 'inventory_count_items_recount_key') return new InventoryCountError('INVENTORY_COUNT_RECOUNT_STALE');
    if (constraint === 'inventory_count_items_base_line_key') return new InventoryCountError('INVENTORY_COUNT_LINE_ALREADY_COUNTED');
  }
  return translateLedgerDatabaseError(error);
}

function constraintOf(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const record = current as { constraint?: unknown; message?: unknown; cause?: unknown };
    if (typeof record.constraint === 'string') return record.constraint;
    const match = typeof record.message === 'string' ? /unique constraint "([^"]+)"/u.exec(record.message) : null;
    if (match) return match[1]!;
    current = record.cause;
  }
  return null;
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
  if (!/^\d+$/u.test(String(value)) || !Number.isSafeInteger(number)) throw new Error('valor do inventário fora do formato de centavos');
  return number;
};
const qty = (value: unknown): number | null => (value === null || value === undefined ? null : numericToQtyMilli(String(value)));
/** `numeric` com sinal (Σ de movimentos) → milésimos inteiros, sem `Number(numeric)`. */
export function signedNumericToQtyMilli(value: string): number {
  const trimmed = value.trim();
  if (trimmed.startsWith('-')) {
    const magnitude = numericToQtyMilli(trimmed.slice(1));
    return magnitude === 0 ? 0 : -magnitude;
  }
  return numericToQtyMilli(trimmed);
}

const HEADER_COLUMNS = sql`c.id::text AS id, c.location_id::text AS location_id, c.status, c.blind, c.version, c.product_ids::text[] AS product_ids, c.reason,
  c.snapshot_mark::text AS snapshot_mark, c.opened_at, c.idempotency_key, c.request_sha256, c.closed_at, c.closed_by, c.approved_at, c.approved_by,
  c.approve_idempotency_key, c.approve_preview_hash, c.approved_shortage_cents::text AS approved_shortage_cents, c.approved_surplus_cents::text AS approved_surplus_cents,
  c.self_approved, c.cancelled_at, c.cancelled_by, c.cancel_reason, c.created_at, c.created_by`;

function toRow(row: Record<string, unknown>, items: CountItemRow[]): CountRow {
  const productIds = row.product_ids === null || row.product_ids === undefined ? null : (row.product_ids as unknown[]).map(String).sort();
  return {
    id: String(row.id), locationId: String(row.location_id), status: String(row.status) as CountStatus, blind: row.blind === true, version: Number(row.version),
    productIds, reason: text(row.reason), openedAt: iso(row.opened_at)!, createdBy: String(row.created_by), closedAt: iso(row.closed_at), closedBy: text(row.closed_by),
    approvedAt: iso(row.approved_at), approvedBy: text(row.approved_by), selfApproved: row.self_approved === null || row.self_approved === undefined ? null : row.self_approved === true,
    approvedShortageCents: cents(row.approved_shortage_cents), approvedSurplusCents: cents(row.approved_surplus_cents), cancelledAt: iso(row.cancelled_at),
    cancelledBy: text(row.cancelled_by), cancelReason: text(row.cancel_reason), snapshotMark: String(row.snapshot_mark), idempotencyKey: String(row.idempotency_key),
    requestSha256: String(row.request_sha256), approveIdempotencyKey: text(row.approve_idempotency_key), approvePreviewHash: text(row.approve_preview_hash), items,
  };
}

function toItem(row: Record<string, unknown>): CountItemRow {
  const code = text(row.new_lot_code);
  return {
    id: String(row.id), countId: String(row.count_id), lineKey: String(row.line_key), productId: String(row.product_id), lotId: text(row.lot_id),
    newLot: code === null ? null : { code, expiresOn: text(row.new_lot_expires_on), manufacturedOn: text(row.new_lot_manufactured_on) },
    snapshotQtyMilli: qty(row.snapshot_qty)!, countedQtyMilli: qty(row.counted_qty), countedBy: text(row.counted_by), countedAt: iso(row.counted_at),
    countedMark: text(row.counted_mark), recountOf: text(row.recount_of), createdAt: iso(row.created_at)!, createdBy: String(row.created_by),
  };
}

const CHUNK = 500;

export class PostgresCountRepository implements CountRepository<LedgerSqlClient> {
  async captureSnapshot(tx: LedgerSqlClient, scope: InventoryScope, locationId: string, productIds: readonly string[] | null): Promise<CountSnapshot> {
    const products = productIds === null ? sql`` : sql`AND b.product_id = ANY(${uuidList(productIds.filter(isUuid))})`;
    // Um comando só: a marca e o saldo saem do MESMO retrato do banco.
    const result = await tx.execute(sql`
      SELECT pg_catalog.pg_current_snapshot()::text AS mark,
             COALESCE((SELECT pg_catalog.json_agg(pg_catalog.json_build_object('productId', b.product_id::text, 'lotId', b.lot_id::text, 'onHand', b.on_hand::text)
                                 ORDER BY b.product_id, b.lot_id NULLS FIRST, b.id)
                         FROM public.inventory_location_balances AS b
                        WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.location_id = ${locationId}::uuid ${products}), '[]'::json) AS rows
    `);
    const row = rowsOf(result)[0]!;
    const raw = (typeof row.rows === 'string' ? JSON.parse(row.rows) : row.rows) as Array<{ productId: string; lotId: string | null; onHand: string }>;
    return { mark: String(row.mark), rows: raw.map((item) => ({ productId: item.productId, lotId: item.lotId ?? null, onHandMilli: numericToQtyMilli(item.onHand) })) };
  }

  async findByIdempotencyKey(tx: LedgerSqlClient, scope: InventoryScope, idempotencyKey: string): Promise<CountRow | null> {
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS} FROM public.inventory_counts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.idempotency_key = ${idempotencyKey}
    `);
    const row = rowsOf(result)[0];
    return row ? toRow(row, (await this.itemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []) : null;
  }

  async findActiveByLocation(tx: LedgerSqlClient, scope: InventoryScope, locationId: string): Promise<string | null> {
    const result = await tx.execute(sql`
      SELECT c.id::text AS id FROM public.inventory_counts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.location_id = ${locationId}::uuid
         AND c.status = ANY (ARRAY['aberta', 'contando', 'em_revisao']::text[])
       ORDER BY c.created_at, c.id LIMIT 1
    `);
    return text(rowsOf(result)[0]?.id);
  }

  async insert(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewCountRow): Promise<string> {
    const productIds = row.productIds === null ? sql`NULL` : uuidList(row.productIds);
    const header = await tx.execute(sql`
      INSERT INTO public.inventory_counts (tenant_id, company_id, location_id, blind, product_ids, reason, snapshot_mark, idempotency_key, request_sha256, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.locationId}::uuid, ${row.blind}, ${productIds}, ${row.reason}, ${row.snapshotMark}::pg_catalog.pg_snapshot,
        ${row.idempotencyKey}, ${row.requestSha256}, ${actorId}, ${actorId})
      RETURNING id::text AS id
    `);
    const id = String(rowsOf(header)[0]!.id);
    for (let start = 0; start < row.lines.length; start += CHUNK) {
      const chunk = row.lines.slice(start, start + CHUNK);
      await tx.execute(sql`
        INSERT INTO public.inventory_count_items (tenant_id, company_id, count_id, line_key, product_id, lot_id, snapshot_qty, created_by)
        VALUES ${sql.join(chunk.map((line) => sql`(${scope.tenantId}, ${scope.companyId}, ${id}::uuid, ${line.lineKey}, ${line.productId}::uuid, ${line.lotId}::uuid,
          ${quantityToDecimalString(line.snapshotQtyMilli)}::numeric, ${actorId})`), sql`, `)}
      `);
    }
    return id;
  }

  async get(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<CountRow | null> {
    return this.read(tx, scope, id, false);
  }

  async lock(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<CountRow | null> {
    return this.read(tx, scope, id, true);
  }

  async markCounted(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, itemId: string, qtyMilli: number): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.inventory_count_items
         SET counted_qty = ${quantityToDecimalString(qtyMilli)}::numeric, counted_by = ${actorId}, counted_at = pg_catalog.now(),
             counted_mark = pg_catalog.pg_current_snapshot()
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${itemId}::uuid AND counted_qty IS NULL
      RETURNING id::text AS id
    `);
    return rowsOf(result).length === 1;
  }

  async insertItem(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, item: NewCountItem): Promise<string> {
    const result = await tx.execute(sql`
      INSERT INTO public.inventory_count_items (tenant_id, company_id, count_id, line_key, product_id, lot_id, new_lot_code, new_lot_expires_on, new_lot_manufactured_on,
        snapshot_qty, counted_qty, counted_by, counted_at, counted_mark, recount_of, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${item.countId}::uuid, ${item.lineKey}, ${item.productId}::uuid, ${item.lotId}::uuid, ${item.newLot?.code ?? null},
        ${item.newLot?.expiresOn ?? null}::date, ${item.newLot?.manufacturedOn ?? null}::date, ${quantityToDecimalString(item.snapshotQtyMilli)}::numeric,
        ${quantityToDecimalString(item.countedQtyMilli)}::numeric, ${actorId}, pg_catalog.now(), pg_catalog.pg_current_snapshot(), ${item.recountOf}::uuid, ${actorId})
      RETURNING id::text AS id
    `);
    return String(rowsOf(result)[0]!.id);
  }

  async advance(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: { version: number; status: CountStatus; closing: boolean }): Promise<void> {
    const closing = change.closing ? sql`, closed_at = pg_catalog.now(), closed_by = ${actorId}` : sql``;
    await tx.execute(sql`
      UPDATE public.inventory_counts SET status = ${change.status}, version = ${change.version}, updated_by = ${actorId} ${closing}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `);
  }

  async markApproved(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: {
    version: number; idempotencyKey: string; previewHash: string; shortageCents: number; surplusCents: number; selfApproved: boolean;
  }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_counts
         SET status = 'aprovada', version = ${change.version}, approved_at = pg_catalog.now(), approved_by = ${actorId}, approve_idempotency_key = ${change.idempotencyKey},
             approve_preview_hash = ${change.previewHash}, approved_shortage_cents = ${String(change.shortageCents)}::bigint,
             approved_surplus_cents = ${String(change.surplusCents)}::bigint, self_approved = ${change.selfApproved}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'em_revisao'
    `);
  }

  async markCancelled(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_counts
         SET status = 'cancelada', version = ${change.version}, cancelled_at = pg_catalog.now(), cancelled_by = ${actorId}, cancel_reason = ${change.reason}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid
    `);
  }

  async movementDeltas(tx: LedgerSqlClient, scope: InventoryScope, locationId: string, queries: readonly CountDeltaQuery[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (queries.length === 0) return map;
    const payload = JSON.stringify(queries.map((query) => ({ key: query.key, product_id: query.productId, lot_id: query.lotId, from_mark: query.fromMark, to_mark: query.toMark })));
    // `ledger_xact_id` nulo = movimento anterior à 000370 (visível nas duas marcas): fora do intervalo, como deve.
    const result = await tx.execute(sql`
      SELECT q.key, COALESCE(pg_catalog.sum(m.quantity), 0)::text AS delta
        FROM pg_catalog.jsonb_to_recordset(${payload}::jsonb) AS q(key text, product_id uuid, lot_id uuid, from_mark text, to_mark text)
        LEFT JOIN public.inventory_stock_movements AS m
          ON m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.location_id = ${locationId}::uuid
         AND m.product_id = q.product_id AND m.lot_id IS NOT DISTINCT FROM q.lot_id AND m.ledger_xact_id IS NOT NULL
         AND pg_catalog.pg_visible_in_snapshot(m.ledger_xact_id, q.to_mark::pg_catalog.pg_snapshot)
         AND NOT pg_catalog.pg_visible_in_snapshot(m.ledger_xact_id, q.from_mark::pg_catalog.pg_snapshot)
       GROUP BY q.key
       ORDER BY q.key
    `);
    for (const row of rowsOf(result)) map.set(String(row.key), signedNumericToQtyMilli(String(row.delta)));
    return map;
  }

  async list(tx: LedgerSqlClient, scope: InventoryScope, filter: CountListFilter): Promise<{ rows: CountRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const status = filter.status ? sql`AND c.status = ${filter.status}` : sql``;
    const fromWhere = sql`FROM public.inventory_counts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.location_id = ANY(${uuidList(locations)}) ${status}`;
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS}, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    return { rows: rows.map((row) => toRow(row, [])), total: await pageTotal(tx, rows, filter.offset, fromWhere) };
  }

  async approverCandidates(tx: LedgerSqlClient, scope: InventoryScope): Promise<ApproverCandidate[]> {
    // As unidades: os vínculos ATIVOS da empresa (a mesma leitura do contexto de acesso da sessão); sem vínculo = lista vazia.
    const result = await tx.execute(sql`
      SELECT cm.user_id::text AS user_id, cm.role AS company_role,
             (SELECT tm.role FROM public.tenant_memberships AS tm
               WHERE tm.tenant_id = cm.tenant_id AND tm.user_id = cm.user_id AND tm.status = 'active' ORDER BY tm.role LIMIT 1) AS tenant_role,
             COALESCE((SELECT pg_catalog.string_agg(bum.business_unit_id::text, ',' ORDER BY bum.business_unit_id::text) FROM public.business_unit_memberships AS bum
                        WHERE bum.tenant_id = cm.tenant_id AND bum.company_id = cm.company_id AND bum.user_id = cm.user_id AND bum.status = 'ACTIVE'), '') AS unit_ids
        FROM public.company_memberships AS cm
       WHERE cm.tenant_id = ${scope.tenantId} AND cm.company_id = ${scope.companyId} AND cm.status = 'active'
      UNION ALL
      SELECT tm.user_id::text AS user_id, NULL AS company_role, tm.role AS tenant_role, '' AS unit_ids
        FROM public.tenant_memberships AS tm
       WHERE tm.tenant_id = ${scope.tenantId} AND tm.status = 'active' AND tm.role IN ('tenant_owner', 'tenant_admin')
         AND NOT EXISTS (SELECT 1 FROM public.company_memberships AS other
                          WHERE other.tenant_id = tm.tenant_id AND other.company_id = ${scope.companyId} AND other.user_id = tm.user_id AND other.status = 'active')
       ORDER BY 1, 2 NULLS FIRST
    `);
    return rowsOf(result).map((row) => ({
      userId: String(row.user_id), companyRole: text(row.company_role), tenantRole: text(row.tenant_role),
      businessUnitIds: String(row.unit_ids ?? '').split(',').filter((id) => id !== ''),
    }));
  }

  translateError(error: unknown): unknown {
    return translateCountDatabaseError(error);
  }

  private async itemsOf(tx: LedgerSqlClient, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, CountItemRow[]>> {
    const valid = [...new Set(ids)].filter(isUuid);
    const map = new Map<string, CountItemRow[]>();
    if (valid.length === 0) return map;
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.count_id::text AS count_id, i.line_key, i.product_id::text AS product_id, i.lot_id::text AS lot_id, i.new_lot_code,
             i.new_lot_expires_on::text AS new_lot_expires_on, i.new_lot_manufactured_on::text AS new_lot_manufactured_on, i.snapshot_qty::text AS snapshot_qty,
             i.counted_qty::text AS counted_qty, i.counted_by, i.counted_at, i.counted_mark::text AS counted_mark, i.recount_of::text AS recount_of, i.created_at, i.created_by
        FROM public.inventory_count_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.count_id = ANY(${uuidList(valid)})
       ORDER BY i.count_id, i.product_id, (i.new_lot_code IS NOT NULL), i.lot_id NULLS FIRST, i.new_lot_code NULLS FIRST, i.created_at, i.id
    `);
    for (const row of rowsOf(result)) {
      const item = toItem(row);
      map.set(item.countId, [...(map.get(item.countId) ?? []), item]);
    }
    return map;
  }

  private async read(tx: LedgerSqlClient, scope: InventoryScope, id: string, forUpdate: boolean): Promise<CountRow | null> {
    if (!isUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${HEADER_COLUMNS} FROM public.inventory_counts AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id = ${id}::uuid
       ${forUpdate ? sql`FOR UPDATE` : sql``}
    `);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return toRow(row, (await this.itemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }
}
