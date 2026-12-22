/**
 * F5-B6: armazenamento da ficha técnica e da ordem de produção. A interface `ProductionRepository<Tx>` é o que os serviços
 * usam; a implementação Postgres SÓ usa a transação recebida (nunca abre conexão). RLS do `dz23_app` limita tudo à empresa
 * da transação. Nenhuma escrita em saldo ou movimento (só o razão grava estoque): aqui só as quatro tabelas da B6.
 *
 * - Ficha: gravações da ficha da empresa em fila (`lockBomWrites`, `pg_advisory_xact_lock` por empresa — só a ficha, que não
 *   é caminho de estoque) para o teste de ciclo não deixar passar A→B e B→A gravadas ao mesmo tempo.
 * - Ordem: T1 = `lockOrder` (a ordem `FOR UPDATE`); as linhas são só-inserção (lidas depois da trava, ordem `line_no`).
 * Toda leitura de lista termina o ORDER BY em `id`.
 */
import { sql } from 'drizzle-orm';

import { numericToQtyMilli, quantityToDecimalString } from '../../../../shared/src/quantity.js';
import { numericToFactor4, translateLedgerDatabaseError } from '../ledger/index.js';
import { pageTotal, uuidList } from '../ledger/sql-lists.js';
import { InventoryProductionError } from './production.types.js';

import type { LedgerSqlClient } from '../ledger/index.js';
import type { BillOfMaterials, BomItem, InventoryScope, ProductionOrder, ProductionOrderItem, ProductionStatus } from './production.types.js';

export type BomRow = BillOfMaterials & { idempotencyKey: string; requestSha256: string };

export interface ProductRef {
  productId: string;
  itemId: string;
  variantId: string | null;
}

export interface NewBomRow extends ProductRef {
  version: number;
  validFrom: string;
  notes: string | null;
  idempotencyKey: string;
  requestSha256: string;
  items: Array<ProductRef & { lineNo: number; factor4: number }>;
}

export type ProductionOrderRow = ProductionOrder & {
  idempotencyKey: string;
  requestSha256: string;
  completeIdempotencyKey: string | null;
  completeRequestSha256: string | null;
  reverseIdempotencyKey: string | null;
  reverseRequestSha256: string | null;
};

export interface NewProductionOrderRow extends ProductRef {
  bomId: string;
  locationId: string;
  qtyMilli: number;
  outputLot: { code: string; expiresOn: string | null; manufacturedOn: string | null } | null;
  reason: string | null;
  idempotencyKey: string;
  requestSha256: string;
  items: Array<ProductRef & { lineNo: number; factor4: number; qtyMilli: number }>;
}

export interface CompleteChange {
  version: number;
  idempotencyKey: string;
  requestSha256: string;
  extraCostCents: number;
  consumedValueCents: number;
  outputValueCents: number;
}

export interface ReverseChange {
  version: number;
  idempotencyKey: string;
  requestSha256: string;
  reason: string;
  outputValueCents: number;
  consumedValueCents: number;
  costDifferenceCents: number;
}

export interface ProductionOrderListFilter {
  /** Depósitos que a pessoa enxerga (lista vazia = nada). */
  locationIds: readonly string[];
  status?: ProductionStatus;
  limit: number;
  offset: number;
}

export interface ProductionRepository<Tx> {
  /** Gravações da ficha técnica da empresa em fila (o teste de ciclo precisa de uma de cada vez). */
  lockBomWrites(tx: Tx, scope: InventoryScope): Promise<void>;
  findBomByIdempotencyKey(tx: Tx, scope: InventoryScope, idempotencyKey: string): Promise<BomRow | null>;
  /** A versão aberta (valid_to nulo) do produto. */
  openBom(tx: Tx, scope: InventoryScope, productId: string): Promise<BomRow | null>;
  /** Fecha a versão aberta na véspera da seguinte. */
  closeBom(tx: Tx, scope: InventoryScope, actorId: string, bomId: string, validTo: string): Promise<void>;
  insertBom(tx: Tx, scope: InventoryScope, actorId: string, row: NewBomRow): Promise<string>;
  getBom(tx: Tx, scope: InventoryScope, id: string): Promise<BomRow | null>;
  listBoms(tx: Tx, scope: InventoryScope, filter: { productId?: string; limit: number; offset: number }): Promise<{ rows: BomRow[]; total: number }>;
  /** A versão vigente no dia (valid_from ≤ dia ≤ valid_to, ou aberta). */
  vigentBom(tx: Tx, scope: InventoryScope, productId: string, date: string): Promise<BomRow | null>;
  /** Arestas produto → componente das versões ainda em vigor ou futuras em `date` (para o teste de ciclo). */
  activeEdges(tx: Tx, scope: InventoryScope, date: string): Promise<Array<{ productId: string; componentId: string }>>;

  findOrderByIdempotencyKey(tx: Tx, scope: InventoryScope, idempotencyKey: string): Promise<ProductionOrderRow | null>;
  insertOrder(tx: Tx, scope: InventoryScope, actorId: string, row: NewProductionOrderRow): Promise<string>;
  getOrder(tx: Tx, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null>;
  /** T1: a ordem `FOR UPDATE` (e as linhas, sem trava: só-inserção). */
  lockOrder(tx: Tx, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null>;
  markCompleted(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: CompleteChange): Promise<void>;
  markCancelled(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void>;
  markReversed(tx: Tx, scope: InventoryScope, actorId: string, id: string, change: ReverseChange): Promise<void>;
  listOrders(tx: Tx, scope: InventoryScope, filter: ProductionOrderListFilter): Promise<{ rows: ProductionOrderRow[]; total: number }>;
  /** Impasse, serialização, trava curta e chave única repetida → 409 INVENTORY_CONCURRENT_UPDATE; componente = produto → 422. */
  translateError(error: unknown): unknown;
}

/** Fator ×10⁴ → texto `numeric(14,4)` ("0.2500"), sem float. */
export function factor4ToDecimalString(factor4: number): string {
  if (!Number.isSafeInteger(factor4) || factor4 <= 0) throw new InventoryProductionError('BOM_INVALID', 'Quantidade do componente fora do formato.');
  return `${Math.trunc(factor4 / 10_000)}.${String(factor4 % 10_000).padStart(4, '0')}`;
}

/** Componente = produto recusado pelo banco (gatilho) vira o erro do domínio; o resto, a tradução comum do estoque. */
export function translateProductionDatabaseError(error: unknown): unknown {
  if (error instanceof InventoryProductionError) return error;
  const parts = [(error as Error | null)?.message, (error as { cause?: Error } | null)?.cause?.message].filter((part): part is string => typeof part === 'string').join(' ');
  if (/BOM_SELF_REFERENCE/u.test(parts)) return new InventoryProductionError('BOM_SELF_REFERENCE');
  return translateLedgerDatabaseError(error);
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
  const textValue = String(value);
  const number = Number(textValue);
  if (!/^-?\d+$/u.test(textValue) || !Number.isSafeInteger(number)) throw new Error('valor da produção fora do formato de centavos');
  return number;
};

const BOM_COLUMNS = sql`b.id::text AS id, b.product_id::text AS product_id, b.version, b.valid_from::text AS valid_from, b.valid_to::text AS valid_to,
  b.notes, b.idempotency_key, b.request_sha256, b.created_at, b.created_by`;

const ORDER_COLUMNS = sql`o.id::text AS id, o.product_id::text AS product_id, o.bom_id::text AS bom_id, o.location_id::text AS location_id,
  o.quantity::text AS quantity, o.output_lot_code, o.output_lot_expires_on::text AS output_lot_expires_on,
  o.output_lot_manufactured_on::text AS output_lot_manufactured_on, o.status, o.version, o.reason, o.idempotency_key, o.request_sha256,
  o.completed_at, o.completed_by, o.complete_idempotency_key, o.complete_request_sha256, o.extra_cost_cents::text AS extra_cost_cents,
  o.consumed_value_cents::text AS consumed_value_cents, o.output_value_cents::text AS output_value_cents, o.cancelled_at, o.cancelled_by,
  o.cancel_reason, o.reversed_at, o.reversed_by, o.reverse_idempotency_key, o.reverse_request_sha256, o.reverse_reason,
  o.reversed_output_value_cents::text AS reversed_output_value_cents, o.reversed_consumed_value_cents::text AS reversed_consumed_value_cents,
  o.reverse_cost_difference_cents::text AS reverse_cost_difference_cents, o.created_at, o.created_by`;

function toBom(row: Record<string, unknown>, items: BomItem[]): BomRow {
  return {
    id: String(row.id), productId: String(row.product_id), version: Number(row.version), validFrom: String(row.valid_from), validTo: text(row.valid_to),
    notes: text(row.notes), items, createdAt: iso(row.created_at)!, createdBy: String(row.created_by), idempotencyKey: String(row.idempotency_key),
    requestSha256: String(row.request_sha256),
  };
}

function toOrder(row: Record<string, unknown>, items: ProductionOrderItem[]): ProductionOrderRow {
  const lotCode = text(row.output_lot_code);
  return {
    id: String(row.id), productId: String(row.product_id), bomId: String(row.bom_id), locationId: String(row.location_id),
    qtyMilli: numericToQtyMilli(String(row.quantity)),
    outputLot: lotCode ? { code: lotCode, expiresOn: text(row.output_lot_expires_on), manufacturedOn: text(row.output_lot_manufactured_on) } : null,
    status: String(row.status) as ProductionStatus, version: Number(row.version), reason: text(row.reason), items, createdAt: iso(row.created_at)!,
    createdBy: String(row.created_by), completedAt: iso(row.completed_at), completedBy: text(row.completed_by), extraCostCents: cents(row.extra_cost_cents),
    consumedValueCents: cents(row.consumed_value_cents), outputValueCents: cents(row.output_value_cents), cancelledAt: iso(row.cancelled_at),
    cancelledBy: text(row.cancelled_by), cancelReason: text(row.cancel_reason), reversedAt: iso(row.reversed_at), reversedBy: text(row.reversed_by),
    reverseReason: text(row.reverse_reason), reversedOutputValueCents: cents(row.reversed_output_value_cents),
    reversedConsumedValueCents: cents(row.reversed_consumed_value_cents), reverseCostDifferenceCents: cents(row.reverse_cost_difference_cents),
    idempotencyKey: String(row.idempotency_key), requestSha256: String(row.request_sha256), completeIdempotencyKey: text(row.complete_idempotency_key),
    completeRequestSha256: text(row.complete_request_sha256), reverseIdempotencyKey: text(row.reverse_idempotency_key),
    reverseRequestSha256: text(row.reverse_request_sha256),
  };
}

export class PostgresProductionRepository implements ProductionRepository<LedgerSqlClient> {
  async lockBomWrites(tx: LedgerSqlClient, scope: InventoryScope): Promise<void> {
    await tx.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`dz23:inventory_bom:${scope.tenantId}:${scope.companyId}`}, 0))`);
  }

  async findBomByIdempotencyKey(tx: LedgerSqlClient, scope: InventoryScope, idempotencyKey: string): Promise<BomRow | null> {
    return this.oneBom(tx, scope, sql`b.idempotency_key = ${idempotencyKey}`);
  }

  async openBom(tx: LedgerSqlClient, scope: InventoryScope, productId: string): Promise<BomRow | null> {
    if (!isUuid(productId)) return null;
    return this.oneBom(tx, scope, sql`b.product_id = ${productId}::uuid AND b.valid_to IS NULL`);
  }

  async closeBom(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, bomId: string, validTo: string): Promise<void> {
    await tx.execute(sql`
      UPDATE public.inventory_bills_of_materials SET valid_to = ${validTo}::date, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${bomId}::uuid AND valid_to IS NULL
    `);
  }

  async insertBom(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewBomRow): Promise<string> {
    const header = await tx.execute(sql`
      INSERT INTO public.inventory_bills_of_materials (tenant_id, company_id, product_id, item_id, variant_id, version, valid_from, notes, idempotency_key,
        request_sha256, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.productId}::uuid, ${row.itemId}::uuid, ${row.variantId}::uuid, ${row.version}, ${row.validFrom}::date,
        ${row.notes}, ${row.idempotencyKey}, ${row.requestSha256}, ${actorId}, ${actorId})
      RETURNING id::text AS id
    `);
    const id = String(rowsOf(header)[0]!.id);
    await tx.execute(sql`
      INSERT INTO public.inventory_bom_items (tenant_id, company_id, bom_id, line_no, product_id, item_id, variant_id, quantity, created_by)
      VALUES ${sql.join(row.items.map((item) => sql`(${scope.tenantId}, ${scope.companyId}, ${id}::uuid, ${item.lineNo}, ${item.productId}::uuid, ${item.itemId}::uuid,
        ${item.variantId}::uuid, ${factor4ToDecimalString(item.factor4)}::numeric, ${actorId})`), sql`, `)}
    `);
    return id;
  }

  async getBom(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<BomRow | null> {
    if (!isUuid(id)) return null;
    return this.oneBom(tx, scope, sql`b.id = ${id}::uuid`);
  }

  async listBoms(tx: LedgerSqlClient, scope: InventoryScope, filter: { productId?: string; limit: number; offset: number }): Promise<{ rows: BomRow[]; total: number }> {
    const product = filter.productId === undefined ? sql`` : isUuid(filter.productId) ? sql`AND b.product_id = ${filter.productId}::uuid` : sql`AND FALSE`;
    const fromWhere = sql`FROM public.inventory_bills_of_materials AS b WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} ${product}`;
    const result = await tx.execute(sql`
      SELECT ${BOM_COLUMNS}, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY b.product_id, b.version DESC, b.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    const items = await this.bomItemsOf(tx, scope, rows.map((row) => String(row.id)));
    return { rows: rows.map((row) => toBom(row, items.get(String(row.id)) ?? [])), total: await pageTotal(tx, rows, filter.offset, fromWhere) };
  }

  async vigentBom(tx: LedgerSqlClient, scope: InventoryScope, productId: string, date: string): Promise<BomRow | null> {
    if (!isUuid(productId)) return null;
    return this.oneBom(tx, scope, sql`b.product_id = ${productId}::uuid AND b.valid_from <= ${date}::date AND (b.valid_to IS NULL OR b.valid_to >= ${date}::date)`);
  }

  async activeEdges(tx: LedgerSqlClient, scope: InventoryScope, date: string): Promise<Array<{ productId: string; componentId: string }>> {
    const result = await tx.execute(sql`
      SELECT b.product_id::text AS product_id, i.product_id::text AS component_id
        FROM public.inventory_bills_of_materials AS b
        JOIN public.inventory_bom_items AS i ON i.tenant_id = b.tenant_id AND i.company_id = b.company_id AND i.bom_id = b.id
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId}
         AND (b.valid_to IS NULL OR (b.valid_to >= b.valid_from AND b.valid_to >= ${date}::date))
       ORDER BY b.product_id, i.product_id, i.id
    `);
    return rowsOf(result).map((row) => ({ productId: String(row.product_id), componentId: String(row.component_id) }));
  }

  async findOrderByIdempotencyKey(tx: LedgerSqlClient, scope: InventoryScope, idempotencyKey: string): Promise<ProductionOrderRow | null> {
    return this.oneOrder(tx, scope, sql`o.idempotency_key = ${idempotencyKey}`, false);
  }

  async insertOrder(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, row: NewProductionOrderRow): Promise<string> {
    const header = await tx.execute(sql`
      INSERT INTO public.production_orders (tenant_id, company_id, product_id, item_id, variant_id, bom_id, location_id, quantity, output_lot_code,
        output_lot_expires_on, output_lot_manufactured_on, reason, idempotency_key, request_sha256, created_by, updated_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${row.productId}::uuid, ${row.itemId}::uuid, ${row.variantId}::uuid, ${row.bomId}::uuid, ${row.locationId}::uuid,
        ${quantityToDecimalString(row.qtyMilli)}::numeric, ${row.outputLot?.code ?? null}, ${row.outputLot?.expiresOn ?? null}::date,
        ${row.outputLot?.manufacturedOn ?? null}::date, ${row.reason}, ${row.idempotencyKey}, ${row.requestSha256}, ${actorId}, ${actorId})
      RETURNING id::text AS id
    `);
    const id = String(rowsOf(header)[0]!.id);
    await tx.execute(sql`
      INSERT INTO public.production_order_items (tenant_id, company_id, production_order_id, line_no, product_id, item_id, variant_id, factor, quantity,
        rounded_to_zero, created_by)
      VALUES ${sql.join(row.items.map((item) => sql`(${scope.tenantId}, ${scope.companyId}, ${id}::uuid, ${item.lineNo}, ${item.productId}::uuid, ${item.itemId}::uuid,
        ${item.variantId}::uuid, ${factor4ToDecimalString(item.factor4)}::numeric, ${quantityToDecimalString(item.qtyMilli)}::numeric, ${item.qtyMilli === 0}, ${actorId})`), sql`, `)}
    `);
    return id;
  }

  async getOrder(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null> {
    if (!isUuid(id)) return null;
    return this.oneOrder(tx, scope, sql`o.id = ${id}::uuid`, false);
  }

  async lockOrder(tx: LedgerSqlClient, scope: InventoryScope, id: string): Promise<ProductionOrderRow | null> {
    if (!isUuid(id)) return null;
    return this.oneOrder(tx, scope, sql`o.id = ${id}::uuid`, true);
  }

  async markCompleted(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: CompleteChange): Promise<void> {
    await tx.execute(sql`
      UPDATE public.production_orders
         SET status = 'concluida', version = ${change.version}, completed_at = now(), completed_by = ${actorId}, complete_idempotency_key = ${change.idempotencyKey},
             complete_request_sha256 = ${change.requestSha256}, extra_cost_cents = ${String(change.extraCostCents)}::bigint,
             consumed_value_cents = ${String(change.consumedValueCents)}::bigint, output_value_cents = ${String(change.outputValueCents)}::bigint, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'rascunho'
    `);
  }

  async markCancelled(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: { version: number; reason: string }): Promise<void> {
    await tx.execute(sql`
      UPDATE public.production_orders
         SET status = 'cancelada', version = ${change.version}, cancelled_at = now(), cancelled_by = ${actorId}, cancel_reason = ${change.reason}, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'rascunho'
    `);
  }

  async markReversed(tx: LedgerSqlClient, scope: InventoryScope, actorId: string, id: string, change: ReverseChange): Promise<void> {
    await tx.execute(sql`
      UPDATE public.production_orders
         SET status = 'estornada', version = ${change.version}, reversed_at = now(), reversed_by = ${actorId}, reverse_idempotency_key = ${change.idempotencyKey},
             reverse_request_sha256 = ${change.requestSha256}, reverse_reason = ${change.reason},
             reversed_output_value_cents = ${String(change.outputValueCents)}::bigint, reversed_consumed_value_cents = ${String(change.consumedValueCents)}::bigint,
             reverse_cost_difference_cents = ${String(change.costDifferenceCents)}::bigint, updated_by = ${actorId}
       WHERE tenant_id = ${scope.tenantId} AND company_id = ${scope.companyId} AND id = ${id}::uuid AND status = 'concluida'
    `);
  }

  async listOrders(tx: LedgerSqlClient, scope: InventoryScope, filter: ProductionOrderListFilter): Promise<{ rows: ProductionOrderRow[]; total: number }> {
    const locations = filter.locationIds.filter(isUuid);
    if (locations.length === 0) return { rows: [], total: 0 };
    const status = filter.status ? sql`AND o.status = ${filter.status}` : sql``;
    const fromWhere = sql`FROM public.production_orders AS o
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.location_id = ANY(${uuidList(locations)}) ${status}`;
    const result = await tx.execute(sql`
      SELECT ${ORDER_COLUMNS}, count(*) OVER () AS total
        ${fromWhere}
       ORDER BY o.created_at DESC, o.id DESC
       LIMIT ${filter.limit} OFFSET ${filter.offset}
    `);
    const rows = rowsOf(result);
    const items = await this.orderItemsOf(tx, scope, rows.map((row) => String(row.id)));
    return { rows: rows.map((row) => toOrder(row, items.get(String(row.id)) ?? [])), total: await pageTotal(tx, rows, filter.offset, fromWhere) };
  }

  translateError(error: unknown): unknown {
    return translateProductionDatabaseError(error);
  }

  private async oneBom(tx: LedgerSqlClient, scope: InventoryScope, where: ReturnType<typeof sql>): Promise<BomRow | null> {
    const result = await tx.execute(sql`
      SELECT ${BOM_COLUMNS} FROM public.inventory_bills_of_materials AS b
       WHERE b.tenant_id = ${scope.tenantId} AND b.company_id = ${scope.companyId} AND ${where}
       ORDER BY b.valid_from DESC, b.version DESC, b.id DESC
       LIMIT 1
    `);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return toBom(row, (await this.bomItemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }

  private async bomItemsOf(tx: LedgerSqlClient, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, BomItem[]>> {
    const valid = [...new Set(ids)].filter(isUuid);
    const map = new Map<string, BomItem[]>();
    if (valid.length === 0) return map;
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.bom_id::text AS bom_id, i.line_no, i.product_id::text AS product_id, i.quantity::text AS quantity
        FROM public.inventory_bom_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.bom_id = ANY(${uuidList(valid)})
       ORDER BY i.bom_id, i.line_no, i.id
    `);
    for (const row of rowsOf(result)) {
      const key = String(row.bom_id);
      map.set(key, [...(map.get(key) ?? []), { id: String(row.id), lineNo: Number(row.line_no), productId: String(row.product_id), factor4: numericToFactor4(String(row.quantity)) }]);
    }
    return map;
  }

  private async oneOrder(tx: LedgerSqlClient, scope: InventoryScope, where: ReturnType<typeof sql>, forUpdate: boolean): Promise<ProductionOrderRow | null> {
    const result = await tx.execute(sql`
      SELECT ${ORDER_COLUMNS} FROM public.production_orders AS o
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND ${where}
       ${forUpdate ? sql`FOR UPDATE` : sql``}
    `);
    const row = rowsOf(result)[0];
    if (!row) return null;
    return toOrder(row, (await this.orderItemsOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }

  private async orderItemsOf(tx: LedgerSqlClient, scope: InventoryScope, ids: readonly string[]): Promise<Map<string, ProductionOrderItem[]>> {
    const valid = [...new Set(ids)].filter(isUuid);
    const map = new Map<string, ProductionOrderItem[]>();
    if (valid.length === 0) return map;
    const result = await tx.execute(sql`
      SELECT i.id::text AS id, i.production_order_id::text AS order_id, i.line_no, i.product_id::text AS product_id, i.factor::text AS factor,
             i.quantity::text AS quantity, i.rounded_to_zero
        FROM public.production_order_items AS i
       WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.production_order_id = ANY(${uuidList(valid)})
       ORDER BY i.production_order_id, i.line_no, i.id
    `);
    for (const row of rowsOf(result)) {
      const key = String(row.order_id);
      map.set(key, [...(map.get(key) ?? []), {
        id: String(row.id), lineNo: Number(row.line_no), productId: String(row.product_id), factor4: numericToFactor4(String(row.factor)),
        qtyMilli: numericToQtyMilli(String(row.quantity)), roundedToZero: row.rounded_to_zero === true,
      }]);
    }
    return map;
  }
}
