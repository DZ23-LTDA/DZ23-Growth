/**
 * F5-B4: armazenamento da reserva e do bloqueio. A interface `InventoryHoldRepository<Tx>` é o que os serviços usam; aqui
 * fica também a implementação Postgres, que SÓ usa a transação recebida (nunca abre conexão; `f5-sem-segunda-conexao`).
 * O RLS do `dz23_app` limita tudo à empresa da transação.
 *
 * Travas (ADR-0007 §2.9, sem T4): T2 reservas do dono (`FOR UPDATE`, ordem por id) → depósitos `FOR SHARE` (ordem por
 * id, o mesmo T2b do razão) → T3 só compartilhada (`FOR KEY SHARE`, a trava que a FK para a empresa tomaria na inserção)
 * → T5 linhas do depósito × lote (`FOR UPDATE`, ordem `(location_id, product_id, lot_id NULLS FIRST)`). A linha de saldo que não existe NÃO é criada aqui (a FK dela aponta a linha da empresa, que só o razão cria em
 * T3): sem linha, o disponível é zero. Escrita na linha do saldo: SÓ `reserved` e `blocked` (o "em mãos" é do razão).
 * Bloqueio é só-inserção (o app não tem UPDATE: não se trava a linha do bloqueio; a serialização é a linha T5).
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { PostgresStockLedgerRepository, translateLedgerDatabaseError } from '../ledger/index.js';
import { pageTotal, uuidList } from '../ledger/sql-lists.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessTimeZoneSource } from '../../companies/business-time-zone.js';
import type { LedgerLocationRow, LedgerLotRow, LedgerProductRow, LedgerSqlClient, LocationKey } from '../ledger/index.js';
import type { InventoryScope, ReservationOwnerKind, ReservationStatus } from './reservation.types.js';

export interface HoldBalanceRow {
  id: string;
  locationId: string;
  productId: string;
  lotId: string | null;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
}

export interface ReservationRow {
  id: string;
  locationId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  ownerKind: ReservationOwnerKind;
  ownerId: string;
  ownerLineId: string;
  status: ReservationStatus;
  expiresAt: string | null;
  reason: string | null;
  createdAt: string;
  createdBy: string;
  consumedAt: string | null;
  releasedAt: string | null;
}

export interface NewReservationRow {
  locationId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  ownerKind: ReservationOwnerKind;
  ownerId: string;
  ownerLineId: string;
  expiresAt: string | null;
  reason: string | null;
}

export interface BlockRow {
  id: string;
  locationId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  reason: string;
  releasesBlockId: string | null;
  releasedAt: string | null;
  idempotencyKey: string | null;
  requestSha256: string | null;
  createdAt: string;
  createdBy: string;
}

export interface NewBlockRow {
  locationId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  reason: string;
  releasesBlockId: string | null;
  /** ISO; só na liberação. */
  releasedAt: string | null;
  idempotencyKey: string;
  requestSha256: string;
}

export interface HoldListFilter {
  /** Depósitos que a pessoa enxerga (a rota já filtrou pelas unidades dela). */
  locationIds: readonly string[];
  productId?: string;
  limit: number;
  offset: number;
}

export interface ReservationListFilter extends HoldListFilter {
  status?: ReservationStatus;
  ownerKind?: ReservationOwnerKind;
  ownerId?: string;
}

export interface BlockListFilter extends HoldListFilter {
  /** true = só os ainda não liberados. */
  openOnly?: boolean;
}

export type OwnerSelector = { kind: string; id: string; lineId?: string };

/** `businessTimeZone` (FUSO-EMPRESA): o fuso da empresa na transação recebida, sem trava; sem ele (memória), o padrão. */
export interface InventoryHoldRepository<Tx> extends BusinessTimeZoneSource<Tx> {
  loadProducts(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>>;
  loadLocations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>>;
  loadLots(tx: Tx, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>>;
  /** Todos os depósitos da empresa (a rota filtra pelas unidades do usuário). */
  allLocations(tx: Tx, scope: InventoryScope): Promise<LedgerLocationRow[]>;
  /** T2: reservas ATIVAS dos donos (linha exata, ou todas as linhas sem `lineId`), `FOR UPDATE`, ordem por id. */
  lockOwnerReservations(tx: Tx, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]>;
  /** T2: a reserva pelo id (qualquer situação), `FOR UPDATE`. */
  lockReservation(tx: Tx, scope: InventoryScope, id: string): Promise<ReservationRow | null>;
  /** Sem trava: reservas ATIVAS das linhas exatas (reconferência depois de T5 — sem esperar trava de reserva). */
  findActiveOwnerReservations(tx: Tx, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]>;
  findReservation(tx: Tx, scope: InventoryScope, id: string): Promise<ReservationRow | null>;
  /** Reserva manual da chave (qualquer situação), a mais recente. */
  findLatestOwnerReservation(tx: Tx, scope: InventoryScope, owner: { kind: string; id: string; lineId: string }): Promise<ReservationRow | null>;
  /** T2b: depósitos `FOR SHARE` (ordem por id) — corrida com a desativação. */
  lockLocations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>>;
  /**
   * T3 em modo COMPARTILHADO (`FOR KEY SHARE`, ordem `product_id`): a linha da empresa de cada produto, ANTES de T5. A FK
   * de `inventory_reservations`/`inventory_blocks` para `inventory_item_stock` toma esta mesma trava na inserção — sem
   * tomá-la aqui, ela viria DEPOIS de T5 e fecharia ciclo com o `post` (que trava a empresa `FOR UPDATE` e espera T5).
   * Compartilhada: reservas e bloqueios não se esperam entre si; só esperam (e são esperados por) quem muda a empresa.
   */
  shareCompanyStock(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<void>;
  /** T5: linhas EXISTENTES do depósito × lote, `FOR UPDATE`, ordem `(location_id, product_id, lot_id NULLS FIRST)`. */
  lockBalances(tx: Tx, scope: InventoryScope, actorId: string, keys: readonly LocationKey[]): Promise<HoldBalanceRow[]>;
  insertReservation(tx: Tx, scope: InventoryScope, actorId: string, row: NewReservationRow): Promise<string>;
  /** ativa → liberada | expirada. Devolve false se a reserva já não estava ativa. */
  closeReservation(tx: Tx, scope: InventoryScope, actorId: string, id: string, status: 'liberada' | 'expirada', at: string, reason: string): Promise<boolean>;
  /** Grava SÓ reservado e bloqueado da linha (já travada em T5). */
  setBalanceHolds(tx: Tx, scope: InventoryScope, actorId: string, balanceId: string, reservedMilli: number, blockedMilli: number): Promise<void>;
  findBlockByKey(tx: Tx, scope: InventoryScope, idempotencyKey: string): Promise<BlockRow | null>;
  findBlock(tx: Tx, scope: InventoryScope, id: string): Promise<BlockRow | null>;
  findRelease(tx: Tx, scope: InventoryScope, blockId: string): Promise<BlockRow | null>;
  insertBlock(tx: Tx, scope: InventoryScope, actorId: string, row: NewBlockRow): Promise<string>;
  listReservations(tx: Tx, scope: InventoryScope, filter: ReservationListFilter): Promise<{ rows: ReservationRow[]; total: number }>;
  /** Bloqueios (não as liberações), com a liberação de cada um. */
  listBlocks(tx: Tx, scope: InventoryScope, filter: BlockListFilter): Promise<{ rows: Array<BlockRow & { release: BlockRow | null }>; total: number }>;
  /** Ids das reservas ativas vencidas (`expires_at < at`), ordem `(expires_at, id)`, no máximo `limit`. Sem trava. */
  dueReservations(tx: Tx, scope: InventoryScope, at: string, limit: number): Promise<string[]>;
  /** Impasse, serialização, trava curta e chave única repetida → 409 INVENTORY_CONCURRENT_UPDATE. */
  translateError(error: unknown): unknown;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string => typeof value === 'string' && UUID.test(value);
const qty = (value: unknown): number => numericToQtyMilli(String(value));
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const iso = (value: unknown): string | null => (value === null || value === undefined ? null : value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString());
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const compareKey = (left: string | null, right: string | null) => (left === right ? 0 : left === null ? -1 : right === null ? 1 : left < right ? -1 : 1);

/** Ordem T5 (igual à do razão). */
export function sortBalanceKeys<T extends LocationKey>(keys: readonly T[]): T[] {
  return [...keys].sort((left, right) => compareKey(left.locationId.toLowerCase(), right.locationId.toLowerCase())
    || compareKey(left.productId.toLowerCase(), right.productId.toLowerCase())
    || compareKey(left.lotId === null ? null : left.lotId.toLowerCase(), right.lotId === null ? null : right.lotId.toLowerCase()));
}

const RESERVATION_COLUMNS = sql`r.id::text AS id, r.location_id::text AS location_id, r.product_id::text AS product_id, r.lot_id::text AS lot_id,
  r.quantity::text AS quantity, r.owner_kind, r.owner_id, r.owner_line_id, r.status, r.expires_at, r.reason, r.created_at, r.created_by, r.consumed_at, r.released_at`;

function toReservation(row: Record<string, unknown>): ReservationRow {
  return {
    id: String(row.id), locationId: String(row.location_id), productId: String(row.product_id), lotId: text(row.lot_id), qtyMilli: qty(row.quantity),
    ownerKind: String(row.owner_kind) as ReservationOwnerKind, ownerId: String(row.owner_id), ownerLineId: String(row.owner_line_id),
    status: String(row.status) as ReservationStatus, expiresAt: iso(row.expires_at), reason: text(row.reason), createdAt: iso(row.created_at)!,
    createdBy: String(row.created_by), consumedAt: iso(row.consumed_at), releasedAt: iso(row.released_at),
  };
}

const BLOCK_COLUMNS = sql`b.id::text AS id, b.location_id::text AS location_id, b.product_id::text AS product_id, b.lot_id::text AS lot_id,
  b.quantity::text AS quantity, b.reason, b.releases_block_id::text AS releases_block_id, b.released_at, b.idempotency_key, b.request_sha256, b.created_at, b.created_by`;

function toBlock(row: Record<string, unknown>, prefix = ''): BlockRow {
  const get = (name: string) => row[`${prefix}${name}`];
  return {
    id: String(get('id')), locationId: String(get('location_id')), productId: String(get('product_id')), lotId: text(get('lot_id')), qtyMilli: qty(get('quantity')),
    reason: String(get('reason')), releasesBlockId: text(get('releases_block_id')), releasedAt: iso(get('released_at')), idempotencyKey: text(get('idempotency_key')),
    requestSha256: text(get('request_sha256')), createdAt: iso(get('created_at'))!, createdBy: String(get('created_by')),
  };
}

function ownerCondition(owners: readonly OwnerSelector[]): SQL {
  return sql.join(owners.map((owner) => (owner.lineId === undefined
    ? sql`(r.owner_kind = ${owner.kind} AND r.owner_id = ${owner.id})`
    : sql`(r.owner_kind = ${owner.kind} AND r.owner_id = ${owner.id} AND r.owner_line_id = ${owner.lineId})`)), sql` OR `);
}

export class PostgresInventoryHoldRepository implements InventoryHoldRepository<LedgerSqlClient> {
  /** Leituras de catálogo, depósito e lote: as mesmas do razão (uma regra só). */
  private readonly ledger = new PostgresStockLedgerRepository();

  async businessTimeZone(tx: LedgerSqlClient, scope: InventoryScope): Promise<string> {
    return this.ledger.businessTimeZone(tx, scope);
  }

  async loadProducts(tx: LedgerSqlClient, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    return this.ledger.loadProducts(tx, scope, productIds);
  }

  async loadLocations(tx: LedgerSqlClient, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    return this.ledger.loadLocations(tx, scope, locationIds);
  }

  async loadLots(tx: LedgerSqlClient, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>> {
    return this.ledger.loadLots(tx, scope, lotIds);
  }

  async allLocations(tx: LedgerSqlClient, scope: InventoryScope): Promise<LedgerLocationRow[]> {
    return this.ledger.allLocations(tx, scope);
  }

  async lockOwnerReservations(tx: LedgerSqlClient, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]> {
    if (owners.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS} FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'ativa' AND (${ownerCondition(owners)})
       ORDER BY r.id
       FOR UPDATE
    `);
    return rowsOf(result).map(toReservation);
  }

  async lockReservation(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<ReservationRow | null> {
    if (!isUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS} FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid
       FOR UPDATE
    `);
    const row = rowsOf(result)[0];
    return row ? toReservation(row) : null;
  }

  async findActiveOwnerReservations(tx: LedgerSqlClient, scope: InventoryScope, owners: readonly OwnerSelector[]): Promise<ReservationRow[]> {
    if (owners.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS} FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'ativa' AND (${ownerCondition(owners)})
       ORDER BY r.id
    `);
    return rowsOf(result).map(toReservation);
  }

  async findReservation(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<ReservationRow | null> {
    if (!isUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS} FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid
    `);
    const row = rowsOf(result)[0];
    return row ? toReservation(row) : null;
  }

  async findLatestOwnerReservation(tx: LedgerSqlClient, scope: InventoryScope, owner: { kind: string; id: string; lineId: string }): Promise<ReservationRow | null> {
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS} FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}
         AND r.owner_kind = ${owner.kind} AND r.owner_id = ${owner.id} AND r.owner_line_id = ${owner.lineId}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1
    `);
    const row = rowsOf(result)[0];
    return row ? toReservation(row) : null;
  }

  async lockLocations(tx: LedgerSqlClient, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    return this.ledger.lockLocations(tx, scope, locationIds);
  }

  async shareCompanyStock(tx: LedgerSqlClient, scope: InventoryScope, productIds: readonly string[]): Promise<void> {
    const ids = [...new Set(productIds.map((id) => id.toLowerCase()))].filter(isUuid).sort();
    if (ids.length === 0) return;
    await tx.execute(sql`
      SELECT product_id FROM public.inventory_item_stock
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${uuidList(ids)})
       ORDER BY product_id
       FOR KEY SHARE
    `);
  }

  async lockBalances(tx: LedgerSqlClient, scope: InventoryScope, _actorId: string, keys: readonly LocationKey[]): Promise<HoldBalanceRow[]> {
    const unique = sortBalanceKeys([...new Map(keys.filter((key) => isUuid(key.locationId) && isUuid(key.productId) && (key.lotId === null || isUuid(key.lotId)))
      .map((key) => [`${key.locationId}|${key.productId}|${key.lotId ?? ''}`.toLowerCase(), key])).values()]);
    if (unique.length === 0) return [];
    const condition = sql.join(unique.map((key) => sql`(b.location_id = ${key.locationId}::uuid AND b.product_id = ${key.productId}::uuid
      AND b.lot_id IS NOT DISTINCT FROM ${key.lotId}::uuid)`), sql` OR `);
    const result = await tx.execute(sql`
      SELECT b.id::text AS id, b.location_id::text AS location_id, b.product_id::text AS product_id, b.lot_id::text AS lot_id,
             b.on_hand::text AS on_hand, b.reserved::text AS reserved, b.blocked::text AS blocked
        FROM public.inventory_location_balances AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND (${condition})
       ORDER BY b.location_id, b.product_id, b.lot_id NULLS FIRST
       FOR UPDATE
    `);
    return rowsOf(result).map((row) => ({
      id: String(row.id), locationId: String(row.location_id), productId: String(row.product_id), lotId: text(row.lot_id),
      onHandMilli: qty(row.on_hand), reservedMilli: qty(row.reserved), blockedMilli: qty(row.blocked),
    }));
  }

  async insertReservation(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewReservationRow): Promise<string> {
    const result = await tx.execute(sql`
      INSERT INTO public.inventory_reservations (tenant_id, company_id, location_id, product_id, lot_id, quantity, owner_kind, owner_id, owner_line_id,
        expires_at, reason, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.locationId}::uuid, ${row.productId}::uuid, ${row.lotId}::uuid,
        ${quantityToDecimalString(row.qtyMilli)}::numeric, ${row.ownerKind}, ${row.ownerId}, ${row.ownerLineId}, ${row.expiresAt}::timestamptz, ${row.reason},
        ${actorId}, ${actorId})
      RETURNING id::text AS id
    `);
    return String(rowsOf(result)[0]!.id);
  }

  async closeReservation(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, status: 'liberada' | 'expirada', at: string, reason: string): Promise<boolean> {
    const result = await tx.execute(sql`
      UPDATE public.inventory_reservations
         SET status = ${status}, released_at = ${at}::timestamptz, reason = ${reason}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'ativa'
      RETURNING id
    `);
    return rowsOf(result).length === 1;
  }

  async setBalanceHolds(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, balanceId: string, reservedMilli: number, blockedMilli: number): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_location_balances
         SET reserved = ${quantityToDecimalString(reservedMilli)}::numeric, blocked = ${quantityToDecimalString(blockedMilli)}::numeric, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${balanceId}::uuid
    `);
  }

  async findBlockByKey(tx: LedgerSqlClient, scope: InventoryScope, idempotencyKey: string): Promise<BlockRow | null> {
    const result = await tx.execute(sql`
      SELECT ${BLOCK_COLUMNS} FROM public.inventory_blocks AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.idempotency_key = ${idempotencyKey}
    `);
    const row = rowsOf(result)[0];
    return row ? toBlock(row) : null;
  }

  async findBlock(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<BlockRow | null> {
    if (!isUuid(id)) return null;
    const result = await tx.execute(sql`
      SELECT ${BLOCK_COLUMNS} FROM public.inventory_blocks AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.id = ${id}::uuid
    `);
    const row = rowsOf(result)[0];
    return row ? toBlock(row) : null;
  }

  async findRelease(tx: LedgerSqlClient, scope: InventoryScope, blockId: string): Promise<BlockRow | null> {
    if (!isUuid(blockId)) return null;
    const result = await tx.execute(sql`
      SELECT ${BLOCK_COLUMNS} FROM public.inventory_blocks AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.releases_block_id = ${blockId}::uuid
    `);
    const row = rowsOf(result)[0];
    return row ? toBlock(row) : null;
  }

  async insertBlock(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewBlockRow): Promise<string> {
    const result = await tx.execute(sql`
      INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, lot_id, quantity, reason, releases_block_id, released_at,
        idempotency_key, request_sha256, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.locationId}::uuid, ${row.productId}::uuid, ${row.lotId}::uuid,
        ${quantityToDecimalString(row.qtyMilli)}::numeric, ${row.reason}, ${row.releasesBlockId}::uuid, ${row.releasedAt}::timestamptz,
        ${row.idempotencyKey}, ${row.requestSha256}, ${actorId})
      RETURNING id::text AS id
    `);
    return String(rowsOf(result)[0]!.id);
  }

  async listReservations(tx: LedgerSqlClient, scope: InventoryScope, filter: ReservationListFilter): Promise<{ rows: ReservationRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const product = filter.productId ? (isUuid(filter.productId) ? sql`AND r.product_id = ${filter.productId}::uuid` : sql`AND FALSE`) : sql``;
    const status = filter.status ? sql`AND r.status = ${filter.status}` : sql``;
    const kind = filter.ownerKind ? sql`AND r.owner_kind = ${filter.ownerKind}` : sql``;
    const owner = filter.ownerId ? sql`AND r.owner_id = ${filter.ownerId}` : sql``;
    const fromWhere = sql`FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.location_id = ANY(${uuidList(locations)}) ${product} ${status} ${kind} ${owner}`;
    const result = await tx.execute(sql`
      SELECT ${RESERVATION_COLUMNS}, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    return { rows: rows.map(toReservation), total: await pageTotal(tx, rows, filter.offset, fromWhere) };
  }

  async listBlocks(tx: LedgerSqlClient, scope: InventoryScope, filter: BlockListFilter): Promise<{ rows: Array<BlockRow & { release: BlockRow | null }>; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const product = filter.productId ? (isUuid(filter.productId) ? sql`AND b.product_id = ${filter.productId}::uuid` : sql`AND FALSE`) : sql``;
    const open = filter.openOnly ? sql`AND rel.id IS NULL` : sql``;
    const fromWhere = sql`FROM public.inventory_blocks AS b
        LEFT JOIN public.inventory_blocks AS rel ON rel.tenant_id = b.tenant_id AND rel.company_id = b.company_id AND rel.releases_block_id = b.id
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.releases_block_id IS NULL
         AND b.location_id = ANY(${uuidList(locations)}) ${product} ${open}`;
    const result = await tx.execute(sql`
      SELECT ${BLOCK_COLUMNS}, rel.id::text AS rel_id, rel.location_id::text AS rel_location_id, rel.product_id::text AS rel_product_id,
             rel.lot_id::text AS rel_lot_id, rel.quantity::text AS rel_quantity, rel.reason AS rel_reason, rel.releases_block_id::text AS rel_releases_block_id,
             rel.released_at AS rel_released_at, rel.idempotency_key AS rel_idempotency_key, rel.request_sha256 AS rel_request_sha256,
             rel.created_at AS rel_created_at, rel.created_by AS rel_created_by, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY b.created_at DESC, b.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    return {
      total: await pageTotal(tx, rows, filter.offset, fromWhere),
      rows: rows.map((row) => ({ ...toBlock(row), release: row.rel_id === null || row.rel_id === undefined ? null : toBlock(row, 'rel_') })),
    };
  }

  async dueReservations(tx: LedgerSqlClient, scope: InventoryScope, at: string, limit: number): Promise<string[]> {
    const result = await tx.execute(sql`
      SELECT r.id::text AS id FROM public.inventory_reservations AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'ativa'
         AND r.expires_at IS NOT NULL AND r.expires_at < ${at}::timestamptz
       ORDER BY r.expires_at, r.id
       LIMIT ${limit}
    `);
    return rowsOf(result).map((row) => String(row.id));
  }

  translateError(error: unknown): unknown {
    return translateLedgerDatabaseError(error);
  }
}
