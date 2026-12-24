/**
 * F5-B7: leitura dos indicadores. Tudo SOMADO NO BANCO (nada do razão vem linha a linha para a memória): uma linha por produto
 * do recorte, com teto (`limit` = teto + 1; o serviço recusa acima do teto). Só usa a transação recebida (nunca abre conexão;
 * `f5-sem-segunda-conexao.test.ts`) e nunca grava (a transação do Postgres é READ ONLY).
 *
 * Consumo do período (custo das saídas):
 *   saídas  `sale_output` (Vendas), `pos_sale` (PDV), `service_order_consume` (OS), `production_consume` (produção);
 *   voltas  `sale_reversal`, `pos_reversal`, `service_order_reversal` (estorno total e devolução parcial) e o `adjustment` que
 *           estorna um consumo de produção (R-F5-17) — anulam a saída;
 *   fora    transferência (`transfer_out`/`transfer_in`: muda de depósito, não sai da empresa), compra, devolução de compra,
 *           acabado da produção, ajuste e contagem (perda não é venda nem consumo), abertura e o legado sem depósito.
 * Abertura e fechamento saem do saldo ATUAL menos os movimentos do recorte desde o instante (o razão garante saldo = Σ razão;
 * a conferência da B2 vigia): só lê os movimentos desde o início do período, pelo índice (empresa, produto, instante).
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../../shared/src/quantity.js';
import { DEFAULT_BUSINESS_TIME_ZONE, readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { postgresBlindCounts } from '../counts/blind-counts.repository.js';
import { numericToFactor4 } from '../ledger/index.js';
import { uuidList } from '../ledger/sql-lists.js';
import { InventoryAnalyticsError } from './analytics.types.js';

import type { DatabaseService } from '../../database/index.js';
import type { InMemoryStockLedgerRepository, LedgerSqlClient } from '../ledger/index.js';
import type {
  AnalyticsLocation, InventoryAnalyticsBackend, InventoryAnalyticsRepository, InventoryScope, OpenPurchaseRow, ProductAggregateQuery, ProductAggregateRow,
} from './analytics.types.js';

export const CONSUMPTION_KINDS = ['sale_output', 'pos_sale', 'service_order_consume', 'production_consume'] as const;
export const CONSUMPTION_RETURN_KINDS = ['sale_reversal', 'pos_reversal', 'service_order_reversal'] as const;
/** Pedido de compra com quantidade ainda a receber. */
export const OPEN_PURCHASE_STATUSES = ['aprovado', 'parcialmente_recebido'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const isUuid = (value: string | undefined): value is string => typeof value === 'string' && UUID.test(value);
const textList = (values: readonly string[]) => sql`${`{${values.join(',')}}`}::text[]`;
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const qty = (value: unknown): number => numericToQtyMilli(String(value ?? '0'));
const nullableQty = (value: unknown): number | null => {
  if (value === null || value === undefined) return null;
  const parsed = qty(value);
  return parsed > 0 ? parsed : null;
};
const cents = (value: unknown): number => {
  const text = String(value ?? '0');
  if (!/^-?\d+$/u.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new InventoryAnalyticsError('INVENTORY_ANALYTICS_INVALID', 'Valor de estoque lido do banco fora de centavos inteiros seguros. Rode a conferência do estoque.');
  }
  return Number(text);
};

export class PostgresInventoryAnalyticsRepository implements InventoryAnalyticsRepository<LedgerSqlClient> {
  async locations(tx: LedgerSqlClient, scope: InventoryScope): Promise<AnalyticsLocation[]> {
    const result = await tx.execute(sql`
      SELECT id::text AS id, code, business_unit_id::text AS business_unit_id
        FROM public.inventory_locations
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId}
       ORDER BY business_unit_id NULLS FIRST, code, id
    `);
    return rowsOf(result).map((row) => ({ id: String(row.id), code: String(row.code), businessUnitId: row.business_unit_id === null || row.business_unit_id === undefined ? null : String(row.business_unit_id) }));
  }

  async businessTimeZone(tx: LedgerSqlClient, scope: InventoryScope): Promise<string> {
    return readCompanyTimeZone(tx, scope);
  }

  async productAggregates(tx: LedgerSqlClient, scope: InventoryScope, query: ProductAggregateQuery): Promise<ProductAggregateRow[]> {
    const locations = query.locationIds.filter(isUuid);
    if (locations.length === 0) return [];
    if (query.productId !== undefined && !isUuid(query.productId)) return [];
    const product = query.productId === undefined ? sql`` : sql`AND b.product_id = ${query.productId}::uuid`;
    const movedProduct = query.productId === undefined ? sql`` : sql`AND m.product_id = ${query.productId}::uuid`;
    const consumption = sql`(m.movement_type = ANY(${textList(CONSUMPTION_KINDS)}) OR m.movement_type = ANY(${textList(CONSUMPTION_RETURN_KINDS)})
      OR (m.movement_type = 'adjustment' AND o.movement_type = ANY(${textList(CONSUMPTION_KINDS)})))`;
    const result = await tx.execute(sql`
      WITH scoped AS (
        SELECT b.product_id,
               SUM(b.on_hand) AS on_hand, SUM(b.reserved) AS reserved, SUM(b.blocked) AS blocked,
               SUM(CASE WHEN l.expires_on IS NOT NULL AND l.expires_on < ${query.today}::date THEN b.on_hand - b.reserved - b.blocked ELSE 0 END) AS expired_free
          FROM public.inventory_location_balances AS b
          LEFT JOIN public.inventory_lots AS l ON l.tenant_id = b.tenant_id AND l.company_id = b.company_id AND l.id = b.lot_id
         WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND b.location_id = ANY(${uuidList(locations)}) ${product}
         GROUP BY b.product_id
         ORDER BY b.product_id
         LIMIT ${query.limit}
      ), agg AS (
        -- F6-FIX-PERF: a movimentação do recorte é lida de uma vez e somada por produto (antes, uma busca por produto). O movimento
        -- desfeito (o) só importa no ajuste, para saber se ele estorna um consumo.
        SELECT m.product_id,
               SUM(CASE WHEN m.created_at < ${query.toInstantExclusive}::timestamptz AND ${consumption} THEN -m.quantity ELSE 0 END) AS consumed_qty,
               SUM(CASE WHEN m.created_at < ${query.toInstantExclusive}::timestamptz AND ${consumption} THEN -m.value_cents ELSE 0 END) AS consumed_value,
               SUM(m.quantity) AS qty_since_from,
               SUM(CASE WHEN m.created_at >= ${query.toInstantExclusive}::timestamptz THEN m.quantity ELSE 0 END) AS qty_since_to,
               SUM(m.value_cents) AS value_since_from,
               SUM(CASE WHEN m.created_at >= ${query.toInstantExclusive}::timestamptz THEN m.value_cents ELSE 0 END) AS value_since_to
          FROM public.inventory_stock_movements AS m
          LEFT JOIN public.inventory_stock_movements AS o
            ON m.movement_type = 'adjustment' AND o.tenant_id = m.tenant_id AND o.company_id = m.company_id AND o.id = m.reverses_movement_id
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} ${movedProduct}
           AND m.created_at >= ${query.fromInstant}::timestamptz AND m.location_id = ANY(${uuidList(locations)})
         GROUP BY m.product_id
      ), totals AS (
        -- Saldo e movimento se encontram por soma, não por junção: o tempo cresce com a quantidade de produtos, seja qual for a estimativa.
        SELECT u.product_id, SUM(u.on_hand) AS on_hand, SUM(u.reserved) AS reserved, SUM(u.blocked) AS blocked, SUM(u.expired_free) AS expired_free,
               SUM(u.consumed_qty) AS consumed_qty, SUM(u.consumed_value) AS consumed_value, SUM(u.qty_since_from) AS qty_since_from,
               SUM(u.qty_since_to) AS qty_since_to, SUM(u.value_since_from) AS value_since_from, SUM(u.value_since_to) AS value_since_to
          FROM (
            SELECT product_id, TRUE AS in_scope, on_hand, reserved, blocked, expired_free,
                   0 AS consumed_qty, 0 AS consumed_value, 0 AS qty_since_from, 0 AS qty_since_to, 0 AS value_since_from, 0 AS value_since_to
              FROM scoped
            UNION ALL
            SELECT product_id, FALSE, 0, 0, 0, 0, consumed_qty, consumed_value, qty_since_from, qty_since_to, value_since_from, value_since_to
              FROM agg
          ) AS u
         GROUP BY u.product_id
        HAVING pg_catalog.bool_or(u.in_scope)
      )
      SELECT s.product_id::text AS product_id, COALESCE(item.name, variant_item.name, '') AS product_name,
             s.on_hand::text AS on_hand, s.reserved::text AS reserved, s.blocked::text AS blocked, s.expired_free::text AS expired_free,
             st.stock_value_cents::text AS company_value, st.cost_unknown, st.min_stock::text AS min_stock, st.max_stock::text AS max_stock,
             s.consumed_qty::text AS consumed_qty, s.consumed_value::text AS consumed_value,
             s.qty_since_from::text AS qty_since_from, s.qty_since_to::text AS qty_since_to,
             s.value_since_from::text AS value_since_from, s.value_since_to::text AS value_since_to
        FROM totals AS s
        JOIN public.inventory_item_stock AS st ON st.tenant_id = ${scope.tenantId} AND st.company_id = ${scope.companyId} AND st.product_id = s.product_id
        LEFT JOIN public.catalog_items AS item ON item.tenant_id = st.tenant_id AND item.company_id = st.company_id AND item.id = s.product_id
        LEFT JOIN public.catalog_item_variants AS variant ON variant.tenant_id = st.tenant_id AND variant.company_id = st.company_id AND variant.id = s.product_id
        LEFT JOIN public.catalog_items AS variant_item ON variant_item.tenant_id = variant.tenant_id AND variant_item.company_id = variant.company_id AND variant_item.id = variant.item_id
       ORDER BY s.product_id
    `);
    return rowsOf(result).map((row) => ({
      productId: String(row.product_id),
      productName: String(row.product_name),
      onHandMilli: qty(row.on_hand),
      reservedMilli: qty(row.reserved),
      blockedMilli: qty(row.blocked),
      expiredFreeMilli: qty(row.expired_free),
      consumedQtyMilli: qty(row.consumed_qty),
      consumedValueCents: cents(row.consumed_value),
      qtySinceFromMilli: qty(row.qty_since_from),
      qtySinceToMilli: qty(row.qty_since_to),
      valueSinceFromCents: cents(row.value_since_from),
      valueSinceToCents: cents(row.value_since_to),
      companyValueCents: cents(row.company_value),
      costUnknown: row.cost_unknown === true,
      minStockMilli: nullableQty(row.min_stock),
      maxStockMilli: nullableQty(row.max_stock),
    }));
  }

  async openPurchases(tx: LedgerSqlClient, scope: InventoryScope, query: { locationIds: readonly string[]; productId?: string }): Promise<OpenPurchaseRow[]> {
    const locations = query.locationIds.filter(isUuid);
    if (locations.length === 0) return [];
    if (query.productId !== undefined && !isUuid(query.productId)) return [];
    const product = query.productId === undefined ? sql`` : sql`AND l.product_id = ${query.productId}::uuid`;
    const result = await tx.execute(sql`
      SELECT l.product_id::text AS product_id, l.conversion_factor::text AS factor, SUM(l.qty - l.received_qty)::text AS open_qty
        FROM public.purchase_orders AS o
        JOIN public.purchase_order_lines AS l ON l.tenant_id = o.tenant_id AND l.company_id = o.company_id AND l.order_id = o.id
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.status = ANY(${textList(OPEN_PURCHASE_STATUSES)})
         AND o.location_id = ANY(${uuidList(locations)}) AND l.qty > l.received_qty ${product}
       GROUP BY l.product_id, l.conversion_factor
       ORDER BY 1, 2
    `);
    return rowsOf(result).map((row) => ({ productId: String(row.product_id), factor4: numericToFactor4(String(row.factor)), openQtyMilli: qty(row.open_qty) }));
  }

  async purchaseMultiples(tx: LedgerSqlClient, scope: InventoryScope, query: { locationIds: readonly string[]; productIds: readonly string[] }): Promise<Map<string, number>> {
    const locations = query.locationIds.filter(isUuid);
    const products = query.productIds.filter(isUuid);
    if (locations.length === 0 || products.length === 0) return new Map();
    const result = await tx.execute(sql`
      SELECT DISTINCT ON (l.product_id) l.product_id::text AS product_id, l.conversion_factor::text AS factor
        FROM public.purchase_order_lines AS l
        JOIN public.purchase_orders AS o ON o.tenant_id = l.tenant_id AND o.company_id = l.company_id AND o.id = l.order_id
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.product_id = ANY(${uuidList(products)})
         AND o.status <> 'cancelado' AND o.location_id = ANY(${uuidList(locations)})
       ORDER BY l.product_id, o.created_at DESC, o.id DESC, l.line_no DESC, l.id DESC
    `);
    return new Map(rowsOf(result).map((row) => [String(row.product_id), numericToFactor4(String(row.factor))]));
  }
}

/**
 * Postgres: UMA transação REPEATABLE READ READ ONLY no escopo da empresa (todas as leituras do mesmo retrato; a transação
 * recusa qualquer escrita). Uma conexão por consulta, nenhuma aberta dentro de outra.
 */
export function postgresInventoryAnalyticsBackend(database: Pick<DatabaseService, 'getClient'>): InventoryAnalyticsBackend<LedgerSqlClient> {
  return {
    repository: new PostgresInventoryAnalyticsRepository(),
    // JUNCAO-O12 (FIX-O12B, T-O11-08): a porta da contagem cega é obrigatória; no mesmo retrato da leitura.
    blindCounts: postgresBlindCounts,
    readTransaction: (scope, work) => database.getClient().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true), set_config('dz23.business_unit_ids', '', true)`);
      return work(tx);
    }, { isolationLevel: 'repeatable read', accessMode: 'read only' }),
  };
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes e app de teste): as MESMAS regras sobre o razão em memória da B2.
 * ---------------------------------------------------------------------------------------------- */

type ScopedKey = string;
const keyOf = (scope: InventoryScope, id: string): ScopedKey => `${scope.tenantId}\u0000${scope.companyId}\u0000${id.toLowerCase()}`;
const consumptionKinds = new Set<string>(CONSUMPTION_KINDS);
const returnKinds = new Set<string>(CONSUMPTION_RETURN_KINDS);

export class InMemoryInventoryAnalyticsRepository implements InventoryAnalyticsRepository<unknown> {
  private readonly limits = new Map<ScopedKey, { minMilli: number | null; maxMilli: number | null }>();
  private readonly purchases: Array<{ scope: InventoryScope; productId: string; locationId: string; openQtyMilli: number; factor4: number; seq: number }> = [];
  private readonly zones = new Map<string, string>();
  /** Último `limit` pedido (prova do teto nos testes). */
  lastAggregateLimit: number | null = null;

  constructor(readonly ledger: InMemoryStockLedgerRepository) {}

  setLimits(scope: InventoryScope, productId: string, limits: { minMilli: number | null; maxMilli: number | null }): void {
    this.limits.set(keyOf(scope, productId), limits);
  }

  /** Pedido aprovado em aberto: quantidade a receber na unidade de COMPRA e o fator (CX com 12 = 120000). */
  seedOpenPurchase(scope: InventoryScope, purchase: { productId: string; locationId: string; openQtyMilli: number; factor4: number }): void {
    this.purchases.push({ scope, ...purchase, productId: purchase.productId.toLowerCase(), locationId: purchase.locationId.toLowerCase(), seq: this.purchases.length });
  }

  setTimeZone(scope: InventoryScope, timeZone: string): void {
    this.zones.set(`${scope.tenantId}\u0000${scope.companyId}`, timeZone);
  }

  async locations(_tx: unknown, scope: InventoryScope): Promise<AnalyticsLocation[]> {
    return this.ledger.locationRows(scope).map((row) => ({ id: row.id, code: row.code, businessUnitId: row.businessUnitId }))
      .sort((left, right) => (left.businessUnitId ?? '').localeCompare(right.businessUnitId ?? '') || left.code.localeCompare(right.code) || left.id.localeCompare(right.id));
  }

  async businessTimeZone(_tx: unknown, scope: InventoryScope): Promise<string> {
    return this.zones.get(`${scope.tenantId}\u0000${scope.companyId}`) ?? DEFAULT_BUSINESS_TIME_ZONE;
  }

  async productAggregates(tx: unknown, scope: InventoryScope, query: ProductAggregateQuery): Promise<ProductAggregateRow[]> {
    this.lastAggregateLimit = query.limit;
    const locations = new Set(query.locationIds.map((id) => id.toLowerCase()));
    const product = query.productId?.toLowerCase();
    const lots = new Map(this.ledger.lotRows(scope).map((lot) => [lot.id, lot]));
    const byProduct = new Map<string, ProductAggregateRow>();
    for (const balance of this.ledger.balanceRows(scope)) {
      if (!locations.has(balance.locationId) || (product !== undefined && balance.productId !== product)) continue;
      const row = byProduct.get(balance.productId) ?? this.emptyRow(scope, balance.productId);
      row.onHandMilli += balance.onHandMilli;
      row.reservedMilli += balance.reservedMilli;
      row.blockedMilli += balance.blockedMilli;
      const expires = balance.lotId ? lots.get(balance.lotId)?.expiresOn ?? null : null;
      if (expires !== null && expires < query.today) row.expiredFreeMilli += balance.onHandMilli - balance.reservedMilli - balance.blockedMilli;
      byProduct.set(balance.productId, row);
    }
    const chosen = [...byProduct.values()].sort((left, right) => (left.productId < right.productId ? -1 : left.productId > right.productId ? 1 : 0)).slice(0, query.limit);
    const movements = this.ledger.movements(scope);
    const kindById = new Map(movements.map((movement) => [movement.id, movement.kind]));
    const names = await this.ledger.loadProducts(tx, scope, chosen.map((row) => row.productId));
    const from = Date.parse(query.fromInstant);
    const to = Date.parse(query.toInstantExclusive);
    for (const row of chosen) {
      row.productName = names.get(row.productId)?.name ?? '';
      for (const movement of movements) {
        const at = Date.parse(movement.createdAt);
        if (movement.productId !== row.productId || movement.locationId === null || !locations.has(movement.locationId) || at < from) continue;
        row.qtySinceFromMilli += movement.qtyMilli;
        row.valueSinceFromCents += movement.valueCents;
        if (at >= to) {
          row.qtySinceToMilli += movement.qtyMilli;
          row.valueSinceToCents += movement.valueCents;
          continue;
        }
        const reversed = movement.reversesMovementId ? kindById.get(movement.reversesMovementId) : undefined;
        if (consumptionKinds.has(movement.kind) || returnKinds.has(movement.kind) || (movement.kind === 'adjustment' && reversed !== undefined && consumptionKinds.has(reversed))) {
          row.consumedQtyMilli -= movement.qtyMilli;
          row.consumedValueCents -= movement.valueCents;
        }
      }
    }
    return chosen;
  }

  async openPurchases(_tx: unknown, scope: InventoryScope, query: { locationIds: readonly string[]; productId?: string }): Promise<OpenPurchaseRow[]> {
    const locations = new Set(query.locationIds.map((id) => id.toLowerCase()));
    const grouped = new Map<string, OpenPurchaseRow>();
    for (const purchase of this.purchases) {
      if (purchase.scope.tenantId !== scope.tenantId || purchase.scope.companyId !== scope.companyId || !locations.has(purchase.locationId)) continue;
      if (query.productId !== undefined && purchase.productId !== query.productId.toLowerCase()) continue;
      const key = `${purchase.productId}|${purchase.factor4}`;
      const row = grouped.get(key) ?? { productId: purchase.productId, factor4: purchase.factor4, openQtyMilli: 0 };
      row.openQtyMilli += purchase.openQtyMilli;
      grouped.set(key, row);
    }
    return [...grouped.values()];
  }

  async purchaseMultiples(_tx: unknown, scope: InventoryScope, query: { locationIds: readonly string[]; productIds: readonly string[] }): Promise<Map<string, number>> {
    const locations = new Set(query.locationIds.map((id) => id.toLowerCase()));
    const products = new Set(query.productIds.map((id) => id.toLowerCase()));
    const result = new Map<string, number>();
    for (const purchase of [...this.purchases].sort((left, right) => right.seq - left.seq)) {
      if (purchase.scope.tenantId !== scope.tenantId || purchase.scope.companyId !== scope.companyId) continue;
      if (!locations.has(purchase.locationId) || !products.has(purchase.productId) || result.has(purchase.productId)) continue;
      result.set(purchase.productId, purchase.factor4);
    }
    return result;
  }

  private emptyRow(scope: InventoryScope, productId: string): ProductAggregateRow {
    const company = this.ledger.companyRow(scope, productId);
    const limits = this.limits.get(keyOf(scope, productId));
    return {
      productId, productName: '', onHandMilli: 0, reservedMilli: 0, blockedMilli: 0, expiredFreeMilli: 0, consumedQtyMilli: 0, consumedValueCents: 0,
      qtySinceFromMilli: 0, qtySinceToMilli: 0, valueSinceFromCents: 0, valueSinceToCents: 0, companyValueCents: company?.valueCents ?? 0,
      costUnknown: company?.costUnknown ?? false, minStockMilli: limits ? limits.minMilli : company?.minStockMilli ?? null, maxStockMilli: limits ? limits.maxMilli : null,
    };
  }
}

export function inMemoryInventoryAnalyticsBackend(repository: InMemoryInventoryAnalyticsRepository): InventoryAnalyticsBackend<unknown> {
  // JUNCAO-O12 (FIX-O12B, T-O11-08): a memória não tem contagem cega (quem precisa de uma injeta a sua, como nos testes).
  return { repository, readTransaction: (_scope, work) => work(undefined), blindCounts: async () => [] };
}
