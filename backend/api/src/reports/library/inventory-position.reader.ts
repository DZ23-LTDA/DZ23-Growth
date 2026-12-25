import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../../shared/src/quantity.js';
import { PostgresInventoryAnalyticsRepository } from '../../inventory/analytics/index.js';
import { postgresBlindCounts } from '../../inventory/counts/blind-counts.repository.js';
import { uuidList } from '../../inventory/ledger/sql-lists.js';

import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { InventoryAnalyticsBackend, ProductAggregateRow } from '../../inventory/analytics/index.js';
import type { BlindCount } from '../../inventory/counts/blind-counts.repository.js';

/*
 * F6-C5 (REQ-F6-005, REQ-F6-027, REQ-F6-031): leitor NOVO da posição de estoque — quantidade e valor por depósito × lote ×
 * produto numa data, somados NO BANCO a partir do razão de estoque (`inventory_stock_movements`, a fonte única da
 * ADR-0007: saldo = Σ razão). Só lê, e só no `tx` recebido (a transação READ ONLY REPEATABLE READ do motor; nenhuma
 * conexão própria — `f5-sem-segunda-conexao.test.ts` varre `reports/`).
 *
 * Também entrega, sobre o MESMO `tx`, o "backend" dos indicadores da F5-B7 (`InventoryAnalyticsService`: ABC, giro e
 * reposição) e a leitura das contagens cegas (FIX-O11A), para o relatório chamar esses serviços sem recalcular nada.
 */

export interface InventoryLocationFact {
  id: string;
  code: string;
  name: string;
  businessUnitId: string | null;
}

export interface InventoryPositionFact {
  locationId: string;
  lotId: string | null;
  productId: string;
  qtyMilli: number;
  valueCents: number;
}

export interface InventoryPositionQuery {
  tenantId: string;
  companyId: string;
  /** Depósitos do recorte (já cortados pela unidade de quem vê); lista vazia = nada. */
  locationIds: readonly string[];
  /** Produtos pedidos; lista vazia = todos. */
  productIds: readonly string[];
  /** Fim (exclusivo) da data da posição: 00:00 do dia seguinte no fuso da empresa. */
  endExclusive: Date;
}

export interface InventoryPositionReader {
  locations(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }): Promise<InventoryLocationFact[]>;
  /** Σ razão até `endExclusive` por depósito × lote × produto (linhas com quantidade e valor zerados ficam fora). */
  positions(tx: DatabaseTransaction, query: InventoryPositionQuery): Promise<InventoryPositionFact[]>;
  /** Σ valor do razão no recorte, numa soma só (conferência do recorte quando não é a empresa inteira). */
  ledgerValue(tx: DatabaseTransaction, query: InventoryPositionQuery): Promise<number>;
  /** Valor guardado por produto (`inventory_item_stock.stock_value_cents`) voltado à data: hoje − movimentos depois do fim. */
  companyValueAt(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, endExclusive: Date): Promise<number>;
  labels(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, ids: { productIds: readonly string[]; lotIds: readonly string[] }):
    Promise<{ products: Map<string, string>; lots: Map<string, string> }>;
  /** Contagens cegas ativas dos depósitos (FIX-O11A), no mesmo retrato. */
  blindCounts(tx: DatabaseTransaction, scope: { tenantId: string; companyId: string }, locationIds: readonly string[]): Promise<BlindCount[]>;
  /** Backend dos indicadores da F5-B7 sobre o `tx` da execução (nenhuma transação nova). */
  analyticsBackend(tx: DatabaseTransaction): InventoryAnalyticsBackend<DatabaseTransaction>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;
const uuids = (values: readonly string[]) => [...new Set(values.filter((value) => UUID.test(value)).map((value) => value.toLowerCase()))];

/** bigint do Postgres (texto) → inteiro seguro; fora disso é erro (nunca arredondamento silencioso). */
function safeInt(value: unknown, label: string): number {
  const text = String(value ?? '0');
  if (/^-?\d+$/u.test(text)) {
    const big = BigInt(text);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new Error(`REPORT_INVENTORY_INTEGER_OUT_OF_RANGE:${label}`);
}

function movementFilter(query: InventoryPositionQuery, locations: readonly string[], products: readonly string[]) {
  const product = products.length === 0 ? sql`` : sql`AND m.product_id = ANY(${uuidList(products)})`;
  return sql`m.tenant_id = ${query.tenantId} AND m.company_id = ${query.companyId} AND m.location_id = ANY(${uuidList(locations)})
    AND m.created_at < ${query.endExclusive.toISOString()}::timestamptz ${product}`;
}

/**
 * F6-FIX-PERF: ABC, giro e reposição pedem ao banco a MESMA soma por produto (toda a movimentação do período). Numa execução do
 * relatório ela é lida uma vez e serve aos três. A leitura guardada vale só para o objeto devolvido (uma execução, uma transação, uma
 * empresa); recorte, período ou empresa diferentes leem de novo.
 */
export function analyticsBackendOfRun<Tx>(backend: InventoryAnalyticsBackend<Tx>): InventoryAnalyticsBackend<Tx> {
  const { repository } = backend;
  const read = new Map<string, Promise<ProductAggregateRow[]>>();
  return {
    ...backend,
    repository: {
      locations: (tx, scope) => repository.locations(tx, scope),
      businessTimeZone: (tx, scope) => repository.businessTimeZone(tx, scope),
      openPurchases: (tx, scope, query) => repository.openPurchases(tx, scope, query),
      purchaseMultiples: (tx, scope, query) => repository.purchaseMultiples(tx, scope, query),
      productAggregates(tx, scope, query) {
        const key = JSON.stringify([scope.tenantId, scope.companyId, query.locationIds, query.productId ?? null, query.fromInstant, query.toInstantExclusive, query.today, query.limit]);
        const rows = read.get(key) ?? repository.productAggregates(tx, scope, query);
        read.set(key, rows);
        return rows;
      },
    },
  };
}

export const postgresInventoryPositionReader: InventoryPositionReader = Object.freeze<InventoryPositionReader>({
  async locations(tx, scope) {
    const rows = rowsOf(await tx.execute(sql`
      SELECT l.id::text AS id, l.code, l.name, l.business_unit_id::text AS business_unit_id
        FROM public.inventory_locations AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId}
       ORDER BY l.code, l.id`));
    return rows.map((row) => ({
      id: String(row.id).toLowerCase(), code: String(row.code), name: String(row.name ?? row.code),
      businessUnitId: typeof row.business_unit_id === 'string' ? row.business_unit_id.toLowerCase() : null,
    }));
  },

  async positions(tx, query) {
    const locations = uuids(query.locationIds);
    if (locations.length === 0) return [];
    const products = uuids(query.productIds);
    if (query.productIds.length > 0 && products.length === 0) return [];
    const rows = rowsOf(await tx.execute(sql`
      SELECT m.location_id::text AS location_id, m.lot_id::text AS lot_id, m.product_id::text AS product_id,
             SUM(m.quantity)::text AS qty, SUM(m.value_cents)::text AS value_cents
        FROM public.inventory_stock_movements AS m
       WHERE ${movementFilter(query, locations, products)}
       GROUP BY m.location_id, m.lot_id, m.product_id
      HAVING SUM(m.quantity) <> 0 OR SUM(m.value_cents) <> 0
       ORDER BY m.location_id, m.lot_id NULLS FIRST, m.product_id`));
    return rows.map((row) => ({
      locationId: String(row.location_id).toLowerCase(),
      lotId: typeof row.lot_id === 'string' ? row.lot_id.toLowerCase() : null,
      productId: String(row.product_id).toLowerCase(),
      qtyMilli: numericToQtyMilli(String(row.qty)),
      valueCents: safeInt(row.value_cents, 'value_cents'),
    }));
  },

  async ledgerValue(tx, query) {
    const locations = uuids(query.locationIds);
    if (locations.length === 0) return 0;
    const products = uuids(query.productIds);
    if (query.productIds.length > 0 && products.length === 0) return 0;
    const [row] = rowsOf(await tx.execute(sql`SELECT COALESCE(SUM(m.value_cents), 0)::text AS total
      FROM public.inventory_stock_movements AS m WHERE ${movementFilter(query, locations, products)}`));
    return safeInt(row?.total, 'ledger_value');
  },

  async companyValueAt(tx, scope, endExclusive) {
    const [row] = rowsOf(await tx.execute(sql`
      SELECT (COALESCE((SELECT SUM(st.stock_value_cents) FROM public.inventory_item_stock AS st
                         WHERE st.tenant_id = ${scope.tenantId} AND st.company_id = ${scope.companyId}), 0)
            - COALESCE((SELECT SUM(m.value_cents) FROM public.inventory_stock_movements AS m
                         WHERE m.tenant_id = ${scope.tenantId} AND m.company_id = ${scope.companyId} AND m.location_id IS NOT NULL
                           AND m.created_at >= ${endExclusive.toISOString()}::timestamptz), 0))::text AS total`));
    return safeInt(row?.total, 'company_value');
  },

  async labels(tx, scope, ids) {
    const products = uuids(ids.productIds);
    const lots = uuids(ids.lotIds);
    const productRows = products.length === 0 ? [] : rowsOf(await tx.execute(sql`
      SELECT p.id::text AS id, COALESCE(item.name, variant_item.name, '') AS name
        FROM pg_catalog.unnest(${uuidList(products)}) AS p(id)
        LEFT JOIN public.catalog_items AS item ON item.tenant_id = ${scope.tenantId} AND item.company_id = ${scope.companyId} AND item.id = p.id
        LEFT JOIN public.catalog_item_variants AS variant ON variant.tenant_id = ${scope.tenantId} AND variant.company_id = ${scope.companyId} AND variant.id = p.id
        LEFT JOIN public.catalog_items AS variant_item ON variant_item.tenant_id = variant.tenant_id AND variant_item.company_id = variant.company_id
         AND variant_item.id = variant.item_id`));
    const lotRows = lots.length === 0 ? [] : rowsOf(await tx.execute(sql`
      SELECT l.id::text AS id, l.code FROM public.inventory_lots AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.id = ANY(${uuidList(lots)})`));
    return {
      products: new Map(productRows.map((row) => [String(row.id).toLowerCase(), String(row.name ?? '')])),
      lots: new Map(lotRows.map((row) => [String(row.id).toLowerCase(), String(row.code)])),
    };
  },

  blindCounts(tx, scope, locationIds) {
    return postgresBlindCounts(tx, scope, locationIds);
  },

  analyticsBackend(tx) {
    return {
      repository: new PostgresInventoryAnalyticsRepository(),
      blindCounts: (inner, scope, locationIds) => postgresBlindCounts(inner, scope, locationIds),
      // O MESMO `tx` da execução do relatório: o serviço da B7 lê no retrato do motor (READ ONLY REPEATABLE READ).
      readTransaction: (_scope, work) => work(tx),
    };
  },
});
