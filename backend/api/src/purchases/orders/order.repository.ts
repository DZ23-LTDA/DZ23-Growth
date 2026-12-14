import { sql } from 'drizzle-orm';

import { PURCHASE_ORDER_STATUSES } from '../purchases.types.js';
import { PurchaseError, databaseErrorCode } from '../purchases.errors.js';
import { centsOf, factor4Of, factor4Text, iso, isoOrNull, qtyOf, qtyText, queryRows, textOrNull } from '../purchase-db.js';
import { PurchaseRepositoryConflict } from './order.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { DbRow } from '../purchase-db.js';
import type { PaymentTerms, PurchaseOrderEvent, PurchaseOrderLine, PurchaseOrderStatus, PurchaseScope } from '../purchases.types.js';
import type { PurchaseOrderListQuery, PurchaseOrderListResult, PurchaseOrderRecord, PurchaseOrderStatusChange } from './order.types.js';

/**
 * F5-C1: armazenamento dos pedidos de compra. `Tx` é a transação da operação (já no escopo da empresa, RLS); nenhum
 * método abre conexão. `find(..., { lock: true })` trava o cabeçalho (`FOR UPDATE`) até o fim da transação — o pedido é
 * o único documento que a C1 trava (para o estoque ele é T6, ADR-0007 §2.9; a C2 o trava depois do recebimento).
 */
export interface PurchaseOrderRepository<Tx> {
  /** Próximo número do pedido (sem buraco: a transação que desfaz devolve o número). */
  claimNumber(tx: Tx, scope: PurchaseScope): Promise<number>;
  find(tx: Tx, scope: PurchaseScope, id: string, options?: { lock?: boolean }): Promise<PurchaseOrderRecord | null>;
  /** Pedido gravado com esta chave POR ESTA PESSOA (a chave é de quem envia: índice único por empresa, autor e chave). */
  findByIdempotencyKey(tx: Tx, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseOrderRecord | null>;
  /** Pedidos gerados por uma cotação, na ordem do número. */
  listByQuotation(tx: Tx, scope: PurchaseScope, quotationId: string): Promise<PurchaseOrderRecord[]>;
  /** Grava cabeçalho e itens. Chave, número ou (cotação, fornecedor) repetidos → `PurchaseRepositoryConflict`. */
  insert(tx: Tx, scope: PurchaseScope, order: PurchaseOrderRecord): Promise<void>;
  /** Rascunho: troca cabeçalho e itens se a versão gravada ainda é `previousVersion`; senão `false`. */
  replaceDraft(tx: Tx, scope: PurchaseScope, order: PurchaseOrderRecord, previousVersion: number): Promise<boolean>;
  /** Muda a situação se a versão gravada ainda é `previousVersion`; senão `false`. */
  updateStatus(tx: Tx, scope: PurchaseScope, id: string, change: PurchaseOrderStatusChange, previousVersion: number): Promise<boolean>;
  list(tx: Tx, scope: PurchaseScope, query: PurchaseOrderListQuery): Promise<PurchaseOrderListResult>;
  insertEvent(tx: Tx, scope: PurchaseScope, event: PurchaseOrderEvent): Promise<void>;
  /** Linha do tempo em ordem estável: `ORDER BY occurred_at, id`. */
  listEvents(tx: Tx, scope: PurchaseScope, orderId: string): Promise<PurchaseOrderEvent[]>;
  /**
   * F5-C2 (T6 da ADR-0007 §2.9): trava o pedido para o recebimento — cabeçalho `FOR UPDATE` e depois as linhas
   * `FOR UPDATE` por id (a mesma ordem cabeçalho → linhas da edição do rascunho) — e devolve o estado travado.
   */
  lockForReceiving(tx: Tx, scope: PurchaseScope, id: string): Promise<PurchaseOrderRecord | null>;
  /** F5-C2: soma a quantidade recebida (unidade de compra) às linhas, em ordem de id; o pedido já está travado. */
  addReceivedQty(tx: Tx, scope: PurchaseScope, orderId: string, increments: ReadonlyArray<{ lineId: string; qtyMilli: number }>, updatedBy: string): Promise<void>;
}

export const emptyCounters = (): Record<PurchaseOrderStatus, number> =>
  Object.fromEntries(PURCHASE_ORDER_STATUSES.map((status) => [status, 0])) as Record<PurchaseOrderStatus, number>;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const ORDER_COLUMNS = sql`
  o.id::text AS id, o.number, o.status, o.supplier_party_id::text AS supplier_party_id, o.business_unit_id::text AS business_unit_id,
  o.location_id::text AS location_id, o.expected_on::text AS expected_on, o.payment_terms,
  o.goods_cents::text AS goods_cents, o.freight_cents::text AS freight_cents, o.insurance_cents::text AS insurance_cents,
  o.other_cents::text AS other_cents, o.discount_cents::text AS discount_cents, o.total_cents::text AS total_cents,
  o.quotation_id::text AS quotation_id, o.notes, o.version, o.created_by, o.created_at, o.updated_at, o.updated_by, o.submitted_by, o.submitted_at,
  o.approved_by, o.approved_at, o.cancelled_by, o.cancelled_at, o.cancel_reason, o.legacy_source,
  o.idempotency_key, o.request_fingerprint, o.approval_idempotency_key, o.approval_preview_hash`;

function termsOf(value: unknown): PaymentTerms {
  const raw = typeof value === 'string' ? JSON.parse(value) as unknown : value;
  const items = Array.isArray(raw) ? raw : [];
  return { installments: items.map((item) => ({ days: Number((item as { days: unknown }).days), percentPpm: Number((item as { percentPpm: unknown }).percentPpm) })) };
}

function lineOf(row: DbRow): PurchaseOrderLine {
  return {
    id: String(row.id),
    lineNo: Number(row.line_no),
    productId: String(row.product_id),
    description: String(row.description),
    qtyMilli: qtyOf(row.qty),
    purchaseUnit: String(row.purchase_unit),
    conversionFactor4: factor4Of(row.conversion_factor),
    unitPriceCents: centsOf(row.unit_price_cents),
    discountCents: centsOf(row.discount_cents),
    ipiCents: centsOf(row.ipi_cents),
    icmsStCents: centsOf(row.icms_st_cents),
    lineTotalCents: centsOf(row.line_total_cents),
    receivedQtyMilli: qtyOf(row.received_qty),
  };
}

function orderOf(row: DbRow, lines: PurchaseOrderLine[]): PurchaseOrderRecord {
  return {
    id: String(row.id),
    number: String(row.number),
    status: String(row.status) as PurchaseOrderStatus,
    supplierPartyId: String(row.supplier_party_id),
    businessUnitId: textOrNull(row.business_unit_id),
    locationId: String(row.location_id),
    expectedOn: textOrNull(row.expected_on),
    paymentTerms: termsOf(row.payment_terms),
    goodsCents: centsOf(row.goods_cents),
    freightCents: centsOf(row.freight_cents),
    insuranceCents: centsOf(row.insurance_cents),
    otherCents: centsOf(row.other_cents),
    discountCents: centsOf(row.discount_cents),
    totalCents: centsOf(row.total_cents),
    lines,
    quotationId: textOrNull(row.quotation_id),
    notes: textOrNull(row.notes),
    version: Number(row.version),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    updatedBy: textOrNull(row.updated_by),
    submittedBy: textOrNull(row.submitted_by),
    submittedAt: isoOrNull(row.submitted_at),
    approvedBy: textOrNull(row.approved_by),
    approvedAt: isoOrNull(row.approved_at),
    cancelledBy: textOrNull(row.cancelled_by),
    cancelledAt: isoOrNull(row.cancelled_at),
    cancelReason: textOrNull(row.cancel_reason),
    legacySource: textOrNull(row.legacy_source),
    idempotencyKey: textOrNull(row.idempotency_key),
    requestFingerprint: textOrNull(row.request_fingerprint),
    approvalIdempotencyKey: textOrNull(row.approval_idempotency_key),
    approvalPreviewHash: textOrNull(row.approval_preview_hash),
  };
}

function eventOf(row: DbRow): PurchaseOrderEvent {
  const details = typeof row.details === 'string' ? JSON.parse(row.details) as Record<string, unknown> : (row.details ?? {}) as Record<string, unknown>;
  return {
    id: String(row.id),
    orderId: String(row.order_id),
    kind: String(row.kind) as PurchaseOrderEvent['kind'],
    fromStatus: textOrNull(row.from_status) as PurchaseOrderStatus | null,
    toStatus: textOrNull(row.to_status) as PurchaseOrderStatus | null,
    details,
    occurredAt: iso(row.occurred_at),
    createdBy: String(row.created_by),
  };
}

function termsJson(terms: PaymentTerms): string {
  return JSON.stringify(terms.installments.map((item) => ({ days: item.days, percentPpm: item.percentPpm })));
}

function translateInsert(error: unknown): never {
  const { code, constraint } = databaseErrorCode(error);
  if (code === '23505') {
    if (constraint === 'purchase_orders_idempotency_key') throw new PurchaseRepositoryConflict('idempotency');
    if (constraint === 'purchase_orders_quotation_supplier_key') throw new PurchaseRepositoryConflict('quotation_supplier');
    if (constraint === 'purchase_orders_number_key' || constraint === 'purchase_orders_sequence_key') throw new PurchaseRepositoryConflict('number');
  }
  throw error;
}

export class PostgresPurchaseOrderRepository implements PurchaseOrderRepository<DatabaseTransaction> {
  async claimNumber(tx: DatabaseTransaction, scope: PurchaseScope): Promise<number> {
    const rows = await queryRows(tx, sql`
      INSERT INTO public.purchase_sequences AS seq (tenant_id, company_id, kind, next_value)
      VALUES (${scope.tenantId}, ${scope.companyId}, 'pedido_compra', 2)
      ON CONFLICT (tenant_id, company_id, kind)
      DO UPDATE SET next_value = seq.next_value + 1, updated_at = pg_catalog.now()
      RETURNING (seq.next_value - 1)::text AS issued`);
    const issued = Number(rows[0]?.issued);
    if (!Number.isSafeInteger(issued) || issued < 1) throw new Error('PURCHASE_SEQUENCE_OUT_OF_RANGE');
    return issued;
  }

  async find(tx: DatabaseTransaction, scope: PurchaseScope, id: string, options: { lock?: boolean } = {}): Promise<PurchaseOrderRecord | null> {
    const rows = await queryRows(tx, options.lock
      ? sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o
             WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id}::uuid FOR UPDATE`
      : sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o
             WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id}::uuid`);
    const row = rows[0];
    if (!row) return null;
    return orderOf(row, await this.linesOf(tx, scope, [String(row.id)]).then((map) => map.get(String(row.id)) ?? []));
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseOrderRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.created_by = ${createdBy} AND o.idempotency_key = ${key}`);
    const row = rows[0];
    if (!row) return null;
    return orderOf(row, (await this.linesOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }

  async listByQuotation(tx: DatabaseTransaction, scope: PurchaseScope, quotationId: string): Promise<PurchaseOrderRecord[]> {
    const rows = await queryRows(tx, sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.quotation_id = ${quotationId}::uuid
      ORDER BY o.sequence_number, o.id`);
    return this.withLines(tx, scope, rows);
  }

  async insert(tx: DatabaseTransaction, scope: PurchaseScope, order: PurchaseOrderRecord): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, business_unit_id,
          location_id, expected_on, payment_terms, goods_cents, freight_cents, insurance_cents, other_cents, discount_cents, total_cents,
          quotation_id, notes, idempotency_key, request_fingerprint, version, created_at, created_by, updated_by)
        VALUES (${order.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${order.number}, ${sequenceOf(order.number)}, ${order.status},
          ${order.supplierPartyId}::uuid, ${order.businessUnitId}::uuid, ${order.locationId}::uuid, ${order.expectedOn}::date,
          ${termsJson(order.paymentTerms)}::jsonb, ${order.goodsCents}, ${order.freightCents}, ${order.insuranceCents}, ${order.otherCents},
          ${order.discountCents}, ${order.totalCents}, ${order.quotationId}::uuid, ${order.notes}, ${order.idempotencyKey},
          ${order.requestFingerprint}, ${order.version}, ${order.createdAt}::timestamptz, ${order.createdBy}, ${order.createdBy})`);
    } catch (error) {
      translateInsert(error);
    }
    await this.insertLines(tx, scope, order);
  }

  async replaceDraft(tx: DatabaseTransaction, scope: PurchaseScope, order: PurchaseOrderRecord, previousVersion: number): Promise<boolean> {
    const updated = await queryRows(tx, sql`
      UPDATE public.purchase_orders AS o SET supplier_party_id = ${order.supplierPartyId}::uuid, business_unit_id = ${order.businessUnitId}::uuid,
        location_id = ${order.locationId}::uuid, expected_on = ${order.expectedOn}::date, payment_terms = ${termsJson(order.paymentTerms)}::jsonb,
        goods_cents = ${order.goodsCents}, freight_cents = ${order.freightCents}, insurance_cents = ${order.insuranceCents},
        other_cents = ${order.otherCents}, discount_cents = ${order.discountCents}, total_cents = ${order.totalCents}, notes = ${order.notes},
        version = ${order.version}, updated_by = ${updatedByOf(order)}
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${order.id}::uuid
         AND o.version = ${previousVersion} AND o.status = 'rascunho'
      RETURNING o.id::text AS id`);
    if (updated.length === 0) return false;
    await tx.execute(sql`DELETE FROM public.purchase_order_lines AS l
      WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.order_id = ${order.id}::uuid`);
    await this.insertLines(tx, scope, order);
    return true;
  }

  async updateStatus(tx: DatabaseTransaction, scope: PurchaseScope, id: string, change: PurchaseOrderStatusChange, previousVersion: number): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_orders AS o SET status = ${change.status}, version = ${change.version}, updated_by = ${change.updatedBy},
        submitted_at = COALESCE(${change.submittedAt ?? null}::timestamptz, o.submitted_at),
        submitted_by = COALESCE(${change.submittedBy ?? null}, o.submitted_by),
        approved_at = COALESCE(${change.approvedAt ?? null}::timestamptz, o.approved_at),
        approved_by = COALESCE(${change.approvedBy ?? null}, o.approved_by),
        approval_idempotency_key = COALESCE(${change.approvalIdempotencyKey ?? null}, o.approval_idempotency_key),
        approval_preview_hash = COALESCE(${change.approvalPreviewHash ?? null}, o.approval_preview_hash),
        cancelled_at = COALESCE(${change.cancelledAt ?? null}::timestamptz, o.cancelled_at),
        cancelled_by = COALESCE(${change.cancelledBy ?? null}, o.cancelled_by),
        cancel_reason = COALESCE(${change.cancelReason ?? null}, o.cancel_reason)
       WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id}::uuid AND o.version = ${previousVersion}
      RETURNING o.id::text AS id`);
    return rows.length > 0;
  }

  async list(tx: DatabaseTransaction, scope: PurchaseScope, query: PurchaseOrderListQuery): Promise<PurchaseOrderListResult> {
    const visible = sql`o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId}
      ${query.createdBy === undefined ? sql`` : sql`AND o.created_by = ${query.createdBy}`}
      ${query.visibleBusinessUnitIds === 'all' ? sql`` : sql`AND (o.business_unit_id IS NULL OR o.business_unit_id::text = ANY(${textArray(query.visibleBusinessUnitIds)}))`}
      ${query.supplierPartyId === undefined ? sql`` : sql`AND o.supplier_party_id = ${query.supplierPartyId}::uuid`}`;
    const filtered = sql`${visible} ${query.status === undefined ? sql`` : sql`AND o.status = ${query.status}`}`;
    const rows = await queryRows(tx, sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o WHERE ${filtered}
      ORDER BY o.created_at DESC, o.id DESC LIMIT ${query.limit} OFFSET ${query.offset}`);
    const totals = await queryRows(tx, sql`SELECT o.status, pg_catalog.count(*)::text AS total FROM public.purchase_orders AS o WHERE ${visible}
      GROUP BY o.status ORDER BY o.status`);
    const counters = emptyCounters();
    for (const row of totals) counters[String(row.status) as PurchaseOrderStatus] = Number(row.total);
    const total = query.status === undefined ? Object.values(counters).reduce((sum, value) => sum + value, 0) : counters[query.status];
    return { items: await this.withLines(tx, scope, rows), total, counters };
  }

  async insertEvent(tx: DatabaseTransaction, scope: PurchaseScope, event: PurchaseOrderEvent): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.purchase_order_events (id, tenant_id, company_id, order_id, kind, from_status, to_status, details, occurred_at, created_by)
      VALUES (${event.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${event.orderId}::uuid, ${event.kind}, ${event.fromStatus}, ${event.toStatus},
        ${JSON.stringify(event.details)}::jsonb, ${event.occurredAt}::timestamptz, ${event.createdBy})`);
  }

  async listEvents(tx: DatabaseTransaction, scope: PurchaseScope, orderId: string): Promise<PurchaseOrderEvent[]> {
    const rows = await queryRows(tx, sql`
      SELECT e.id::text AS id, e.order_id::text AS order_id, e.kind, e.from_status, e.to_status, e.details, e.occurred_at, e.created_by
        FROM public.purchase_order_events AS e
       WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.order_id = ${orderId}::uuid
       ORDER BY e.occurred_at, e.id`);
    return rows.map(eventOf);
  }

  async lockForReceiving(tx: DatabaseTransaction, scope: PurchaseScope, id: string): Promise<PurchaseOrderRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${ORDER_COLUMNS} FROM public.purchase_orders AS o
      WHERE o.tenant_id = ${scope.tenantId} AND o.company_id = ${scope.companyId} AND o.id = ${id}::uuid FOR UPDATE`);
    const row = rows[0];
    if (!row) return null;
    await tx.execute(sql`SELECT l.id FROM public.purchase_order_lines AS l
      WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.order_id = ${id}::uuid ORDER BY l.id FOR UPDATE`);
    return orderOf(row, (await this.linesOf(tx, scope, [String(row.id)])).get(String(row.id)) ?? []);
  }

  async addReceivedQty(tx: DatabaseTransaction, scope: PurchaseScope, orderId: string, increments: ReadonlyArray<{ lineId: string; qtyMilli: number }>,
    updatedBy: string): Promise<void> {
    for (const item of [...increments].sort((left, right) => (left.lineId < right.lineId ? -1 : left.lineId > right.lineId ? 1 : 0))) {
      const rows = await queryRows(tx, sql`
        UPDATE public.purchase_order_lines AS l SET received_qty = l.received_qty + ${qtyText(item.qtyMilli)}::numeric, updated_by = ${updatedBy}
         WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.order_id = ${orderId}::uuid AND l.id = ${item.lineId}::uuid
        RETURNING l.id::text AS id`);
      // FIX-F5-O3 (B1): a linha do pedido sumiu no meio (o confirm trava o pedido em T6): erro de domínio em português.
      if (rows.length !== 1) throw new PurchaseError('PURCHASE_ORDER_CONCURRENT_UPDATE', undefined, { orderLineId: item.lineId });
    }
  }

  private async insertLines(tx: DatabaseTransaction, scope: PurchaseScope, order: PurchaseOrderRecord): Promise<void> {
    for (const line of order.lines) {
      await tx.execute(sql`
        INSERT INTO public.purchase_order_lines (id, tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit,
          conversion_factor, unit_price_cents, discount_cents, ipi_cents, icms_st_cents, line_total_cents, received_qty, created_by)
        VALUES (${line.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${order.id}::uuid, ${line.lineNo}, ${line.productId}::uuid, ${line.description},
          ${qtyText(line.qtyMilli)}::numeric, ${line.purchaseUnit}, ${factor4Text(line.conversionFactor4)}::numeric, ${line.unitPriceCents},
          ${line.discountCents}, ${line.ipiCents}, ${line.icmsStCents}, ${line.lineTotalCents}, ${qtyText(line.receivedQtyMilli)}::numeric,
          ${updatedByOf(order)})`);
    }
  }

  private async linesOf(tx: DatabaseTransaction, scope: PurchaseScope, orderIds: readonly string[]): Promise<Map<string, PurchaseOrderLine[]>> {
    const map = new Map<string, PurchaseOrderLine[]>();
    if (orderIds.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT l.id::text AS id, l.order_id::text AS order_id, l.line_no, l.product_id::text AS product_id, l.description, l.qty::text AS qty,
             l.purchase_unit, l.conversion_factor::text AS conversion_factor, l.unit_price_cents::text AS unit_price_cents,
             l.discount_cents::text AS discount_cents, l.ipi_cents::text AS ipi_cents, l.icms_st_cents::text AS icms_st_cents,
             l.line_total_cents::text AS line_total_cents, l.received_qty::text AS received_qty
        FROM public.purchase_order_lines AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.order_id::text = ANY(${textArray(orderIds)})
       ORDER BY l.order_id, l.line_no, l.id`);
    for (const row of rows) {
      const key = String(row.order_id);
      map.set(key, [...(map.get(key) ?? []), lineOf(row)]);
    }
    return map;
  }

  private async withLines(tx: DatabaseTransaction, scope: PurchaseScope, rows: DbRow[]): Promise<PurchaseOrderRecord[]> {
    const lines = await this.linesOf(tx, scope, rows.map((row) => String(row.id)));
    return rows.map((row) => orderOf(row, lines.get(String(row.id)) ?? []));
  }
}

/** Lista de texto como parâmetro `text[]` (cada valor vai como parâmetro, nunca no SQL). */
function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

function sequenceOf(number: string): number {
  const match = /^PC-(\d{6,})$/u.exec(number);
  if (!match) throw new Error('PURCHASE_NUMBER_INVALID');
  return Number(match[1]);
}

/** Quem grava a linha agora: o autor da última mudança (no rascunho trocado, quem editou). */
function updatedByOf(order: PurchaseOrderRecord): string {
  return order.updatedBy ?? order.createdBy;
}
