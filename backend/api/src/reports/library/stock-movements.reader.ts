import { sql } from 'drizzle-orm';

import { numericToQtyMilli } from '../../../../shared/src/quantity.js';
import { postgresCompanyBlindCounts } from '../../inventory/counts/blind-counts.repository.js';
import { uuidList } from '../../inventory/ledger/sql-lists.js';
import { keysetAfter, keysetColumn, keysetOrderBy, keysetPage } from '../engine/index.js';
import { postgresInventoryPositionReader } from './inventory-position.reader.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { BlindCount } from '../../inventory/counts/blind-counts.repository.js';
import type { StockMovementKind } from '../../inventory/ledger/index.js';
import type { KeysetKey, KeysetRow } from '../engine/index.js';
import type { InventoryPositionReader } from './inventory-position.reader.js';

/*
 * F6-C7 (R-F6-22): leitor das movimentações de estoque do período — totais e UMA página, somados e paginados NO BANCO a
 * partir do razão (`inventory_stock_movements`). Só lê, e só no `tx` recebido (READ ONLY REPEATABLE READ do motor).
 *
 * Depósitos, nomes de produto e saldo do razão numa data são as leituras da C5 (`inventory-position.reader.ts`); as
 * contagens cegas são as da F5 (`postgresCompanyBlindCounts`: todos os depósitos da empresa, como no extrato).
 */

type Scope = { tenantId: string; companyId: string };

export type MovementGroup = 'entrada' | 'saida' | 'ajuste';

export interface StockMovementsQuery extends Scope {
  /** Início (inclusivo) e fim (exclusivo) do período, já no fuso da empresa. */
  start: Date;
  endExclusive: Date;
  /** Depósitos do recorte (já cortados pela unidade de quem vê). */
  locationIds: readonly string[];
  /** Movimentos antigos sem depósito: todos (dono), os sem unidade e os destas unidades, ou nenhum (filtro de depósito). */
  legacy: 'todos' | 'nenhum' | { businessUnitIds: readonly string[] };
  /** Produtos pedidos; lista vazia = todos. */
  productIds: readonly string[];
  /** Tipos do razão pedidos; `null` = todos. */
  kinds: readonly StockMovementKind[] | null;
  kindGroups: Readonly<Record<MovementGroup, readonly StockMovementKind[]>>;
  /** Produtos com a quantidade oculta para quem vê (`BlindScope.companyHiddenProducts`). */
  hiddenProductIds: 'all' | readonly string[];
}

export interface StockMovementsSummary {
  total: number;
  inbound: number;
  outbound: number;
  adjustments: number;
  /** Movimentos sem depósito (contam em `total`; fora das somas). */
  legacy: number;
  /** Movimentos do período inteiro com a quantidade oculta para quem vê. */
  hidden: number;
  inQtyMilli: number;
  outQtyMilli: number;
  valueCents: number;
}

export interface StockMovementFact extends KeysetRow {
  id: string;
  productId: string;
  locationId: string | null;
  kind: StockMovementKind;
  /** Com sinal. */
  qtyMilli: number;
  /** Com sinal. */
  valueCents: number;
  reason: string | null;
  createdAt: Date;
}

export interface StockMovementsReader extends Pick<InventoryPositionReader, 'locations' | 'labels' | 'ledgerValue' | 'companyValueAt'> {
  summary(tx: DatabaseTransaction, query: StockMovementsQuery): Promise<StockMovementsSummary>;
  /** Uma página, do mais recente para o mais antigo; empate de instante pelo id. */
  page(tx: DatabaseTransaction, query: StockMovementsQuery, window: { limit: number; offset: number; after?: readonly string[] }): Promise<StockMovementFact[]>;
  /** Contagens cegas ativas da empresa. Sem a porta, quem não aprova recebe tudo oculto (falha fechada, FIX-O12B). */
  blindCounts: ((tx: DatabaseTransaction, scope: Scope) => Promise<BlindCount[]>) | undefined;
}

const rowsOf = (result: { rows: unknown[] }) => result.rows as Array<Record<string, unknown>>;

/** bigint do Postgres (texto) → inteiro seguro; fora disso é erro (nunca arredondamento silencioso). */
function safeInt(value: unknown, label: string): number {
  const parsed = /^-?\d+$/u.test(String(value)) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error(`REPORT_STOCK_MOVEMENTS_INTEGER_OUT_OF_RANGE:${label}`);
  return parsed;
}

const kindIn = (kinds: readonly StockMovementKind[]): SQL => (kinds.length === 0 ? sql`FALSE`
  : sql`m.movement_type IN (${sql.join(kinds.map((kind) => sql`${kind}`), sql`, `)})`);

function legacyCondition(legacy: StockMovementsQuery['legacy']): SQL {
  if (legacy === 'nenhum') return sql`FALSE`;
  if (legacy === 'todos') return sql`m.location_id IS NULL`;
  return sql`(m.location_id IS NULL AND (m.business_unit_id IS NULL OR m.business_unit_id = ANY(${uuidList(legacy.businessUnitIds)})))`;
}

/** Do mais recente para o mais antigo; empate de instante pelo id. */
export const STOCK_MOVEMENTS_KEYS = [
  { expression: sql`m.created_at`, direction: 'desc', kind: 'instante' }, { expression: sql`m.id`, direction: 'asc', kind: 'uuid' },
] as const satisfies readonly KeysetKey[];

function fromWhere(query: StockMovementsQuery): SQL {
  return sql`FROM public.inventory_stock_movements AS m
    WHERE m.tenant_id = ${query.tenantId} AND m.company_id = ${query.companyId}
      AND m.created_at >= ${query.start.toISOString()}::timestamptz AND m.created_at < ${query.endExclusive.toISOString()}::timestamptz
      AND (m.location_id = ANY(${uuidList(query.locationIds)}) OR ${legacyCondition(query.legacy)})
      ${query.productIds.length === 0 ? sql`` : sql`AND m.product_id = ANY(${uuidList(query.productIds)})`}
      ${query.kinds === null ? sql`` : sql`AND ${kindIn(query.kinds)}`}`;
}

export const postgresStockMovementsReader: StockMovementsReader = Object.freeze<StockMovementsReader>({
  locations: postgresInventoryPositionReader.locations,
  labels: postgresInventoryPositionReader.labels,
  ledgerValue: postgresInventoryPositionReader.ledgerValue,
  companyValueAt: postgresInventoryPositionReader.companyValueAt,
  blindCounts: postgresCompanyBlindCounts,

  async summary(tx, query) {
    const hidden = query.hiddenProductIds === 'all' ? sql`TRUE` : sql`m.product_id = ANY(${uuidList(query.hiddenProductIds)})`;
    const [row] = rowsOf(await tx.execute(sql`
      SELECT COUNT(*)::text AS total,
             COUNT(*) FILTER (WHERE ${kindIn(query.kindGroups.entrada)})::text AS inbound,
             COUNT(*) FILTER (WHERE ${kindIn(query.kindGroups.saida)})::text AS outbound,
             COUNT(*) FILTER (WHERE ${kindIn(query.kindGroups.ajuste)})::text AS adjustments,
             COUNT(*) FILTER (WHERE m.location_id IS NULL)::text AS legacy,
             COUNT(*) FILTER (WHERE ${hidden})::text AS hidden,
             COALESCE(SUM(m.quantity) FILTER (WHERE m.location_id IS NOT NULL AND m.quantity > 0), 0)::text AS in_qty,
             COALESCE(-SUM(m.quantity) FILTER (WHERE m.location_id IS NOT NULL AND m.quantity < 0), 0)::text AS out_qty,
             COALESCE(SUM(m.value_cents) FILTER (WHERE m.location_id IS NOT NULL), 0)::text AS value_cents
        ${fromWhere(query)}`));
    return {
      total: safeInt(row!.total, 'total'), inbound: safeInt(row!.inbound, 'inbound'), outbound: safeInt(row!.outbound, 'outbound'),
      adjustments: safeInt(row!.adjustments, 'adjustments'), legacy: safeInt(row!.legacy, 'legacy'), hidden: safeInt(row!.hidden, 'hidden'),
      inQtyMilli: numericToQtyMilli(String(row!.in_qty)), outQtyMilli: numericToQtyMilli(String(row!.out_qty)), valueCents: safeInt(row!.value_cents, 'value_cents'),
    };
  },

  async page(tx, query, window) {
    // O instante sai em milissegundos inteiros (para baixo): arredondar jogaria 23h59min59,9996s para o dia seguinte.
    const rows = rowsOf(await tx.execute(sql`
      SELECT m.id::text AS id, m.product_id::text AS product_id, m.location_id::text AS location_id, m.movement_type, m.quantity::text AS quantity,
             m.value_cents::text AS value_cents, m.reason, FLOOR(EXTRACT(EPOCH FROM m.created_at) * 1000)::bigint::text AS created_ms,
             ${keysetColumn(STOCK_MOVEMENTS_KEYS)}
        ${fromWhere(query)} AND ${keysetAfter(STOCK_MOVEMENTS_KEYS, window.after)}
       ORDER BY ${keysetOrderBy(STOCK_MOVEMENTS_KEYS)}
       LIMIT ${window.limit + 1} OFFSET ${window.offset}`));
    return keysetPage(rows, window.limit, (row): StockMovementFact => ({
      id: String(row.id).toLowerCase(),
      productId: String(row.product_id).toLowerCase(),
      locationId: typeof row.location_id === 'string' ? row.location_id.toLowerCase() : null,
      kind: String(row.movement_type) as StockMovementKind,
      qtyMilli: numericToQtyMilli(String(row.quantity)),
      valueCents: safeInt(row.value_cents, 'value_cents'),
      reason: typeof row.reason === 'string' && row.reason !== '' ? row.reason : null,
      createdAt: new Date(safeInt(row.created_ms, 'created_ms')),
    }));
  },
});
