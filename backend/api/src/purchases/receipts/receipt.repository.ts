import { sql } from 'drizzle-orm';

import { uuidList } from '../../inventory/ledger/sql-lists.js';

import { centsOf, factor4Of, factor4Text, iso, isoOrNull, qtyOf, qtyText, queryRows, textOrNull } from '../purchase-db.js';
import { databaseErrorCode } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';
import { PurchaseReceiptError } from './receipt.errors.js';

import type { AcquisitionCreditPolicy } from '../../../../shared/src/acquisition-credits.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { DbRow } from '../purchase-db.js';
import type { PurchaseScope } from '../purchases.types.js';
import type {
  Divergence, DivergenceKind, PurchaseReceiptSource, PurchaseReceiptStatus, ReceiptHeaderCosts, ReceiptLine, ReceiptLineInvoiceTax, ReceiptLineReform, ReceiptListQuery, ReceiptRecord,
} from './receipt.types.js';

/**
 * F5-C2: armazenamento do recebimento. `Tx` é a transação da operação (escopo da empresa, RLS); nenhum método abre
 * conexão. `find(..., { lock: true })` é o T1 da ADR-0007 §2.9 (o recebimento é o portão; `FOR UPDATE` no cabeçalho, que
 * serializa itens e divergências: só mudam com o cabeçalho travado). Quem grava a linha do tempo do pedido e trava o
 * pedido (T6) é o repositório de pedidos da C1.
 */
export interface ReceiptRepository<Tx> {
  find(tx: Tx, scope: PurchaseScope, id: string, options?: { lock?: boolean }): Promise<ReceiptRecord | null>;
  /** JUNCAO-O11 (triagem O10, T5): unidade e autor de vários recebimentos numa leitura só (a regra de alcance do serviço). */
  visibilityOf(tx: Tx, scope: PurchaseScope, ids: readonly string[]): Promise<Array<{ id: string; businessUnitId: string | null; createdBy: string }>>;
  /** A chave é de quem envia (índice único por empresa, autor e chave). */
  findByIdempotencyKey(tx: Tx, scope: PurchaseScope, key: string, createdBy: string): Promise<ReceiptRecord | null>;
  /** Grava o cabeçalho (rascunho, sem itens). Chave repetida → `PurchaseRepositoryConflict('idempotency')`. */
  insert(tx: Tx, scope: PurchaseScope, record: ReceiptRecord): Promise<void>;
  /** Troca itens, divergências e despesas do cabeçalho (em conferência) se a versão gravada ainda é `previousVersion`. */
  replaceLines(tx: Tx, scope: PurchaseScope, record: ReceiptRecord, previousVersion: number): Promise<boolean>;
  /** Depois do `post`: o movimento e o lote de cada linha (o banco confere quantidade, custo e origem). */
  markLinesPosted(tx: Tx, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; movementId: string; lotId: string | null }>, updatedBy: string): Promise<void>;
  acceptDivergences(tx: Tx, scope: PurchaseScope, receiptId: string, ids: readonly string[], at: string, by: string): Promise<void>;
  /** FIX-F6-RISCO b: a parte de cada linha no valor cobrado informado, no recebimento feito à mão ainda em conferência (só inserção). */
  insertChargedShares(tx: Tx, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; reform: ReceiptLineReform }>, by: string): Promise<void>;
  /** em_conferencia → confirmado. */
  confirm(tx: Tx, scope: PurchaseScope, id: string, change: { version: number; key: string; fingerprint: string; at: string; by: string }, previousVersion: number): Promise<boolean>;
  /** rascunho/em_conferencia → cancelado. */
  cancel(tx: Tx, scope: PurchaseScope, id: string, change: { version: number; reason: string; at: string; by: string }, previousVersion: number): Promise<boolean>;
  /** Liga a conta a pagar (C4) ao recebimento confirmado, uma vez. */
  setPayable(tx: Tx, scope: PurchaseScope, id: string, payableDocumentId: string, version: number, previousVersion: number, by: string): Promise<boolean>;
  /**
   * F5-C4: liga a nota recebida a um recebimento MANUAL confirmado (XML que chega depois), uma vez, e a conta a pagar se ele
   * ainda não tem (a da nota). `false` se a versão mudou, ele não está confirmado ou já tem nota.
   */
  setReceivedDocument(tx: Tx, scope: PurchaseScope, id: string, change: { receivedFiscalDocumentId: string; payableDocumentId: string | null; version: number; by: string },
    previousVersion: number): Promise<boolean>;
  list(tx: Tx, scope: PurchaseScope, query: ReceiptListQuery): Promise<{ items: ReceiptRecord[]; total: number }>;
  /** Σ das despesas do cabeçalho dos recebimentos CONFIRMADOS de um pedido (para sugerir o que falta no próximo). */
  confirmedHeaderTotals(tx: Tx, scope: PurchaseScope, purchaseOrderId: string): Promise<ReceiptHeaderCosts>;
}

/** Regras de lote do catálogo (preparo da conferência; o razão confere de novo no `post`). */
export interface ReceiptCatalogReader<Tx> {
  lotRules(tx: Tx, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, { tracksLots: boolean; tracksExpiry: boolean }>>;
  /** O NCM do cadastro de cada produto; `null` ou ausente = sem NCM. */
  ncms(tx: Tx, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, string | null>>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const RECEIPT_COLUMNS = sql`
  r.id::text AS id, r.purchase_order_id::text AS purchase_order_id, r.supplier_party_id::text AS supplier_party_id, r.location_id::text AS location_id,
  r.business_unit_id::text AS business_unit_id, r.status, r.source, r.freight_cents::text AS freight_cents, r.insurance_cents::text AS insurance_cents,
  r.other_cents::text AS other_cents, r.discount_cents::text AS discount_cents, r.goods_cents::text AS goods_cents, r.total_cost_cents::text AS total_cost_cents,
  r.received_fiscal_document_id::text AS received_fiscal_document_id, r.payable_document_id::text AS payable_document_id, r.idempotency_key, r.request_fingerprint,
  r.confirm_idempotency_key, r.confirm_fingerprint, r.version, r.created_by, r.created_at, r.updated_at, r.updated_by, r.confirmed_at, r.confirmed_by,
  r.cancelled_at, r.cancelled_by, r.cancel_reason`;

function lineOf(row: DbRow): ReceiptLine {
  const code = textOrNull(row.lot_code);
  return {
    id: String(row.id),
    lineNo: Number(row.line_no),
    orderLineId: textOrNull(row.order_line_id),
    productId: String(row.product_id),
    qtyMilli: qtyOf(row.qty),
    purchaseUnit: String(row.purchase_unit),
    conversionFactor4: factor4Of(row.conversion_factor),
    stockQtyMilli: qtyOf(row.stock_qty),
    unitPriceCents: centsOf(row.unit_price_cents),
    discountCents: centsOf(row.discount_cents),
    ipiCents: centsOf(row.ipi_cents),
    icmsStCents: centsOf(row.icms_st_cents),
    productCents: centsOf(row.product_cents),
    costCents: centsOf(row.cost_cents),
    lot: code === null ? null : {
      code,
      ...(row.lot_expires_on ? { expiresOn: String(row.lot_expires_on) } : {}),
      ...(row.lot_manufactured_on ? { manufacturedOn: String(row.lot_manufactured_on) } : {}),
    },
    stockMovementId: textOrNull(row.stock_movement_id),
    lotId: textOrNull(row.lot_id),
    // F5-C3: nItem da NF-e (recebimento de origem xml); null na linha conferida à mão.
    xmlItemNumber: row.xml_item_number === null || row.xml_item_number === undefined ? null : Number(row.xml_item_number),
    ...(row.reform_treatment === null || row.reform_treatment === undefined ? {} : { reform: reformOf(row) }),
    ...(row.invoice_issued_on === null || row.invoice_issued_on === undefined ? {} : { invoiceTax: invoiceTaxOf(row) }),
  };
}

/** O imposto da nota de papel na linha do recebimento feito à mão. */
function invoiceTaxOf(row: DbRow): ReceiptLineInvoiceTax {
  return {
    issuedOn: String(row.invoice_issued_on), supplierRegime: String(row.invoice_supplier_regime) as ReceiptLineInvoiceTax['supplierRegime'], icmsCents: centsOf(row.invoice_icms_cents),
    pisCofinsTaxed: row.invoice_pis_cofins_taxed === true, ownUse: row.invoice_own_use === true,
    credits: { icmsCents: centsOf(row.credit_icms_cents), pisCents: centsOf(row.credit_pis_cents), cofinsCents: centsOf(row.credit_cofins_cents) },
  };
}

/** FIX-CUSTO-2027: os impostos por fora da linha (nota de 2027 em diante). */
function reformOf(row: DbRow): ReceiptLineReform {
  return {
    issuedOn: String(row.reform_issued_on), treatment: String(row.reform_treatment) as ReceiptLineReform['treatment'], cbsCents: centsOf(row.cbs_cents), ibsCents: centsOf(row.ibs_cents),
    monoCbsCents: centsOf(row.mono_cbs_cents), monoIbsCents: centsOf(row.mono_ibs_cents), selectiveCents: centsOf(row.selective_cents), addedToCostCents: centsOf(row.added_to_cost_cents),
    cbsCreditCents: centsOf(row.cbs_credit_cents), ibsCreditCents: centsOf(row.ibs_credit_cents), creditStatus: String(row.credit_status) as ReceiptLineReform['creditStatus'],
    payableCents: centsOf(row.payable_cents), amountDueSource: String(row.amount_due_source) as ReceiptLineReform['amountDueSource'],
  };
}

function divergenceOf(row: DbRow): Divergence {
  return {
    id: String(row.id), kind: String(row.kind) as DivergenceKind, lineId: String(row.receipt_line_id), expected: String(row.expected), received: String(row.received),
    blocking: row.blocking === true, acceptedAt: isoOrNull(row.accepted_at), acceptedBy: textOrNull(row.accepted_by),
  };
}

function receiptOf(row: DbRow, lines: ReceiptLine[], divergences: Divergence[]): ReceiptRecord {
  return {
    id: String(row.id),
    purchaseOrderId: textOrNull(row.purchase_order_id),
    supplierPartyId: String(row.supplier_party_id),
    locationId: String(row.location_id),
    businessUnitId: textOrNull(row.business_unit_id),
    status: String(row.status) as PurchaseReceiptStatus,
    source: String(row.source) as PurchaseReceiptSource,
    header: { freightCents: centsOf(row.freight_cents), insuranceCents: centsOf(row.insurance_cents), otherCents: centsOf(row.other_cents), discountCents: centsOf(row.discount_cents) },
    goodsCents: centsOf(row.goods_cents),
    totalCostCents: centsOf(row.total_cost_cents),
    lines,
    divergences,
    receivedFiscalDocumentId: textOrNull(row.received_fiscal_document_id),
    payableDocumentId: textOrNull(row.payable_document_id),
    version: Number(row.version),
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    updatedBy: textOrNull(row.updated_by),
    confirmedAt: isoOrNull(row.confirmed_at),
    confirmedBy: textOrNull(row.confirmed_by),
    cancelledAt: isoOrNull(row.cancelled_at),
    cancelledBy: textOrNull(row.cancelled_by),
    cancelReason: textOrNull(row.cancel_reason),
    idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint),
    confirmIdempotencyKey: textOrNull(row.confirm_idempotency_key),
    confirmFingerprint: textOrNull(row.confirm_fingerprint),
  };
}

function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

export class PostgresReceiptRepository implements ReceiptRepository<DatabaseTransaction> {
  async visibilityOf(tx: DatabaseTransaction, scope: PurchaseScope, ids: readonly string[]): Promise<Array<{ id: string; businessUnitId: string | null; createdBy: string }>> {
    if (ids.length === 0) return [];
    const rows = await queryRows(tx, sql`SELECT r.id::text AS id, r.business_unit_id::text AS business_unit_id, r.created_by FROM public.purchase_receipts AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ANY(${uuidList(ids)}) ORDER BY r.id`);
    return rows.map((row) => ({ id: String(row.id), businessUnitId: textOrNull(row.business_unit_id), createdBy: String(row.created_by) }));
  }

  async find(tx: DatabaseTransaction, scope: PurchaseScope, id: string, options: { lock?: boolean } = {}): Promise<ReceiptRecord | null> {
    const rows = await queryRows(tx, options.lock
      ? sql`SELECT ${RECEIPT_COLUMNS} FROM public.purchase_receipts AS r
             WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid FOR UPDATE`
      : sql`SELECT ${RECEIPT_COLUMNS} FROM public.purchase_receipts AS r
             WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid`);
    return rows[0] ? (await this.withChildren(tx, scope, rows))[0]! : null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: PurchaseScope, key: string, createdBy: string): Promise<ReceiptRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${RECEIPT_COLUMNS} FROM public.purchase_receipts AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.created_by = ${createdBy} AND r.idempotency_key = ${key}`);
    return rows[0] ? (await this.withChildren(tx, scope, rows))[0]! : null;
  }

  async insert(tx: DatabaseTransaction, scope: PurchaseScope, record: ReceiptRecord): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_receipts (id, tenant_id, company_id, purchase_order_id, supplier_party_id, location_id, business_unit_id, status, source,
          freight_cents, insurance_cents, other_cents, discount_cents, goods_cents, total_cost_cents, received_fiscal_document_id, idempotency_key, request_fingerprint,
          version, created_at, created_by, updated_by)
        VALUES (${record.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${record.purchaseOrderId}::uuid, ${record.supplierPartyId}::uuid, ${record.locationId}::uuid,
          ${record.businessUnitId}::uuid, ${record.status}, ${record.source}, ${record.header.freightCents}, ${record.header.insuranceCents}, ${record.header.otherCents},
          ${record.header.discountCents}, ${record.goodsCents}, ${record.totalCostCents}, ${record.receivedFiscalDocumentId}::uuid, ${record.idempotencyKey},
          ${record.requestFingerprint}, ${record.version}, ${record.createdAt}::timestamptz, ${record.createdBy}, ${record.createdBy})`);
    } catch (error) {
      const { code, constraint } = databaseErrorCode(error);
      if (code === '23505' && constraint === 'purchase_receipts_idempotency_key') throw new PurchaseRepositoryConflict('idempotency');
      throw error;
    }
  }

  async replaceLines(tx: DatabaseTransaction, scope: PurchaseScope, record: ReceiptRecord, previousVersion: number): Promise<boolean> {
    const updated = await queryRows(tx, sql`
      UPDATE public.purchase_receipts AS r SET status = ${record.status}, freight_cents = ${record.header.freightCents}, insurance_cents = ${record.header.insuranceCents},
        other_cents = ${record.header.otherCents}, discount_cents = ${record.header.discountCents}, goods_cents = ${record.goodsCents},
        total_cost_cents = ${record.totalCostCents}, version = ${record.version}, updated_by = ${record.updatedBy}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${record.id}::uuid AND r.version = ${previousVersion}
         AND r.status IN ('rascunho', 'em_conferencia')
      RETURNING r.id::text AS id`);
    if (updated.length === 0) return false;
    await tx.execute(sql`DELETE FROM public.purchase_receipt_divergences AS d
      WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.receipt_id = ${record.id}::uuid`);
    await tx.execute(sql`DELETE FROM public.purchase_receipt_lines AS l
      WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.receipt_id = ${record.id}::uuid`);
    for (const line of record.lines) {
      await tx.execute(sql`
        INSERT INTO public.purchase_receipt_lines (id, tenant_id, company_id, receipt_id, line_no, order_line_id, product_id, qty, purchase_unit, conversion_factor,
          stock_qty, unit_price_cents, discount_cents, ipi_cents, icms_st_cents, product_cents, cost_cents, lot_code, lot_expires_on, lot_manufactured_on, xml_item_number,
          invoice_issued_on, invoice_supplier_regime, invoice_icms_cents, invoice_pis_cofins_taxed, invoice_own_use, credit_icms_cents, credit_pis_cents, credit_cofins_cents, created_by, updated_by)
        VALUES (${line.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${record.id}::uuid, ${line.lineNo}, ${line.orderLineId}::uuid, ${line.productId}::uuid,
          ${qtyText(line.qtyMilli)}::numeric, ${line.purchaseUnit}, ${factor4Text(line.conversionFactor4)}::numeric, ${qtyText(line.stockQtyMilli)}::numeric,
          ${line.unitPriceCents}, ${line.discountCents}, ${line.ipiCents}, ${line.icmsStCents}, ${line.productCents}, ${line.costCents}, ${line.lot?.code ?? null},
          ${line.lot?.expiresOn ?? null}::date, ${line.lot?.manufacturedOn ?? null}::date, ${line.xmlItemNumber ?? null}::integer,
          ${line.invoiceTax?.issuedOn ?? null}::date, ${line.invoiceTax?.supplierRegime ?? null}, ${line.invoiceTax?.icmsCents ?? null}::bigint, ${line.invoiceTax?.pisCofinsTaxed ?? null}::boolean,
          ${line.invoiceTax?.ownUse ?? null}::boolean, ${line.invoiceTax?.credits.icmsCents ?? null}::bigint, ${line.invoiceTax?.credits.pisCents ?? null}::bigint, ${line.invoiceTax?.credits.cofinsCents ?? null}::bigint,
          ${record.updatedBy ?? record.createdBy}, ${record.updatedBy ?? record.createdBy})`);
      // FIX-CUSTO-2027: os impostos por fora da linha (só na nota de 2027 em diante), à parte e só inserção.
      if (line.reform) await this.insertReform(tx, scope, record.id, line.id, line.reform, record.updatedBy ?? record.createdBy);
    }
    for (const item of record.divergences) {
      await tx.execute(sql`
        INSERT INTO public.purchase_receipt_divergences (id, tenant_id, company_id, receipt_id, receipt_line_id, kind, expected, received, blocking, created_by)
        VALUES (${item.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${record.id}::uuid, ${item.lineId}::uuid, ${item.kind}, ${item.expected}, ${item.received},
          ${item.blocking}, ${record.updatedBy ?? record.createdBy})`);
    }
    return true;
  }

  private async insertReform(tx: DatabaseTransaction, scope: PurchaseScope, receiptId: string, lineId: string, reform: ReceiptLineReform, by: string): Promise<void> {
    await tx.execute(sql`
      INSERT INTO public.purchase_receipt_line_reform_taxes (tenant_id, company_id, receipt_id, receipt_line_id, issued_on, treatment, cbs_cents, ibs_cents,
        mono_cbs_cents, mono_ibs_cents, selective_cents, added_to_cost_cents, cbs_credit_cents, ibs_credit_cents, credit_status, payable_cents, amount_due_source, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${receiptId}::uuid, ${lineId}::uuid, ${reform.issuedOn}::date, ${reform.treatment}, ${reform.cbsCents}, ${reform.ibsCents},
        ${reform.monoCbsCents}, ${reform.monoIbsCents}, ${reform.selectiveCents}, ${reform.addedToCostCents}, ${reform.cbsCreditCents}, ${reform.ibsCreditCents},
        ${reform.creditStatus}, ${reform.payableCents}, ${reform.amountDueSource}, ${by})`);
  }

  async insertChargedShares(tx: DatabaseTransaction, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; reform: ReceiptLineReform }>, by: string): Promise<void> {
    for (const line of lines) await this.insertReform(tx, scope, receiptId, line.lineId, line.reform, by);
  }

  async markLinesPosted(tx: DatabaseTransaction, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; movementId: string; lotId: string | null }>,
    updatedBy: string): Promise<void> {
    for (const line of lines) {
      const rows = await queryRows(tx, sql`
        UPDATE public.purchase_receipt_lines AS l SET stock_movement_id = ${line.movementId}::uuid, lot_id = ${line.lotId}::uuid, updated_by = ${updatedBy}
         WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.receipt_id = ${receiptId}::uuid AND l.id = ${line.lineId}::uuid
        RETURNING l.id::text AS id`);
      // FIX-F5-O3 (B1): a linha sumiu ou mudou no meio (o confirm trava o recebimento): erro de domínio em português.
      if (rows.length !== 1) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE', undefined, { lineId: line.lineId });
    }
  }

  async acceptDivergences(tx: DatabaseTransaction, scope: PurchaseScope, receiptId: string, ids: readonly string[], at: string, by: string): Promise<void> {
    if (ids.length === 0) return;
    await tx.execute(sql`
      UPDATE public.purchase_receipt_divergences AS d SET accepted_at = ${at}::timestamptz, accepted_by = ${by}
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.receipt_id = ${receiptId}::uuid AND d.id::text = ANY(${textArray(ids)})`);
  }

  async confirm(tx: DatabaseTransaction, scope: PurchaseScope, id: string, change: { version: number; key: string; fingerprint: string; at: string; by: string },
    previousVersion: number): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_receipts AS r SET status = 'confirmado', version = ${change.version}, confirm_idempotency_key = ${change.key},
        confirm_fingerprint = ${change.fingerprint}, confirmed_at = ${change.at}::timestamptz, confirmed_by = ${change.by}, updated_by = ${change.by}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid AND r.version = ${previousVersion}
      RETURNING r.id::text AS id`);
    return rows.length > 0;
  }

  async cancel(tx: DatabaseTransaction, scope: PurchaseScope, id: string, change: { version: number; reason: string; at: string; by: string }, previousVersion: number): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_receipts AS r SET status = 'cancelado', version = ${change.version}, cancel_reason = ${change.reason},
        cancelled_at = ${change.at}::timestamptz, cancelled_by = ${change.by}, updated_by = ${change.by}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid AND r.version = ${previousVersion}
      RETURNING r.id::text AS id`);
    return rows.length > 0;
  }

  async setPayable(tx: DatabaseTransaction, scope: PurchaseScope, id: string, payableDocumentId: string, version: number, previousVersion: number, by: string): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_receipts AS r SET payable_document_id = ${payableDocumentId}::uuid, version = ${version}, updated_by = ${by}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid AND r.version = ${previousVersion}
      RETURNING r.id::text AS id`);
    return rows.length > 0;
  }

  async setReceivedDocument(tx: DatabaseTransaction, scope: PurchaseScope, id: string,
    change: { receivedFiscalDocumentId: string; payableDocumentId: string | null; version: number; by: string }, previousVersion: number): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_receipts AS r SET received_fiscal_document_id = ${change.receivedFiscalDocumentId}::uuid,
        payable_document_id = COALESCE(r.payable_document_id, ${change.payableDocumentId}::uuid), version = ${change.version}, updated_by = ${change.by}
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid AND r.version = ${previousVersion}
         AND r.status = 'confirmado' AND r.source = 'manual' AND r.received_fiscal_document_id IS NULL
      RETURNING r.id::text AS id`);
    return rows.length > 0;
  }

  async list(tx: DatabaseTransaction, scope: PurchaseScope, query: ReceiptListQuery): Promise<{ items: ReceiptRecord[]; total: number }> {
    const filtered = sql`r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId}
      ${query.createdBy === undefined ? sql`` : sql`AND r.created_by = ${query.createdBy}`}
      ${query.visibleBusinessUnitIds === 'all' ? sql`` : sql`AND (r.business_unit_id IS NULL OR r.business_unit_id::text = ANY(${textArray(query.visibleBusinessUnitIds)}))`}
      ${query.status === undefined ? sql`` : sql`AND r.status = ${query.status}`}
      ${query.purchaseOrderId === undefined ? sql`` : sql`AND r.purchase_order_id = ${query.purchaseOrderId}::uuid`}
      ${query.withoutNote === true ? sql`AND r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL` : sql``}`;
    const rows = await queryRows(tx, sql`SELECT ${RECEIPT_COLUMNS} FROM public.purchase_receipts AS r WHERE ${filtered}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ${query.limit} OFFSET ${query.offset}`);
    const total = await queryRows(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.purchase_receipts AS r WHERE ${filtered}`);
    return { items: await this.withChildren(tx, scope, rows), total: Number(total[0]?.total ?? 0) };
  }

  async confirmedHeaderTotals(tx: DatabaseTransaction, scope: PurchaseScope, purchaseOrderId: string): Promise<ReceiptHeaderCosts> {
    const rows = await queryRows(tx, sql`
      SELECT COALESCE(pg_catalog.sum(r.freight_cents), 0)::text AS freight, COALESCE(pg_catalog.sum(r.insurance_cents), 0)::text AS insurance,
             COALESCE(pg_catalog.sum(r.other_cents), 0)::text AS other, COALESCE(pg_catalog.sum(r.discount_cents), 0)::text AS discount
        FROM public.purchase_receipts AS r
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.purchase_order_id = ${purchaseOrderId}::uuid AND r.status = 'confirmado'`);
    const row = rows[0] ?? {};
    return { freightCents: centsOf(row.freight ?? '0'), insuranceCents: centsOf(row.insurance ?? '0'), otherCents: centsOf(row.other ?? '0'), discountCents: centsOf(row.discount ?? '0') };
  }

  private async withChildren(tx: DatabaseTransaction, scope: PurchaseScope, rows: DbRow[]): Promise<ReceiptRecord[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => String(row.id));
    const lineRows = await queryRows(tx, sql`
      SELECT l.id::text AS id, l.receipt_id::text AS receipt_id, l.line_no, l.order_line_id::text AS order_line_id, l.product_id::text AS product_id,
             l.qty::text AS qty, l.purchase_unit, l.conversion_factor::text AS conversion_factor, l.stock_qty::text AS stock_qty,
             l.unit_price_cents::text AS unit_price_cents, l.discount_cents::text AS discount_cents, l.ipi_cents::text AS ipi_cents,
             l.icms_st_cents::text AS icms_st_cents, l.product_cents::text AS product_cents, l.cost_cents::text AS cost_cents, l.lot_code,
             l.lot_expires_on::text AS lot_expires_on, l.lot_manufactured_on::text AS lot_manufactured_on, l.stock_movement_id::text AS stock_movement_id,
             l.lot_id::text AS lot_id, l.xml_item_number,
             l.invoice_issued_on::text AS invoice_issued_on, l.invoice_supplier_regime, l.invoice_icms_cents::text AS invoice_icms_cents, l.invoice_pis_cofins_taxed, l.invoice_own_use,
             l.credit_icms_cents::text AS credit_icms_cents, l.credit_pis_cents::text AS credit_pis_cents, l.credit_cofins_cents::text AS credit_cofins_cents,
             t.issued_on::text AS reform_issued_on, t.treatment AS reform_treatment, t.cbs_cents::text AS cbs_cents, t.ibs_cents::text AS ibs_cents,
             t.mono_cbs_cents::text AS mono_cbs_cents, t.mono_ibs_cents::text AS mono_ibs_cents, t.selective_cents::text AS selective_cents,
             t.added_to_cost_cents::text AS added_to_cost_cents, t.cbs_credit_cents::text AS cbs_credit_cents, t.ibs_credit_cents::text AS ibs_credit_cents,
             t.credit_status, t.payable_cents::text AS payable_cents, t.amount_due_source
        FROM public.purchase_receipt_lines AS l
        LEFT JOIN public.purchase_receipt_line_reform_taxes AS t ON t.tenant_id = l.tenant_id AND t.company_id = l.company_id AND t.receipt_line_id = l.id
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.receipt_id::text = ANY(${textArray(ids)})
       ORDER BY l.receipt_id, l.line_no, l.id`);
    const divergenceRows = await queryRows(tx, sql`
      SELECT d.id::text AS id, d.receipt_id::text AS receipt_id, d.receipt_line_id::text AS receipt_line_id, d.kind, d.expected, d.received, d.blocking,
             d.accepted_at, d.accepted_by, l.line_no
        FROM public.purchase_receipt_divergences AS d
        JOIN public.purchase_receipt_lines AS l ON l.tenant_id = d.tenant_id AND l.company_id = d.company_id AND l.id = d.receipt_line_id
       WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.receipt_id::text = ANY(${textArray(ids)})
       ORDER BY d.receipt_id, l.line_no,
         CASE d.kind WHEN 'quantidade_a_mais' THEN 0 WHEN 'quantidade_a_menos' THEN 1 WHEN 'preco_diferente' THEN 2 ELSE 3 END, d.id`);
    const lines = new Map<string, ReceiptLine[]>();
    for (const row of lineRows) lines.set(String(row.receipt_id), [...(lines.get(String(row.receipt_id)) ?? []), lineOf(row)]);
    const divergences = new Map<string, Divergence[]>();
    for (const row of divergenceRows) divergences.set(String(row.receipt_id), [...(divergences.get(String(row.receipt_id)) ?? []), divergenceOf(row)]);
    return rows.map((row) => receiptOf(row, lines.get(String(row.id)) ?? [], divergences.get(String(row.id)) ?? []));
  }
}

export class PostgresReceiptCatalogReader implements ReceiptCatalogReader<DatabaseTransaction> {
  async lotRules(tx: DatabaseTransaction, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, { tracksLots: boolean; tracksExpiry: boolean }>> {
    const map = new Map<string, { tracksLots: boolean; tracksExpiry: boolean }>();
    if (productIds.length === 0) return map;
    const rows = await queryRows(tx, sql`
      SELECT c.id::text AS id, c.tracks_lots, c.tracks_expiry FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text = ANY(${textArray(productIds)})
       ORDER BY c.id`);
    for (const row of rows) map.set(String(row.id), { tracksLots: row.tracks_lots === true, tracksExpiry: row.tracks_expiry === true });
    return map;
  }

  async ncms(tx: DatabaseTransaction, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, string | null>> {
    if (productIds.length === 0) return new Map();
    const rows = await queryRows(tx, sql`
      SELECT c.id::text AS id, c.ncm FROM public.catalog_items AS c
       WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.id::text = ANY(${textArray(productIds)})
       ORDER BY c.id`);
    return new Map(rows.map((row) => [String(row.id), textOrNull(row.ncm)]));
  }
}

/** O regime de cada estabelecimento ativo no dia da nota (perfil fiscal em vigor); estabelecimento sem perfil conta como sem regime. */
export async function readAcquisitionPolicies(tx: DatabaseTransaction, scope: PurchaseScope, onDate: string): Promise<AcquisitionCreditPolicy[]> {
  const rows = await queryRows(tx, sql`
    SELECT profile.regime, profile.pis_cofins_regime, profile.ibs_cbs_regime
      FROM public.company_establishments AS e
      LEFT JOIN LATERAL (
        SELECT version.regime, version.pis_cofins_regime, version.ibs_cbs_regime FROM public.fiscal_profile_versions AS version
         WHERE version.tenant_id = e.tenant_id AND version.company_id = e.company_id AND version.establishment_id = e.id AND version.superseded_at IS NULL
           AND version.valid_from <= ${onDate}::date AND (version.valid_to IS NULL OR version.valid_to > ${onDate}::date)
         ORDER BY version.valid_from DESC, version.id DESC LIMIT 1) AS profile ON true
     WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.active
     ORDER BY e.id`);
  return rows.map((row) => ({ regime: textOrNull(row.regime), pisCofinsRegime: textOrNull(row.pis_cofins_regime), ibsCbsRegime: textOrNull(row.ibs_cbs_regime) }));
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco; a prova de RLS, gatilhos e travas está na integração)
 * ---------------------------------------------------------------------------------------------- */

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const clone = <T>(value: T): T => structuredClone(value);
const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
type Stored = ReceiptRecord & { scope: string };

export class InMemoryReceiptRepository implements ReceiptRepository<unknown> {
  private rows = new Map<string, Stored>();

  snapshot(): Map<string, Stored> {
    return clone(this.rows);
  }

  restore(snapshot: Map<string, Stored>): void {
    this.rows = clone(snapshot);
  }

  /** FIX-O10B: todos os recebimentos da empresa (o recebimento manual em aberto da nota, em memória). */
  allOf(scope: PurchaseScope): ReceiptRecord[] {
    return [...this.rows.values()].filter((row) => row.scope === scopeKey(scope)).map(strip);
  }

  async visibilityOf(_tx: unknown, scope: PurchaseScope, ids: readonly string[]): Promise<Array<{ id: string; businessUnitId: string | null; createdBy: string }>> {
    return [...this.rows.values()].filter((row) => row.scope === scopeKey(scope) && ids.includes(row.id))
      .map((row) => ({ id: row.id, businessUnitId: row.businessUnitId, createdBy: row.createdBy })).sort((left, right) => (left.id < right.id ? -1 : 1));
  }

  async find(_tx: unknown, scope: PurchaseScope, id: string): Promise<ReceiptRecord | null> {
    const row = this.rows.get(id);
    return row && row.scope === scopeKey(scope) ? strip(row) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: PurchaseScope, key: string, createdBy: string): Promise<ReceiptRecord | null> {
    const row = [...this.rows.values()].find((item) => item.scope === scopeKey(scope) && item.createdBy === createdBy && item.idempotencyKey === key);
    return row ? strip(row) : null;
  }

  async insert(_tx: unknown, scope: PurchaseScope, record: ReceiptRecord): Promise<void> {
    if ([...this.rows.values()].some((item) => item.scope === scopeKey(scope) && item.createdBy === record.createdBy && item.idempotencyKey === record.idempotencyKey)) {
      throw new PurchaseRepositoryConflict('idempotency');
    }
    this.rows.set(record.id, { ...clone(record), scope: scopeKey(scope) });
  }

  async replaceLines(_tx: unknown, scope: PurchaseScope, record: ReceiptRecord, previousVersion: number): Promise<boolean> {
    const current = this.rows.get(record.id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || !['rascunho', 'em_conferencia'].includes(current.status)) return false;
    this.rows.set(record.id, { ...current, status: record.status, header: clone(record.header), goodsCents: record.goodsCents, totalCostCents: record.totalCostCents,
      lines: clone(record.lines), divergences: clone(record.divergences), version: record.version, updatedBy: record.updatedBy, updatedAt: record.updatedAt });
    return true;
  }

  async markLinesPosted(_tx: unknown, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; movementId: string; lotId: string | null }>): Promise<void> {
    const current = this.mustGet(scope, receiptId);
    for (const item of lines) {
      const line = current.lines.find((candidate) => candidate.id === item.lineId);
      if (!line || line.stockMovementId !== null) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE', undefined, { lineId: item.lineId });
      line.stockMovementId = item.movementId;
      line.lotId = item.lotId;
    }
  }

  async insertChargedShares(_tx: unknown, scope: PurchaseScope, receiptId: string, lines: ReadonlyArray<{ lineId: string; reform: ReceiptLineReform }>): Promise<void> {
    const current = this.mustGet(scope, receiptId);
    for (const item of lines) {
      const line = current.lines.find((candidate) => candidate.id === item.lineId);
      if (!line) throw new PurchaseReceiptError('PURCHASE_RECEIPT_CONCURRENT_UPDATE', undefined, { lineId: item.lineId });
      line.reform = { ...item.reform };
    }
  }

  async acceptDivergences(_tx: unknown, scope: PurchaseScope, receiptId: string, ids: readonly string[], at: string, by: string): Promise<void> {
    const current = this.mustGet(scope, receiptId);
    for (const item of current.divergences) {
      if (ids.includes(item.id)) {
        item.acceptedAt = at;
        item.acceptedBy = by;
      }
    }
  }

  async confirm(_tx: unknown, scope: PurchaseScope, id: string, change: { version: number; key: string; fingerprint: string; at: string; by: string }, previousVersion: number): Promise<boolean> {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || current.status !== 'em_conferencia') return false;
    // FIX-F5-O3b (B8): a mesma condição do gatilho do banco, com o código do domínio (não é corrida: CONCURRENT_UPDATE fica para
    // versão/trava). Sem item → EMPTY; item sem a entrada no estoque → STATUS_INVALID; divergência sem aceite → NOT_ACCEPTED.
    if (current.lines.length === 0) throw new PurchaseReceiptError('PURCHASE_RECEIPT_EMPTY');
    const unposted = current.lines.filter((line) => line.stockMovementId === null).map((line) => line.id);
    if (unposted.length > 0) {
      throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID',
        'Há item do recebimento sem a entrada no estoque; nada foi confirmado. Salve os itens de novo e confirme.', { lineIds: unposted });
    }
    if (current.divergences.some((item) => item.blocking && item.acceptedAt === null)) throw new PurchaseReceiptError('PURCHASE_DIVERGENCE_NOT_ACCEPTED');
    Object.assign(current, { status: 'confirmado', version: change.version, confirmIdempotencyKey: change.key, confirmFingerprint: change.fingerprint, confirmedAt: change.at,
      confirmedBy: change.by, updatedBy: change.by, updatedAt: change.at });
    return true;
  }

  async cancel(_tx: unknown, scope: PurchaseScope, id: string, change: { version: number; reason: string; at: string; by: string }, previousVersion: number): Promise<boolean> {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || !['rascunho', 'em_conferencia'].includes(current.status)) return false;
    Object.assign(current, { status: 'cancelado', version: change.version, cancelReason: change.reason, cancelledAt: change.at, cancelledBy: change.by, updatedBy: change.by,
      updatedAt: change.at });
    return true;
  }

  async setPayable(_tx: unknown, scope: PurchaseScope, id: string, payableDocumentId: string, version: number, previousVersion: number, by: string): Promise<boolean> {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || current.status !== 'confirmado' || current.payableDocumentId !== null) return false;
    Object.assign(current, { payableDocumentId, version, updatedBy: by });
    return true;
  }

  async setReceivedDocument(_tx: unknown, scope: PurchaseScope, id: string,
    change: { receivedFiscalDocumentId: string; payableDocumentId: string | null; version: number; by: string }, previousVersion: number): Promise<boolean> {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.version !== previousVersion || current.status !== 'confirmado' || current.source !== 'manual'
      || current.receivedFiscalDocumentId !== null) return false;
    Object.assign(current, { receivedFiscalDocumentId: change.receivedFiscalDocumentId, payableDocumentId: current.payableDocumentId ?? change.payableDocumentId,
      version: change.version, updatedBy: change.by });
    return true;
  }

  async list(_tx: unknown, scope: PurchaseScope, query: ReceiptListQuery): Promise<{ items: ReceiptRecord[]; total: number }> {
    const rows = [...this.rows.values()].filter((row) => row.scope === scopeKey(scope)
      && (query.createdBy === undefined || row.createdBy === query.createdBy)
      && (query.visibleBusinessUnitIds === 'all' || row.businessUnitId === null || query.visibleBusinessUnitIds.includes(row.businessUnitId))
      && (query.status === undefined || row.status === query.status)
      && (query.purchaseOrderId === undefined || row.purchaseOrderId === query.purchaseOrderId)
      && (query.withoutNote !== true || (row.source === 'manual' && row.status === 'confirmado' && row.receivedFiscalDocumentId === null)))
      .sort((left, right) => cmp(right.createdAt, left.createdAt) || cmp(right.id, left.id));
    return { items: rows.slice(query.offset, query.offset + query.limit).map(strip), total: rows.length };
  }

  async confirmedHeaderTotals(_tx: unknown, scope: PurchaseScope, purchaseOrderId: string): Promise<ReceiptHeaderCosts> {
    const total = { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 };
    for (const row of this.rows.values()) {
      if (row.scope !== scopeKey(scope) || row.purchaseOrderId !== purchaseOrderId || row.status !== 'confirmado') continue;
      total.freightCents += row.header.freightCents;
      total.insuranceCents += row.header.insuranceCents;
      total.otherCents += row.header.otherCents;
      total.discountCents += row.header.discountCents;
    }
    return total;
  }

  private mustGet(scope: PurchaseScope, id: string): Stored {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || !['rascunho', 'em_conferencia'].includes(current.status)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_STATUS_INVALID');
    return current;
  }
}

/** Regras de lote em memória (o cadastro real é `catalog_items.tracks_lots/tracks_expiry`). */
export class InMemoryReceiptCatalogReader implements ReceiptCatalogReader<unknown> {
  private readonly rules = new Map<string, { tracksLots: boolean; tracksExpiry: boolean }>();

  setLotRules(scope: PurchaseScope, productId: string, rule: { tracksLots: boolean; tracksExpiry: boolean }): this {
    this.rules.set(`${scopeKey(scope)}\u0000${productId}`, { ...rule });
    return this;
  }

  private readonly ncmByProduct = new Map<string, string>();

  setNcm(scope: PurchaseScope, productId: string, ncm: string): this {
    this.ncmByProduct.set(`${scopeKey(scope)}\u0000${productId}`, ncm);
    return this;
  }

  async ncms(_tx: unknown, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, string | null>> {
    return new Map(productIds.map((id) => [id, this.ncmByProduct.get(`${scopeKey(scope)}\u0000${id}`) ?? null]));
  }

  async lotRules(_tx: unknown, scope: PurchaseScope, productIds: readonly string[]): Promise<Map<string, { tracksLots: boolean; tracksExpiry: boolean }>> {
    return new Map(productIds.map((id) => [id, this.rules.get(`${scopeKey(scope)}\u0000${id}`) ?? { tracksLots: false, tracksExpiry: false }]));
  }
}

function strip(row: Stored): ReceiptRecord {
  const { scope: _scope, ...rest } = row;
  return clone(rest);
}
