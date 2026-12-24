/**
 * F5-B2: armazenamento do razão de estoque. A interface `StockLedgerRepository<Tx>` é o que o serviço usa; aqui também
 * fica a implementação Postgres (`PostgresStockLedgerRepository`), que SÓ usa a transação recebida (nunca abre conexão;
 * `f5-sem-segunda-conexao.test.ts`). O RLS do `dz23_app` limita tudo à empresa da transação.
 *
 * Travas (ADR-0007 §2.9), sempre na ordem e com ordenação fixa:
 *   T2 `lockReservations` (id) e `insertLots` (produto, código) — T3 `lockCompanyStock` (product_id) —
 *   T4 `lockUnitBalances` (business_unit_id, product_id) — T5 `lockLocationBalances` (location_id, product_id, lot_id NULLS FIRST).
 * Linha que falta nasce zerada (`INSERT … ON CONFLICT DO NOTHING`, na mesma ordem) antes do `SELECT … FOR UPDATE`.
 */
import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { isDatabaseReadOnly } from '../../database/read-only.js';
import { pageTotal, uuidList } from './sql-lists.js';
import { InventoryLedgerError } from './stock-ledger.types.js';

import type { SQL } from 'drizzle-orm';
import type { BusinessTimeZoneSource } from '../../companies/business-time-zone.js';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { InventoryScope, StockMovementKind, StockPosition } from './stock-ledger.types.js';

/* ------------------------------------------------------------------------------------------------
 * Linhas
 * ---------------------------------------------------------------------------------------------- */

export interface LedgerProductRow {
  productId: string;
  itemId: string;
  variantId: string | null;
  type: 'produto' | 'servico' | 'kit';
  name: string;
  tracksLots: boolean;
  tracksExpiry: boolean;
}

/** O depósito padrão que a empresa ainda não tem, na resposta de uma consulta que não pode criá-lo. */
const UNCREATED_LOCATION_ID = '00000000-0000-0000-0000-000000000000';

export interface LedgerLocationRow {
  id: string;
  code: string;
  businessUnitId: string | null;
  active: boolean;
  isDefaultForSales: boolean;
}

export interface LedgerLotRow {
  id: string;
  productId: string;
  code: string;
  expiresOn: string | null;
  manufacturedOn: string | null;
  supplierPartyId: string | null;
}

export interface LedgerNewLot {
  productId: string;
  code: string;
  expiresOn: string | null;
  manufacturedOn: string | null;
  supplierPartyId: string | null;
}

export interface LedgerReservationRow {
  id: string;
  locationId: string;
  productId: string;
  lotId: string | null;
  qtyMilli: number;
  ownerKind: string;
  ownerId: string;
  ownerLineId: string;
}

export interface CompanyStockRow {
  productId: string;
  qtyMilli: number;
  valueCents: number;
  costUnknown: boolean;
  minStockMilli: number | null;
}

export interface UnitBalanceRow {
  businessUnitId: string;
  productId: string;
  qtyMilli: number;
}

export interface LocationBalanceRow {
  id: string;
  locationId: string;
  productId: string;
  lotId: string | null;
  lotCode: string | null;
  lotExpiresOn: string | null;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
}

export interface StoredMovementRow {
  id: string;
  kind: StockMovementKind;
  productId: string;
  locationId: string | null;
  lotId: string | null;
  businessUnitId: string | null;
  /** Com sinal. */
  qtyMilli: number;
  /** Com sinal. */
  valueCents: number;
  resultingStockMilli: number;
  resultingValueCents: number | null;
  /** Saldo da unidade depois do movimento (nulo sem unidade). */
  resultingUnitMilli: number | null;
  effectKey: string | null;
  fingerprint: string | null;
  reversesMovementId: string | null;
  returnedMovementId: string | null;
  originKind: string | null;
  originId: string | null;
  originLineId: string | null;
  reason: string | null;
  createdAt: string;
}

/** Já devolvido/estornado de uma original (somas em valor absoluto). */
export interface ReturnedTotals {
  qtyMilli: number;
  valueCents: number;
  reversed: boolean;
}

export interface NewMovementRow {
  kind: StockMovementKind;
  productId: string;
  locationId: string;
  lotId: string | null;
  businessUnitId: string | null;
  /** Com sinal. */
  qtyMilli: number;
  /** Com sinal. */
  valueCents: number;
  previousStockMilli: number;
  resultingStockMilli: number;
  previousValueCents: number;
  resultingValueCents: number;
  previousUnitMilli: number | null;
  resultingUnitMilli: number | null;
  originKind: string;
  originId: string;
  originLineId: string | null;
  reversesMovementId: string | null;
  returnedMovementId: string | null;
  effectKey: string;
  fingerprint: string;
  reason: string;
  actorId: string;
  saleId: string | null;
}

export interface LocationKey {
  locationId: string;
  productId: string;
  lotId: string | null;
}

export interface LocationPair {
  locationId: string;
  productId: string;
}

/** `businessTimeZone` (FUSO-EMPRESA): o fuso da empresa na transação recebida, sem trava; sem ele (memória), o padrão. */
export interface StockLedgerRepository<Tx> extends BusinessTimeZoneSource<Tx> {
  loadProducts(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>>;
  loadLocations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>>;
  loadLots(tx: Tx, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>>;
  loadMovements(tx: Tx, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, StoredMovementRow>>;
  /**
   * Depois de T2 e antes de T3: os depósitos citados, `FOR SHARE` (ordem por id). Segura a corrida com a desativação do
   * depósito (que trava a linha `FOR UPDATE`): ou a desativação espera o movimento e é recusada pelo saldo, ou o movimento
   * espera e vê o depósito inativo.
   */
  lockLocations(tx: Tx, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>>;
  /** Σ em mãos de TODOS os depósitos × lotes por produto (sem trava; chamado com T3 já travado). */
  sumOnHandByProduct(tx: Tx, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, number>>;
  /** T2: reservas ATIVAS dos donos citados, `FOR UPDATE`, ordem por id. */
  lockReservations(tx: Tx, scope: InventoryScope, owners: ReadonlyArray<{ kind: string; id: string; lineId: string }>): Promise<LedgerReservationRow[]>;
  /** T2: cria os lotes que faltam (`ON CONFLICT DO NOTHING`, ordem produto, código). */
  insertLots(tx: Tx, scope: InventoryScope, actorId: string, lots: readonly LedgerNewLot[]): Promise<void>;
  findLotsByCode(tx: Tx, scope: InventoryScope, keys: ReadonlyArray<{ productId: string; code: string }>): Promise<LedgerLotRow[]>;
  /** T3: cria a linha zerada que falta e trava (`product_id` crescente). */
  lockCompanyStock(tx: Tx, scope: InventoryScope, actorId: string, products: readonly LedgerProductRow[]): Promise<Map<string, CompanyStockRow>>;
  /** T4: cria a linha zerada que falta e trava (`business_unit_id, product_id`). Chave `${unit}|${product}`. */
  lockUnitBalances(tx: Tx, scope: InventoryScope, actorId: string, keys: ReadonlyArray<{ businessUnitId: string; productId: string }>): Promise<Map<string, UnitBalanceRow>>;
  /** Leitura SEM trava das linhas (depósito, produto): lotes candidatos (FEFO da transferência). */
  peekLocationBalances(tx: Tx, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]>;
  /** T5: cria as linhas exatas que faltam (zeradas) e trava as exatas + todas as linhas dos pares (FEFO). */
  lockLocationBalances(tx: Tx, scope: InventoryScope, actorId: string, exact: readonly LocationKey[], pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]>;
  /** Movimentos do caminho novo com a chave (e com `<chave>#n` do FEFO repartido). */
  findMovementsByEffectKeys(tx: Tx, scope: InventoryScope, keys: readonly string[]): Promise<StoredMovementRow[]>;
  returnedTotals(tx: Tx, scope: InventoryScope, originalIds: readonly string[]): Promise<Map<string, ReturnedTotals>>;
  /** Última posição não zerada do caminho novo (sobra com saldo zero, ADR-0007 §2.6 (2)). */
  lastNonZeroPosition(tx: Tx, scope: InventoryScope, productId: string): Promise<StockPosition | null>;
  insertMovement(tx: Tx, scope: InventoryScope, row: NewMovementRow): Promise<{ id: string }>;
  updateCompanyStock(tx: Tx, scope: InventoryScope, actorId: string, productId: string, position: StockPosition, costUnknown: boolean): Promise<void>;
  updateUnitBalance(tx: Tx, scope: InventoryScope, actorId: string, businessUnitId: string, productId: string, qtyMilli: number): Promise<void>;
  updateLocationBalance(tx: Tx, scope: InventoryScope, actorId: string, balanceId: string, onHandMilli: number, reservedMilli: number): Promise<void>;
  markReservationConsumed(tx: Tx, scope: InventoryScope, actorId: string, reservationId: string): Promise<void>;
  /** Leituras da porta (sem trava). */
  readLocationBalances(tx: Tx, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]>;
  readCompanyStock(tx: Tx, scope: InventoryScope, productId: string): Promise<CompanyStockRow | null>;
  /**
   * Depósito padrão de venda da unidade (nula = da empresa). Se a empresa NÃO tem nenhum depósito daquela unidade (empresa
   * ou unidade criada depois da abertura da F5-B1), cria o mesmo que a abertura cria (PRINCIPAL / UN-<código>, padrão de
   * venda) — ver `resolveDefaultSalesLocation` no serviço. Tem depósito mas nenhum padrão → `null`.
   */
  defaultSalesLocation(tx: Tx, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow | null>;
  /** Movimento (qualquer caminho) com a chave EXATA — idempotência do caminho antigo (antes da B2). */
  movementByExactEffectKey(tx: Tx, scope: InventoryScope, effectKey: string): Promise<StoredMovementRow | null>;
  /** Movimentos de um tipo com a chave exata (legado) ou `<chave>:…` (caminho novo do PDV antigo delegado), por chave e id. */
  movementsByEffectPrefix(tx: Tx, scope: InventoryScope, kind: StockMovementKind, effectKey: string): Promise<StoredMovementRow[]>;
  /** Saldo da unidade (sem trava; 0 sem linha). */
  readUnitStock(tx: Tx, scope: InventoryScope, businessUnitId: string, productId: string): Promise<number>;
  /** Todos os depósitos da empresa (leitura das rotas; a rota filtra pelas unidades do usuário). */
  allLocations(tx: Tx, scope: InventoryScope): Promise<LedgerLocationRow[]>;
  /** Saldos por depósito × lote (rota `GET balances`), ordem total e paginação. */
  listBalances(tx: Tx, scope: InventoryScope, filter: BalanceListFilter): Promise<{ rows: BalanceListRow[]; total: number }>;
  /** Extrato do caminho novo (rota `GET movements`), `created_at DESC, id DESC`, cursor. */
  listMovementsPage(tx: Tx, scope: InventoryScope, filter: MovementListFilter): Promise<KardexRow[]>;
  /** Traduz erro do banco para o domínio (impasse/serialização/23505 → INVENTORY_CONCURRENT_UPDATE). */
  translateError(error: unknown): unknown;
}

export interface BalanceListFilter {
  /** Depósitos que a pessoa enxerga (a rota já filtrou pelas unidades dela). */
  locationIds: readonly string[];
  productId?: string;
  lotId?: string;
  belowMinimum?: boolean;
  /** FIX-O11A (triagem O10, I1-c): produtos em contagem cega para quem conta — o filtro `belowMinimum` não vale para eles (`'all'`: para nenhum). */
  belowMinimumExempt?: 'all' | readonly string[];
  limit: number;
  offset: number;
}

export interface BalanceListRow {
  locationId: string;
  locationCode: string;
  businessUnitId: string | null;
  productId: string;
  productName: string;
  lotId: string | null;
  lotCode: string | null;
  expiresOn: string | null;
  onHandMilli: number;
  reservedMilli: number;
  blockedMilli: number;
  companyQtyMilli: number;
  companyValueCents: number;
  costUnknown: boolean;
  minStockMilli: number | null;
}

export interface MovementListFilter {
  locationIds: readonly string[];
  productId?: string;
  /** Cursor da página anterior: instante (texto do banco, precisão total) e id. */
  before?: { createdAt: string; id: string };
  limit: number;
}

export type KardexRow = StoredMovementRow & { createdAtCursor: string; previousStockMilli: number };

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

/**
 * Transação do Drizzle — SÓ transação (junção O3, auditoria F5-O2): o razão trava linhas (`FOR UPDATE`/`FOR SHARE`) e grava
 * em várias tabelas, o que só é atômico numa transação; o caminho antigo do PDV também roda dentro de `withTenantScope`.
 */
export type LedgerSqlClient = DatabaseTransaction;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | null | undefined): value is string => typeof value === 'string' && UUID.test(value);
const list = (values: readonly string[]): SQL => sql.join(values.map((value) => sql`${value}`), sql`, `);
// FIX-F5-O3b (B2): `uuidList` (lista de UUID como UM parâmetro `uuid[]`) vem de `sql-lists.ts`, sem cópia aqui.
const qty = (text: unknown): number => numericToQtyMilli(String(text));
const cents = (text: unknown): number => {
  const value = typeof text === 'string' ? text : String(text);
  if (!/^-?\d+$/u.test(value)) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'Valor de estoque lido do banco fora do formato de centavos inteiros.');
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new InventoryLedgerError('INVENTORY_LEDGER_INCONSISTENT', 'Valor de estoque lido do banco acima do limite seguro de centavos.');
  return number;
};
const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const compareKey = (left: string | null, right: string | null) => (left === right ? 0 : left === null ? -1 : right === null ? 1 : left < right ? -1 : 1);
const lower = (value: string) => value.toLowerCase();

function toMovement(row: Record<string, unknown>): StoredMovementRow {
  return {
    id: String(row.id),
    kind: String(row.movement_type) as StockMovementKind,
    productId: String(row.product_id),
    locationId: text(row.location_id),
    lotId: text(row.lot_id),
    businessUnitId: text(row.business_unit_id),
    qtyMilli: qty(row.quantity),
    valueCents: cents(row.value_cents),
    resultingStockMilli: qty(row.resulting_stock),
    resultingValueCents: row.resulting_value_cents === null || row.resulting_value_cents === undefined ? null : cents(row.resulting_value_cents),
    resultingUnitMilli: row.resulting_unit_stock === null || row.resulting_unit_stock === undefined ? null : qty(row.resulting_unit_stock),
    effectKey: text(row.effect_key),
    fingerprint: text(row.fingerprint),
    reversesMovementId: text(row.reverses_movement_id),
    returnedMovementId: text(row.returned_movement_id),
    originKind: text(row.origin_kind),
    originId: text(row.origin_id),
    originLineId: text(row.origin_line_id),
    reason: text(row.reason),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

const MOVEMENT_COLUMNS = sql`m.id::text AS id, m.movement_type, m.product_id::text AS product_id, m.location_id::text AS location_id,
  m.lot_id::text AS lot_id, m.business_unit_id::text AS business_unit_id, m.quantity::text AS quantity, m.value_cents::text AS value_cents,
  m.resulting_stock::text AS resulting_stock, m.resulting_value_cents::text AS resulting_value_cents,
  m.resulting_unit_stock::text AS resulting_unit_stock, m.effect_key, m.fingerprint,
  m.reverses_movement_id::text AS reverses_movement_id, m.returned_movement_id::text AS returned_movement_id, m.origin_kind, m.origin_id,
  m.origin_line_id, m.reason, m.created_at`;

function toBalance(row: Record<string, unknown>): LocationBalanceRow {
  return {
    id: String(row.id),
    locationId: String(row.location_id),
    productId: String(row.product_id),
    lotId: text(row.lot_id),
    lotCode: text(row.lot_code),
    lotExpiresOn: text(row.expires_on),
    onHandMilli: qty(row.on_hand),
    reservedMilli: qty(row.reserved),
    blockedMilli: qty(row.blocked),
  };
}

const BALANCE_COLUMNS = sql`b.id::text AS id, b.location_id::text AS location_id, b.product_id::text AS product_id, b.lot_id::text AS lot_id,
  b.on_hand::text AS on_hand, b.reserved::text AS reserved, b.blocked::text AS blocked, l.code AS lot_code, l.expires_on::text AS expires_on`;

function pairCondition(pairs: readonly LocationPair[]): SQL {
  return sql.join(pairs.map((pair) => sql`(b.location_id = ${pair.locationId}::uuid AND b.product_id = ${pair.productId}::uuid)`), sql` OR `);
}

function sortLocationKeys<T extends LocationKey>(keys: readonly T[]): T[] {
  return [...keys].sort((left, right) => compareKey(lower(left.locationId), lower(right.locationId))
    || compareKey(lower(left.productId), lower(right.productId))
    || compareKey(left.lotId === null ? null : lower(left.lotId), right.lotId === null ? null : lower(right.lotId)));
}

export class PostgresStockLedgerRepository implements StockLedgerRepository<LedgerSqlClient> {
  async businessTimeZone(tx: LedgerSqlClient, scope: InventoryScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async loadProducts(tx: LedgerSqlClient, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, LedgerProductRow>> {
    const ids = [...new Set(productIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT i.id::text AS product_id, i.id::text AS item_id, NULL::text AS variant_id, i.type, i.name, i.tracks_lots, i.tracks_expiry
        FROM public.catalog_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.id = ANY(${uuidList(ids)})
      UNION ALL
      SELECT v.id::text AS product_id, v.item_id::text AS item_id, v.id::text AS variant_id, i.type, i.name, i.tracks_lots, i.tracks_expiry
        FROM public.catalog_item_variants AS v
        JOIN public.catalog_items AS i ON i.id = v.item_id AND i.tenant_id = v.tenant_id AND i.company_id = v.company_id
       WHERE v.tenant_id = ${scope.tenantId} AND v.company_id = ${scope.companyId} AND v.id = ANY(${uuidList(ids)})
    `);
    return new Map(rowsOf(result).map((row) => [String(row.product_id), {
      productId: String(row.product_id),
      itemId: String(row.item_id),
      variantId: text(row.variant_id),
      type: row.type === 'servico' ? 'servico' : row.type === 'kit' ? 'kit' : 'produto',
      name: String(row.name),
      tracksLots: row.tracks_lots === true,
      tracksExpiry: row.tracks_expiry === true,
    } satisfies LedgerProductRow]));
  }

  async loadLocations(tx: LedgerSqlClient, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    const ids = [...new Set(locationIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT id::text AS id, code, business_unit_id::text AS business_unit_id, active, is_default_for_sales
        FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${uuidList(ids)})
    `);
    return new Map(rowsOf(result).map((row) => [String(row.id), toLocation(row)]));
  }

  async loadLots(tx: LedgerSqlClient, scope: InventoryScope, lotIds: readonly string[]): Promise<Map<string, LedgerLotRow>> {
    const ids = [...new Set(lotIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT id::text AS id, product_id::text AS product_id, code, expires_on::text AS expires_on, manufactured_on::text AS manufactured_on,
             supplier_party_id::text AS supplier_party_id
        FROM public.inventory_lots
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${uuidList(ids)})
    `);
    return new Map(rowsOf(result).map((row) => [String(row.id), toLot(row)]));
  }

  async loadMovements(tx: LedgerSqlClient, scope: InventoryScope, movementIds: readonly string[]): Promise<Map<string, StoredMovementRow>> {
    const ids = [...new Set(movementIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT ${MOVEMENT_COLUMNS} FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.id = ANY(${uuidList(ids)})
    `);
    return new Map(rowsOf(result).map((row) => [String(row.id), toMovement(row)]));
  }

  async lockLocations(tx: LedgerSqlClient, scope: InventoryScope, locationIds: readonly string[]): Promise<Map<string, LedgerLocationRow>> {
    const ids = [...new Set(locationIds)].filter(isUuid).sort();
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT id::text AS id, code, business_unit_id::text AS business_unit_id, active, is_default_for_sales
        FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ANY(${uuidList(ids)})
       ORDER BY id
       FOR SHARE
    `);
    return new Map(rowsOf(result).map((row) => [String(row.id), toLocation(row)]));
  }

  async sumOnHandByProduct(tx: LedgerSqlClient, scope: InventoryScope, productIds: readonly string[]): Promise<Map<string, number>> {
    const ids = [...new Set(productIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT product_id::text AS product_id, SUM(on_hand)::text AS on_hand
        FROM public.inventory_location_balances
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${uuidList(ids)})
       GROUP BY product_id
    `);
    return new Map(rowsOf(result).map((row) => [String(row.product_id), qty(row.on_hand)]));
  }

  async lockReservations(tx: LedgerSqlClient, scope: InventoryScope, owners: ReadonlyArray<{ kind: string; id: string; lineId: string }>): Promise<LedgerReservationRow[]> {
    if (owners.length === 0) return [];
    const condition = sql.join(owners.map((owner) => sql`(owner_kind = ${owner.kind} AND owner_id = ${owner.id} AND owner_line_id = ${owner.lineId})`), sql` OR `);
    const result = await tx.execute(sql`
      SELECT id::text AS id, location_id::text AS location_id, product_id::text AS product_id, lot_id::text AS lot_id, quantity::text AS quantity,
             owner_kind, owner_id, owner_line_id
        FROM public.inventory_reservations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND status = 'ativa' AND (${condition})
       ORDER BY id
       FOR UPDATE
    `);
    return rowsOf(result).map((row) => ({
      id: String(row.id), locationId: String(row.location_id), productId: String(row.product_id), lotId: text(row.lot_id), qtyMilli: qty(row.quantity),
      ownerKind: String(row.owner_kind), ownerId: String(row.owner_id), ownerLineId: String(row.owner_line_id),
    }));
  }

  async insertLots(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, lots: readonly LedgerNewLot[]): Promise<void> {
    if (lots.length === 0) return;
    const ordered = [...lots].sort((left, right) => compareKey(lower(left.productId), lower(right.productId)) || compareKey(left.code, right.code));
    await tx.execute(sql`
      INSERT INTO public.inventory_lots (tenant_id, company_id, product_id, code, expires_on, manufactured_on, supplier_party_id, created_by, updated_by)
      VALUES ${sql.join(ordered.map((lot) => sql`(${scope.tenantId}, ${scope.companyId}, ${lot.productId}::uuid, ${lot.code}, ${lot.expiresOn}::date,
        ${lot.manufacturedOn}::date, ${lot.supplierPartyId}::uuid, ${actorId}, ${actorId})`), sql`, `)}
      ON CONFLICT (tenant_id, company_id, product_id, code) DO NOTHING
    `);
  }

  async findLotsByCode(tx: LedgerSqlClient, scope: InventoryScope, keys: ReadonlyArray<{ productId: string; code: string }>): Promise<LedgerLotRow[]> {
    if (keys.length === 0) return [];
    const condition = sql.join(keys.map((key) => sql`(product_id = ${key.productId}::uuid AND code = ${key.code})`), sql` OR `);
    const result = await tx.execute(sql`
      SELECT id::text AS id, product_id::text AS product_id, code, expires_on::text AS expires_on, manufactured_on::text AS manufactured_on,
             supplier_party_id::text AS supplier_party_id
        FROM public.inventory_lots
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND (${condition})
    `);
    return rowsOf(result).map(toLot);
  }

  async lockCompanyStock(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, products: readonly LedgerProductRow[]): Promise<Map<string, CompanyStockRow>> {
    const unique = [...new Map(products.map((product) => [product.productId, product])).values()]
      .sort((left, right) => compareKey(lower(left.productId), lower(right.productId)));
    if (unique.length === 0) return new Map();
    await tx.execute(sql`
      INSERT INTO public.inventory_item_stock (tenant_id, company_id, product_id, item_id, variant_id, stock, created_by, updated_by)
      VALUES ${sql.join(unique.map((product) => sql`(${scope.tenantId}, ${scope.companyId}, ${product.productId}::uuid, ${product.itemId}::uuid,
        ${product.variantId}::uuid, 0, ${actorId}, ${actorId})`), sql`, `)}
      ON CONFLICT (tenant_id, company_id, product_id) DO NOTHING
    `);
    const result = await tx.execute(sql`
      SELECT product_id::text AS product_id, stock::text AS stock, stock_value_cents::text AS stock_value_cents, cost_unknown, min_stock::text AS min_stock
        FROM public.inventory_item_stock
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ANY(${uuidList(unique.map((product) => product.productId))})
       ORDER BY product_id
       FOR UPDATE
    `);
    return new Map(rowsOf(result).map((row) => [String(row.product_id), toCompany(row)]));
  }

  async lockUnitBalances(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, keys: ReadonlyArray<{ businessUnitId: string; productId: string }>): Promise<Map<string, UnitBalanceRow>> {
    const unique = [...new Map(keys.map((key) => [`${key.businessUnitId}|${key.productId}`, key])).values()]
      .sort((left, right) => compareKey(lower(left.businessUnitId), lower(right.businessUnitId)) || compareKey(lower(left.productId), lower(right.productId)));
    if (unique.length === 0) return new Map();
    await tx.execute(sql`
      INSERT INTO public.inventory_stock_balances (tenant_id, company_id, business_unit_id, product_id, stock, updated_by, created_at, updated_at)
      VALUES ${sql.join(unique.map((key) => sql`(${scope.tenantId}, ${scope.companyId}, ${key.businessUnitId}::uuid, ${key.productId}::uuid, 0, ${actorId}, now(), now())`), sql`, `)}
      ON CONFLICT (tenant_id, company_id, business_unit_id, product_id) DO NOTHING
    `);
    const condition = sql.join(unique.map((key) => sql`(business_unit_id = ${key.businessUnitId}::uuid AND product_id = ${key.productId}::uuid)`), sql` OR `);
    const result = await tx.execute(sql`
      SELECT business_unit_id::text AS business_unit_id, product_id::text AS product_id, stock::text AS stock
        FROM public.inventory_stock_balances
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND (${condition})
       ORDER BY business_unit_id, product_id
       FOR UPDATE
    `);
    return new Map(rowsOf(result).map((row) => [`${String(row.business_unit_id)}|${String(row.product_id)}`, {
      businessUnitId: String(row.business_unit_id), productId: String(row.product_id), qtyMilli: qty(row.stock),
    }]));
  }

  async peekLocationBalances(tx: LedgerSqlClient, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    return this.readLocationBalances(tx, scope, pairs);
  }

  async readLocationBalances(tx: LedgerSqlClient, scope: InventoryScope, pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    const valid = pairs.filter((pair) => isUuid(pair.locationId) && isUuid(pair.productId));
    if (valid.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT ${BALANCE_COLUMNS}
        FROM public.inventory_location_balances AS b
        LEFT JOIN public.inventory_lots AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.lot_id
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND (${pairCondition(valid)})
       ORDER BY b.location_id, b.product_id, b.lot_id NULLS FIRST
    `);
    return rowsOf(result).map(toBalance);
  }

  async lockLocationBalances(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, exact: readonly LocationKey[], pairs: readonly LocationPair[]): Promise<LocationBalanceRow[]> {
    const keys = sortLocationKeys([...new Map(exact.map((key) => [`${key.locationId}|${key.productId}|${key.lotId ?? ''}`, key])).values()]);
    if (keys.length > 0) {
      await tx.execute(sql`
        INSERT INTO public.inventory_location_balances (tenant_id, company_id, location_id, product_id, lot_id, on_hand, created_by, updated_by)
        VALUES ${sql.join(keys.map((key) => sql`(${scope.tenantId}, ${scope.companyId}, ${key.locationId}::uuid, ${key.productId}::uuid, ${key.lotId}::uuid, 0, ${actorId}, ${actorId})`), sql`, `)}
        ON CONFLICT ON CONSTRAINT inventory_location_balances_key DO NOTHING
      `);
    }
    const conditions = [
      ...keys.map((key) => sql`(b.location_id = ${key.locationId}::uuid AND b.product_id = ${key.productId}::uuid AND b.lot_id IS NOT DISTINCT FROM ${key.lotId}::uuid)`),
      ...(pairs.length > 0 ? [sql`(${pairCondition(pairs)})`] : []),
    ];
    if (conditions.length === 0) return [];
    const result = await tx.execute(sql`
      SELECT ${BALANCE_COLUMNS}
        FROM public.inventory_location_balances AS b
        LEFT JOIN public.inventory_lots AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.lot_id
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND (${sql.join(conditions, sql` OR `)})
       ORDER BY b.location_id, b.product_id, b.lot_id NULLS FIRST
       FOR UPDATE OF b
    `);
    return rowsOf(result).map(toBalance);
  }

  async findMovementsByEffectKeys(tx: LedgerSqlClient, scope: InventoryScope, keys: readonly string[]): Promise<StoredMovementRow[]> {
    if (keys.length === 0) return [];
    const direct = await tx.execute(sql`
      SELECT ${MOVEMENT_COLUMNS} FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.location_id IS NOT NULL
         AND m.effect_key IN (${list([...keys, ...keys.map((key) => `${key}#1`)])})
    `);
    const rows = rowsOf(direct).map(toMovement);
    const split = [...new Set(rows.filter((row) => row.effectKey?.endsWith('#1')).map((row) => row.effectKey!.slice(0, -2)))];
    for (const key of split) {
      const escaped = key.replace(/[\\%_]/gu, (character) => `\\${character}`);
      const more = await tx.execute(sql`
        SELECT ${MOVEMENT_COLUMNS} FROM public.inventory_stock_movements AS m
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.location_id IS NOT NULL
           AND m.effect_key LIKE ${`${escaped}#%`} AND m.effect_key <> ${`${key}#1`}
      `);
      rows.push(...rowsOf(more).map(toMovement));
    }
    return rows;
  }

  async returnedTotals(tx: LedgerSqlClient, scope: InventoryScope, originalIds: readonly string[]): Promise<Map<string, ReturnedTotals>> {
    const ids = [...new Set(originalIds)].filter(isUuid);
    if (ids.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT COALESCE(m.returned_movement_id, m.reverses_movement_id)::text AS original_id,
             SUM(abs(m.quantity))::text AS quantity, SUM(abs(m.value_cents))::text AS value_cents,
             bool_or(m.reverses_movement_id IS NOT NULL) AS reversed
        FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId}
         AND (m.returned_movement_id = ANY(${uuidList(ids)}) OR m.reverses_movement_id = ANY(${uuidList(ids)}))
       GROUP BY 1
    `);
    return new Map(rowsOf(result).map((row) => [String(row.original_id), {
      qtyMilli: qty(row.quantity), valueCents: cents(row.value_cents), reversed: row.reversed === true,
    }]));
  }

  async lastNonZeroPosition(tx: LedgerSqlClient, scope: InventoryScope, productId: string): Promise<StockPosition | null> {
    const result = await tx.execute(sql`
      SELECT resulting_stock::text AS resulting_stock, resulting_value_cents::text AS resulting_value_cents
        FROM public.inventory_stock_movements
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ${productId}::uuid
         AND location_id IS NOT NULL AND resulting_stock > 0
       ORDER BY created_at DESC, id DESC
       LIMIT 1
    `);
    const row = rowsOf(result)[0];
    return row ? { qtyMilli: qty(row.resulting_stock), valueCents: cents(row.resulting_value_cents) } : null;
  }

  async insertMovement(tx: LedgerSqlClient, scope: InventoryScope, row: NewMovementRow): Promise<{ id: string }> {
    const id = randomUUID();
    await tx.execute(sql`
      INSERT INTO public.inventory_stock_movements (
        id, tenant_id, company_id, product_id, sale_id, business_unit_id, movement_type, quantity, previous_stock, resulting_stock,
        previous_unit_stock, resulting_unit_stock, location_id, lot_id, value_cents, previous_value_cents, resulting_value_cents,
        origin_kind, origin_id, origin_line_id, reverses_movement_id, returned_movement_id, fingerprint, reason, effect_key, created_by, created_at
      ) VALUES (
        ${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${row.productId}::uuid, ${row.saleId}::uuid, ${row.businessUnitId}::uuid, ${row.kind},
        ${quantityToDecimalString(row.qtyMilli)}::numeric, ${quantityToDecimalString(row.previousStockMilli)}::numeric,
        ${quantityToDecimalString(row.resultingStockMilli)}::numeric,
        ${row.previousUnitMilli === null ? null : quantityToDecimalString(row.previousUnitMilli)}::numeric,
        ${row.resultingUnitMilli === null ? null : quantityToDecimalString(row.resultingUnitMilli)}::numeric,
        ${row.locationId}::uuid, ${row.lotId}::uuid, ${String(row.valueCents)}::bigint, ${String(row.previousValueCents)}::bigint,
        ${String(row.resultingValueCents)}::bigint, ${row.originKind}, ${row.originId}, ${row.originLineId}, ${row.reversesMovementId}::uuid,
        ${row.returnedMovementId}::uuid, ${row.fingerprint}, ${row.reason}, ${row.effectKey}, ${row.actorId}, clock_timestamp()
      )
    `);
    return { id };
  }

  async updateCompanyStock(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, productId: string, position: StockPosition, costUnknown: boolean): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_item_stock
         SET stock = ${quantityToDecimalString(position.qtyMilli)}::numeric, stock_value_cents = ${String(position.valueCents)}::bigint,
             cost_unknown = ${costUnknown}, updated_by = ${actorId}, updated_at = now()
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ${productId}::uuid
    `);
  }

  async updateUnitBalance(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, businessUnitId: string, productId: string, qtyMilli: number): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_stock_balances
         SET stock = ${quantityToDecimalString(qtyMilli)}::numeric, updated_by = ${actorId}, updated_at = now()
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND business_unit_id = ${businessUnitId}::uuid AND product_id = ${productId}::uuid
    `);
  }

  async updateLocationBalance(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, balanceId: string, onHandMilli: number, reservedMilli: number): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_location_balances
         SET on_hand = ${quantityToDecimalString(onHandMilli)}::numeric, reserved = ${quantityToDecimalString(reservedMilli)}::numeric, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${balanceId}::uuid
    `);
  }

  async markReservationConsumed(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, reservationId: string): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_reservations
         SET status = 'consumida', consumed_at = now(), updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${reservationId}::uuid AND status = 'ativa'
    `);
  }

  async readCompanyStock(tx: LedgerSqlClient, scope: InventoryScope, productId: string): Promise<CompanyStockRow | null> {
    if (!isUuid(productId)) return null;
    const result = await tx.execute(sql`
      SELECT product_id::text AS product_id, stock::text AS stock, stock_value_cents::text AS stock_value_cents, cost_unknown, min_stock::text AS min_stock
        FROM public.inventory_item_stock
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND product_id = ${productId}::uuid
    `);
    const row = rowsOf(result)[0];
    return row ? toCompany(row) : null;
  }

  async defaultSalesLocation(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, businessUnitId: string | null): Promise<LedgerLocationRow | null> {
    const unit = businessUnitId && isUuid(businessUnitId) ? businessUnitId : null;
    if (businessUnitId && !unit) return null;
    const find = async () => rowsOf(await tx.execute(sql`
      SELECT id::text AS id, code, business_unit_id::text AS business_unit_id, active, is_default_for_sales
        FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND business_unit_id IS NOT DISTINCT FROM ${unit}::uuid
       ORDER BY is_default_for_sales DESC, code, id
    `));
    let rows = await find();
    // F7-FIX-SEG-2 (SEG2-2): consulta não cria o depósito. Ele nasceria vazio: a prévia responde por ele, com um id que não existe em lugar nenhum.
    if (rows.length === 0 && isDatabaseReadOnly()) {
      const code = unit === null ? 'PRINCIPAL' : rowsOf(await tx.execute(sql`
        SELECT 'UN-' || code AS code FROM public.business_units WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${unit}::uuid
      `))[0]?.code;
      return code === undefined ? null : { id: UNCREATED_LOCATION_ID, code: String(code), businessUnitId: unit, active: true, isDefaultForSales: true };
    }
    if (rows.length === 0) {
      // Empresa/unidade criada depois da abertura da F5-B1: o mesmo depósito que a abertura cria (e só quando não há
      // NENHUM depósito daquela unidade). Concorrência: o índice de código único segura; a outra transação espera e relê.
      if (unit === null) {
        await tx.execute(sql`
          INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active, legacy_source, created_by, updated_by)
          VALUES (${scope.tenantId}, ${scope.companyId}, NULL, 'PRINCIPAL', 'Depósito principal', true, true, 'f5-b2-provisao', ${actorId}, ${actorId})
          ON CONFLICT DO NOTHING
        `);
      } else {
        await tx.execute(sql`
          INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, is_default_for_sales, active, legacy_source, created_by, updated_by)
          SELECT unit.tenant_id, unit.company_id, unit.id, 'UN-' || unit.code, pg_catalog.left('Depósito ' || unit.name, 120), true, true, 'f5-b2-provisao', ${actorId}, ${actorId}
            FROM public.business_units AS unit
           WHERE unit.tenant_id = ${scope.tenantId} AND unit.company_id = ${scope.companyId} AND unit.id = ${unit}::uuid
          ON CONFLICT DO NOTHING
        `);
      }
      rows = await find();
    }
    const chosen = rows.find((row) => row.is_default_for_sales === true);
    return chosen ? toLocation(chosen) : null;
  }

  async movementByExactEffectKey(tx: LedgerSqlClient, scope: InventoryScope, effectKey: string): Promise<StoredMovementRow | null> {
    const result = await tx.execute(sql`
      SELECT ${MOVEMENT_COLUMNS} FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.effect_key = ${effectKey}
       ORDER BY m.created_at, m.id
       LIMIT 1
    `);
    const row = rowsOf(result)[0];
    return row ? toMovement(row) : null;
  }

  async movementsByEffectPrefix(tx: LedgerSqlClient, scope: InventoryScope, kind: StockMovementKind, effectKey: string): Promise<StoredMovementRow[]> {
    const pattern = `${effectKey.replace(/[\\%_]/gu, (character) => `\\${character}`)}:%`;
    const result = await tx.execute(sql`
      SELECT ${MOVEMENT_COLUMNS} FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.movement_type = ${kind}
         AND (m.effect_key = ${effectKey} OR m.effect_key LIKE ${pattern})
       ORDER BY m.effect_key, m.id
    `);
    return rowsOf(result).map(toMovement);
  }

  async readUnitStock(tx: LedgerSqlClient, scope: InventoryScope, businessUnitId: string, productId: string): Promise<number> {
    if (!isUuid(businessUnitId) || !isUuid(productId)) return 0;
    const result = await tx.execute(sql`
      SELECT stock::text AS stock FROM public.inventory_stock_balances
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND business_unit_id = ${businessUnitId}::uuid AND product_id = ${productId}::uuid
    `);
    const row = rowsOf(result)[0];
    return row ? qty(row.stock) : 0;
  }

  async allLocations(tx: LedgerSqlClient, scope: InventoryScope): Promise<LedgerLocationRow[]> {
    const result = await tx.execute(sql`
      SELECT id::text AS id, code, business_unit_id::text AS business_unit_id, active, is_default_for_sales
        FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
       ORDER BY business_unit_id NULLS FIRST, code, id
    `);
    return rowsOf(result).map(toLocation);
  }

  async listBalances(tx: LedgerSqlClient, scope: InventoryScope, filter: BalanceListFilter): Promise<{ rows: BalanceListRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const product = filter.productId && isUuid(filter.productId) ? sql`AND b.product_id = ${filter.productId}::uuid` : filter.productId ? sql`AND FALSE` : sql``;
    const lot = filter.lotId && isUuid(filter.lotId) ? sql`AND b.lot_id = ${filter.lotId}::uuid` : filter.lotId ? sql`AND FALSE` : sql``;
    const exempt = filter.belowMinimumExempt === 'all' ? null : (filter.belowMinimumExempt ?? []).filter(isUuid);
    const below = !filter.belowMinimum || exempt === null ? sql`` : exempt.length > 0
      ? sql`AND ((s.min_stock IS NOT NULL AND s.min_stock > 0 AND s.stock <= s.min_stock) OR b.product_id = ANY(${uuidList(exempt)}))`
      : sql`AND s.min_stock IS NOT NULL AND s.min_stock > 0 AND s.stock <= s.min_stock`;
    const fromWhere = sql`FROM public.inventory_location_balances AS b
        JOIN public.inventory_locations AS loc ON loc.tenant_id = b.tenant_id AND loc.company_id = b.company_id AND loc.id = b.location_id
        JOIN public.inventory_item_stock AS s ON s.tenant_id = b.tenant_id AND s.company_id = b.company_id AND s.product_id = b.product_id
        LEFT JOIN public.inventory_lots AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.lot_id
        LEFT JOIN public.catalog_items AS item ON item.tenant_id = b.tenant_id AND item.company_id = b.company_id AND item.id = b.product_id
        LEFT JOIN public.catalog_item_variants AS variant ON variant.tenant_id = b.tenant_id AND variant.company_id = b.company_id AND variant.id = b.product_id
        LEFT JOIN public.catalog_items AS variant_item ON variant_item.tenant_id = variant.tenant_id AND variant_item.company_id = variant.company_id AND variant_item.id = variant.item_id
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.location_id = ANY(${uuidList(locations)}) ${product} ${lot} ${below}`;
    const result = await tx.execute(sql`
      SELECT b.location_id::text AS location_id, loc.code AS location_code, loc.business_unit_id::text AS business_unit_id, b.product_id::text AS product_id,
             COALESCE(item.name, variant_item.name, '') AS product_name, b.lot_id::text AS lot_id, l.code AS lot_code, l.expires_on::text AS expires_on,
             b.on_hand::text AS on_hand, b.reserved::text AS reserved, b.blocked::text AS blocked, s.stock::text AS stock,
             s.stock_value_cents::text AS stock_value_cents, s.cost_unknown, s.min_stock::text AS min_stock, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY product_name, b.product_id, loc.code, b.location_id, l.expires_on NULLS LAST, b.lot_id NULLS FIRST
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    return {
      total: await pageTotal(tx, rows, filter.offset, fromWhere),
      rows: rows.map((row) => {
        const minimum = row.min_stock === null || row.min_stock === undefined ? null : qty(row.min_stock);
        return {
          locationId: String(row.location_id), locationCode: String(row.location_code), businessUnitId: text(row.business_unit_id), productId: String(row.product_id),
          productName: String(row.product_name), lotId: text(row.lot_id), lotCode: text(row.lot_code), expiresOn: text(row.expires_on), onHandMilli: qty(row.on_hand),
          reservedMilli: qty(row.reserved), blockedMilli: qty(row.blocked), companyQtyMilli: qty(row.stock), companyValueCents: cents(row.stock_value_cents),
          costUnknown: row.cost_unknown === true, minStockMilli: minimum !== null && minimum > 0 ? minimum : null,
        };
      }),
    };
  }

  async listMovementsPage(tx: LedgerSqlClient, scope: InventoryScope, filter: MovementListFilter): Promise<KardexRow[]> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return [];
    const product = filter.productId && isUuid(filter.productId) ? sql`AND m.product_id = ${filter.productId}::uuid` : filter.productId ? sql`AND FALSE` : sql``;
    const before = filter.before && isUuid(filter.before.id)
      ? sql`AND (m.created_at < ${filter.before.createdAt}::timestamptz OR (m.created_at = ${filter.before.createdAt}::timestamptz AND m.id < ${filter.before.id}::uuid))`
      : sql``;
    const result = await tx.execute(sql`
      SELECT ${MOVEMENT_COLUMNS}, m.previous_stock::text AS previous_stock, m.created_at::text AS created_at_cursor
        FROM public.inventory_stock_movements AS m
       WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.location_id = ANY(${uuidList(locations)}) ${product} ${before}
       ORDER BY m.created_at DESC, m.id DESC
       LIMIT ${filter.limit}
    `);
    return rowsOf(result).map((row) => ({ ...toMovement(row), createdAtCursor: String(row.created_at_cursor), previousStockMilli: qty(row.previous_stock) }));
  }

  translateError(error: unknown): unknown {
    return translateLedgerDatabaseError(error);
  }
}

function toLocation(row: Record<string, unknown>): LedgerLocationRow {
  return { id: String(row.id), code: String(row.code), businessUnitId: text(row.business_unit_id), active: row.active === true, isDefaultForSales: row.is_default_for_sales === true };
}

function toLot(row: Record<string, unknown>): LedgerLotRow {
  return {
    id: String(row.id), productId: String(row.product_id), code: String(row.code), expiresOn: text(row.expires_on), manufacturedOn: text(row.manufactured_on),
    supplierPartyId: text(row.supplier_party_id),
  };
}

function toCompany(row: Record<string, unknown>): CompanyStockRow {
  const minimum = row.min_stock === null || row.min_stock === undefined ? null : qty(row.min_stock);
  return {
    productId: String(row.product_id), qtyMilli: qty(row.stock), valueCents: cents(row.stock_value_cents), costUnknown: row.cost_unknown === true,
    minStockMilli: minimum !== null && minimum > 0 ? minimum : null,
  };
}

/** Código SQLSTATE do erro do driver (o Drizzle embrulha em `cause`). */
export function databaseErrorCode(error: unknown): string | undefined {
  const own = (error as { code?: unknown } | null)?.code;
  if (typeof own === 'string' && /^[0-9A-Z]{5}$/u.test(own)) return own;
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === 'string' ? cause : undefined;
}

function databaseErrorText(error: unknown): string {
  const parts = [(error as Error | null)?.message, (error as { cause?: Error } | null)?.cause?.message, (error as { cause?: { hint?: string } } | null)?.cause?.hint];
  return parts.filter((part): part is string => typeof part === 'string').join(' ');
}

/** Impasse, serialização e chave única repetida viram 409 INVENTORY_CONCURRENT_UPDATE (refazer cai na repetição). */
export function translateLedgerDatabaseError(error: unknown): unknown {
  if (error instanceof InventoryLedgerError) return error;
  const code = databaseErrorCode(error);
  if (code === '40P01' || code === '40001' || code === '55P03' || code === '23505') {
    return new InventoryLedgerError('INVENTORY_CONCURRENT_UPDATE', undefined, { databaseCode: code });
  }
  const detail = databaseErrorText(error);
  if (/INVENTORY_LOT_NOT_TRACKED/u.test(detail)) return new InventoryLedgerError('INVENTORY_LOT_NOT_TRACKED');
  if (/INVENTORY_LOT_EXPIRY_REQUIRED/u.test(detail)) return new InventoryLedgerError('INVENTORY_LOT_EXPIRY_REQUIRED');
  if (/INVENTORY_MOVEMENT_UNIT_MISMATCH|INVENTORY_LOCATION_NOT_FOUND/u.test(detail)) return new InventoryLedgerError('INVENTORY_LOCATION_NOT_FOUND');
  return error;
}
