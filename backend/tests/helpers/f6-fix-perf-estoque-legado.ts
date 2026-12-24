import { sql } from 'drizzle-orm';

import { CONSUMPTION_KINDS, CONSUMPTION_RETURN_KINDS, InventoryAnalyticsError } from '../../api/src/inventory/analytics/index.js';
import { uuidList } from '../../api/src/inventory/ledger/sql-lists.js';
import { numericToQtyMilli } from '../../shared/src/quantity.js';

import type { InventoryScope, ProductAggregateQuery, ProductAggregateRow } from '../../api/src/inventory/analytics/index.js';
import type { LedgerSqlClient } from '../../api/src/inventory/ledger/index.js';

/*
 * F6-FIX-PERF: a soma por produto das análises de estoque como era em b29549bae (uma busca por produto), copiada sem mudar nada. Serve
 * só de gabarito do teste que compara o resultado antigo com o novo; o produto não usa este arquivo.
 */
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

export async function legacyProductAggregates(tx: LedgerSqlClient, scope: InventoryScope, query: ProductAggregateQuery): Promise<ProductAggregateRow[]> {
  const locations = query.locationIds.filter(isUuid);
  if (locations.length === 0) return [];
  if (query.productId !== undefined && !isUuid(query.productId)) return [];
  const product = query.productId === undefined ? sql`` : sql`AND b.product_id = ${query.productId}::uuid`;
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
    )
    SELECT s.product_id::text AS product_id, COALESCE(item.name, variant_item.name, '') AS product_name,
           s.on_hand::text AS on_hand, s.reserved::text AS reserved, s.blocked::text AS blocked, s.expired_free::text AS expired_free,
           st.stock_value_cents::text AS company_value, st.cost_unknown, st.min_stock::text AS min_stock, st.max_stock::text AS max_stock,
           COALESCE(agg.consumed_qty, 0)::text AS consumed_qty, COALESCE(agg.consumed_value, 0)::text AS consumed_value,
           COALESCE(agg.qty_since_from, 0)::text AS qty_since_from, COALESCE(agg.qty_since_to, 0)::text AS qty_since_to,
           COALESCE(agg.value_since_from, 0)::text AS value_since_from, COALESCE(agg.value_since_to, 0)::text AS value_since_to
      FROM scoped AS s
      JOIN public.inventory_item_stock AS st ON st.tenant_id = ${scope.tenantId} AND st.company_id = ${scope.companyId} AND st.product_id = s.product_id
      LEFT JOIN public.catalog_items AS item ON item.tenant_id = st.tenant_id AND item.company_id = st.company_id AND item.id = s.product_id
      LEFT JOIN public.catalog_item_variants AS variant ON variant.tenant_id = st.tenant_id AND variant.company_id = st.company_id AND variant.id = s.product_id
      LEFT JOIN public.catalog_items AS variant_item ON variant_item.tenant_id = variant.tenant_id AND variant_item.company_id = variant.company_id AND variant_item.id = variant.item_id
      LEFT JOIN LATERAL (
        SELECT SUM(CASE WHEN m.created_at < ${query.toInstantExclusive}::timestamptz AND ${consumption} THEN -m.quantity ELSE 0 END) AS consumed_qty,
               SUM(CASE WHEN m.created_at < ${query.toInstantExclusive}::timestamptz AND ${consumption} THEN -m.value_cents ELSE 0 END) AS consumed_value,
               SUM(m.quantity) AS qty_since_from,
               SUM(CASE WHEN m.created_at >= ${query.toInstantExclusive}::timestamptz THEN m.quantity ELSE 0 END) AS qty_since_to,
               SUM(m.value_cents) AS value_since_from,
               SUM(CASE WHEN m.created_at >= ${query.toInstantExclusive}::timestamptz THEN m.value_cents ELSE 0 END) AS value_since_to
          FROM public.inventory_stock_movements AS m
          LEFT JOIN public.inventory_stock_movements AS o
            ON o.tenant_id = m.tenant_id AND o.company_id = m.company_id AND o.id = m.reverses_movement_id
         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.product_id = s.product_id
           AND m.created_at >= ${query.fromInstant}::timestamptz AND m.location_id = ANY(${uuidList(locations)})
      ) AS agg ON true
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
