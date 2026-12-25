import { sql } from 'drizzle-orm';

import { centsOf, iso, isoOrNull, qtyOf, qtyText, queryRows, textOrNull } from '../purchase-db.js';
import { databaseErrorCode } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';
import { PurchaseReturnError } from './return.errors.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { DbRow } from '../purchase-db.js';
import type { PurchaseScope } from '../purchases.types.js';
import type {
  PurchaseReturnFinanceOutcome, PurchaseReturnFiscalNoteStatus, PurchaseReturnLine, PurchaseReturnListQuery, PurchaseReturnRecord, PurchaseReturnStatus,
} from './return.types.js';

/**
 * F5-C5: armazenamento da devolução de compra. `Tx` é a transação da operação (escopo da empresa, RLS); nenhum método abre
 * conexão. `insertHeader` é o T1 da ADR-0007 §2.9 (a inserção reivindica a chave de envio: uma segunda confirmação com a
 * mesma chave espera aqui e recebe o conflito). Linhas só entram com a devolução 'registrando' (gatilho) e `confirm` passa
 * uma vez a 'confirmada' com os totais (o banco confere a soma das linhas).
 */
export interface PurchaseReturnConfirmChange {
  valueCents: number;
  costDifferenceCents: number;
  /** FIX-CUSTO-2027: Σ do que volta na conta do fornecedor; null = o `valueCents`. */
  payableValueCents: number | null;
  financeOutcome: PurchaseReturnFinanceOutcome;
  abatedCents: number;
  supplierCreditCents: number;
  creditDocumentId: string | null;
  confirmedAt: string;
}

export interface PurchaseReturnRepository<Tx> {
  find(tx: Tx, scope: PurchaseScope, id: string): Promise<PurchaseReturnRecord | null>;
  /** A chave é de quem envia (índice único por empresa, autor e chave). */
  findByIdempotencyKey(tx: Tx, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseReturnRecord | null>;
  /** T1: grava o cabeçalho 'registrando' (sem linhas). Chave repetida → `PurchaseRepositoryConflict('idempotency')`. */
  insertHeader(tx: Tx, scope: PurchaseScope, record: PurchaseReturnRecord): Promise<void>;
  /** T7: as linhas, com o movimento do razão de cada uma. */
  insertLines(tx: Tx, scope: PurchaseScope, returnId: string, lines: readonly PurchaseReturnLine[], createdBy: string): Promise<void>;
  /** registrando → confirmada, uma vez. */
  confirm(tx: Tx, scope: PurchaseScope, id: string, change: PurchaseReturnConfirmChange): Promise<boolean>;
  /** Σ devolvido (quantidade, valor efetivo e parte da conta) por linha do recebimento, nas devoluções gravadas (e nas desta transação). */
  returnedByReceipt(tx: Tx, scope: PurchaseScope, receiptId: string): Promise<Map<string, ReturnedLineTotals>>;
  list(tx: Tx, scope: PurchaseScope, query: PurchaseReturnListQuery): Promise<{ items: PurchaseReturnRecord[]; total: number }>;
}

export interface ReturnedLineTotals { qtyMilli: number; valueCents: number; payableCents: number }

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const centsOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : centsOf(value));

const RETURN_COLUMNS = sql`
  r.id::text AS id, r.receipt_id::text AS receipt_id, r.supplier_party_id::text AS supplier_party_id, r.location_id::text AS location_id,
  r.business_unit_id::text AS business_unit_id, r.status, r.reason, r.value_cents::text AS value_cents, r.cost_difference_cents::text AS cost_difference_cents,
  r.payable_value_cents::text AS payable_value_cents, r.payable_document_id::text AS payable_document_id, r.finance_outcome, r.abated_cents::text AS abated_cents, r.supplier_credit_cents::text AS supplier_credit_cents,
  r.credit_document_id::text AS credit_document_id, r.fiscal_note_status, r.idempotency_key, r.request_fingerprint, r.confirmed_at, r.created_at, r.created_by`;

function lineOf(row: DbRow): PurchaseReturnLine {
  return {
    id: String(row.id),
    lineNo: Number(row.line_no),
    receiptLineId: String(row.receipt_line_id),
    productId: String(row.product_id),
    lotId: textOrNull(row.lot_id),
    qtyMilli: qtyOf(row.qty),
    stockMovementId: String(row.stock_movement_id),
    valueCents: centsOf(row.value_cents),
    costDifferenceCents: centsOf(row.cost_difference_cents),
    payableValueCents: centsOrNull(row.payable_value_cents),
  };
}

function returnOf(row: DbRow, lines: PurchaseReturnLine[]): PurchaseReturnRecord {
  return {
    id: String(row.id),
    receiptId: String(row.receipt_id),
    supplierPartyId: String(row.supplier_party_id),
    locationId: String(row.location_id),
    businessUnitId: textOrNull(row.business_unit_id),
    status: String(row.status) as PurchaseReturnStatus,
    reason: textOrNull(row.reason),
    valueCents: centsOf(row.value_cents),
    costDifferenceCents: centsOf(row.cost_difference_cents),
    payableValueCents: centsOrNull(row.payable_value_cents),
    payableDocumentId: textOrNull(row.payable_document_id),
    financeOutcome: row.finance_outcome === null || row.finance_outcome === undefined ? null : String(row.finance_outcome) as PurchaseReturnFinanceOutcome,
    abatedCents: centsOf(row.abated_cents),
    supplierCreditCents: centsOf(row.supplier_credit_cents),
    creditDocumentId: textOrNull(row.credit_document_id),
    fiscalNoteStatus: String(row.fiscal_note_status) as PurchaseReturnFiscalNoteStatus,
    lines,
    createdBy: String(row.created_by),
    createdAt: iso(row.created_at),
    confirmedAt: isoOrNull(row.confirmed_at),
    idempotencyKey: String(row.idempotency_key),
    requestFingerprint: String(row.request_fingerprint),
  };
}

function textArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

export class PostgresPurchaseReturnRepository implements PurchaseReturnRepository<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: PurchaseScope, id: string): Promise<PurchaseReturnRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${RETURN_COLUMNS} FROM public.purchase_returns AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid`);
    return rows[0] ? (await this.withLines(tx, scope, rows))[0]! : null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseReturnRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${RETURN_COLUMNS} FROM public.purchase_returns AS r
      WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.created_by = ${createdBy} AND r.idempotency_key = ${key}`);
    return rows[0] ? (await this.withLines(tx, scope, rows))[0]! : null;
  }

  async insertHeader(tx: DatabaseTransaction, scope: PurchaseScope, record: PurchaseReturnRecord): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_returns (id, tenant_id, company_id, receipt_id, supplier_party_id, location_id, business_unit_id, status, reason, payable_document_id,
          idempotency_key, request_fingerprint, created_at, created_by)
        VALUES (${record.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${record.receiptId}::uuid, ${record.supplierPartyId}::uuid, ${record.locationId}::uuid,
          ${record.businessUnitId}::uuid, 'registrando', ${record.reason}, ${record.payableDocumentId}::uuid, ${record.idempotencyKey}, ${record.requestFingerprint},
          ${record.createdAt}::timestamptz, ${record.createdBy})`);
    } catch (error) {
      const { code, constraint } = databaseErrorCode(error);
      if (code === '23505' && (constraint === 'purchase_returns_idempotency_key' || constraint === 'purchase_returns_pkey')) throw new PurchaseRepositoryConflict('idempotency');
      throw error;
    }
  }

  async insertLines(tx: DatabaseTransaction, scope: PurchaseScope, returnId: string, lines: readonly PurchaseReturnLine[], createdBy: string): Promise<void> {
    for (const line of lines) {
      await tx.execute(sql`
        INSERT INTO public.purchase_return_lines (id, tenant_id, company_id, return_id, line_no, receipt_line_id, product_id, lot_id, qty, stock_movement_id, value_cents,
          cost_difference_cents, payable_value_cents, created_by)
        VALUES (${line.id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${returnId}::uuid, ${line.lineNo}, ${line.receiptLineId}::uuid, ${line.productId}::uuid,
          ${line.lotId}::uuid, ${qtyText(line.qtyMilli)}::numeric, ${line.stockMovementId}::uuid, ${line.valueCents}, ${line.costDifferenceCents}, ${line.payableValueCents ?? null}, ${createdBy})`);
    }
  }

  async confirm(tx: DatabaseTransaction, scope: PurchaseScope, id: string, change: PurchaseReturnConfirmChange): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_returns AS r SET status = 'confirmada', value_cents = ${change.valueCents}, cost_difference_cents = ${change.costDifferenceCents},
        payable_value_cents = ${change.payableValueCents}, finance_outcome = ${change.financeOutcome}, abated_cents = ${change.abatedCents}, supplier_credit_cents = ${change.supplierCreditCents},
        credit_document_id = ${change.creditDocumentId}::uuid, confirmed_at = ${change.confirmedAt}::timestamptz
       WHERE r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.id = ${id}::uuid AND r.status = 'registrando'
      RETURNING r.id::text AS id`);
    return rows.length > 0;
  }

  async returnedByReceipt(tx: DatabaseTransaction, scope: PurchaseScope, receiptId: string): Promise<Map<string, ReturnedLineTotals>> {
    const rows = await queryRows(tx, sql`
      SELECT l.receipt_line_id::text AS receipt_line_id, pg_catalog.sum(l.qty)::text AS qty, pg_catalog.sum(l.value_cents)::text AS value,
             COALESCE(pg_catalog.sum(l.payable_value_cents), 0)::text AS payable
        FROM public.purchase_return_lines AS l
        JOIN public.purchase_returns AS r ON r.tenant_id = l.tenant_id AND r.company_id = l.company_id AND r.id = l.return_id
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND r.receipt_id = ${receiptId}::uuid
       GROUP BY l.receipt_line_id
       ORDER BY l.receipt_line_id`);
    return new Map(rows.map((row) => [String(row.receipt_line_id), { qtyMilli: qtyOf(row.qty), valueCents: centsOf(row.value), payableCents: centsOf(row.payable) }]));
  }

  async list(tx: DatabaseTransaction, scope: PurchaseScope, query: PurchaseReturnListQuery): Promise<{ items: PurchaseReturnRecord[]; total: number }> {
    const filtered = sql`r.tenant_id = ${scope.tenantId} AND r.company_id = ${scope.companyId} AND r.status = 'confirmada'
      ${query.createdBy === undefined ? sql`` : sql`AND r.created_by = ${query.createdBy}`}
      ${query.visibleBusinessUnitIds === 'all' ? sql`` : sql`AND (r.business_unit_id IS NULL OR r.business_unit_id::text = ANY(${textArray(query.visibleBusinessUnitIds)}))`}
      ${query.receiptId === undefined ? sql`` : sql`AND r.receipt_id = ${query.receiptId}::uuid`}`;
    const rows = await queryRows(tx, sql`SELECT ${RETURN_COLUMNS} FROM public.purchase_returns AS r WHERE ${filtered}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ${query.limit} OFFSET ${query.offset}`);
    const total = await queryRows(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.purchase_returns AS r WHERE ${filtered}`);
    return { items: await this.withLines(tx, scope, rows), total: Number(total[0]?.total ?? 0) };
  }

  private async withLines(tx: DatabaseTransaction, scope: PurchaseScope, rows: DbRow[]): Promise<PurchaseReturnRecord[]> {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => String(row.id));
    const lineRows = await queryRows(tx, sql`
      SELECT l.id::text AS id, l.return_id::text AS return_id, l.line_no, l.receipt_line_id::text AS receipt_line_id, l.product_id::text AS product_id,
             l.lot_id::text AS lot_id, l.qty::text AS qty, l.stock_movement_id::text AS stock_movement_id, l.value_cents::text AS value_cents,
             l.cost_difference_cents::text AS cost_difference_cents, l.payable_value_cents::text AS payable_value_cents
        FROM public.purchase_return_lines AS l
       WHERE l.tenant_id = ${scope.tenantId} AND l.company_id = ${scope.companyId} AND l.return_id::text = ANY(${textArray(ids)})
       ORDER BY l.return_id, l.line_no, l.id`);
    const lines = new Map<string, PurchaseReturnLine[]>();
    for (const row of lineRows) lines.set(String(row.return_id), [...(lines.get(String(row.return_id)) ?? []), lineOf(row)]);
    return rows.map((row) => returnOf(row, lines.get(String(row.id)) ?? []));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco; a prova de RLS, gatilhos e travas está na integração)
 * ---------------------------------------------------------------------------------------------- */

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
const clone = <T>(value: T): T => structuredClone(value);
const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
type Stored = PurchaseReturnRecord & { scope: string };

export class InMemoryPurchaseReturnRepository implements PurchaseReturnRepository<unknown> {
  private rows = new Map<string, Stored>();

  snapshot(): Map<string, Stored> {
    return clone(this.rows);
  }

  restore(snapshot: Map<string, Stored>): void {
    this.rows = clone(snapshot);
  }

  async find(_tx: unknown, scope: PurchaseScope, id: string): Promise<PurchaseReturnRecord | null> {
    const row = this.rows.get(id);
    return row && row.scope === scopeKey(scope) ? strip(row) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: PurchaseScope, key: string, createdBy: string): Promise<PurchaseReturnRecord | null> {
    const row = [...this.rows.values()].find((item) => item.scope === scopeKey(scope) && item.createdBy === createdBy && item.idempotencyKey === key);
    return row ? strip(row) : null;
  }

  async insertHeader(_tx: unknown, scope: PurchaseScope, record: PurchaseReturnRecord): Promise<void> {
    if (this.rows.has(record.id)
      || [...this.rows.values()].some((item) => item.scope === scopeKey(scope) && item.createdBy === record.createdBy && item.idempotencyKey === record.idempotencyKey)) {
      throw new PurchaseRepositoryConflict('idempotency');
    }
    this.rows.set(record.id, { ...clone(record), status: 'registrando', lines: [], scope: scopeKey(scope) });
  }

  async insertLines(_tx: unknown, scope: PurchaseScope, returnId: string, lines: readonly PurchaseReturnLine[]): Promise<void> {
    const current = this.rows.get(returnId);
    if (!current || current.scope !== scopeKey(scope) || current.status !== 'registrando') throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
    current.lines.push(...clone([...lines]));
  }

  async confirm(_tx: unknown, scope: PurchaseScope, id: string, change: PurchaseReturnConfirmChange): Promise<boolean> {
    const current = this.rows.get(id);
    if (!current || current.scope !== scopeKey(scope) || current.status !== 'registrando') return false;
    // A mesma conferência do gatilho do banco: linhas e totais iguais à soma.
    if (current.lines.length === 0) throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
    const value = current.lines.reduce((sum, line) => sum + line.valueCents, 0);
    const difference = current.lines.reduce((sum, line) => sum + line.costDifferenceCents, 0);
    if (value !== change.valueCents || difference !== change.costDifferenceCents) throw new PurchaseReturnError('PURCHASE_RETURN_CONCURRENT_UPDATE');
    Object.assign(current, { status: 'confirmada', valueCents: change.valueCents, costDifferenceCents: change.costDifferenceCents, payableValueCents: change.payableValueCents, financeOutcome: change.financeOutcome,
      abatedCents: change.abatedCents, supplierCreditCents: change.supplierCreditCents, creditDocumentId: change.creditDocumentId, confirmedAt: change.confirmedAt });
    return true;
  }

  async returnedByReceipt(_tx: unknown, scope: PurchaseScope, receiptId: string): Promise<Map<string, ReturnedLineTotals>> {
    const result = new Map<string, ReturnedLineTotals>();
    for (const row of this.rows.values()) {
      if (row.scope !== scopeKey(scope) || row.receiptId !== receiptId) continue;
      for (const line of row.lines) {
        const current = result.get(line.receiptLineId) ?? { qtyMilli: 0, valueCents: 0, payableCents: 0 };
        result.set(line.receiptLineId, { qtyMilli: current.qtyMilli + line.qtyMilli, valueCents: current.valueCents + line.valueCents,
          payableCents: current.payableCents + (line.payableValueCents ?? 0) });
      }
    }
    return result;
  }

  async list(_tx: unknown, scope: PurchaseScope, query: PurchaseReturnListQuery): Promise<{ items: PurchaseReturnRecord[]; total: number }> {
    const rows = [...this.rows.values()].filter((row) => row.scope === scopeKey(scope) && row.status === 'confirmada'
      && (query.createdBy === undefined || row.createdBy === query.createdBy)
      && (query.visibleBusinessUnitIds === 'all' || row.businessUnitId === null || query.visibleBusinessUnitIds.includes(row.businessUnitId))
      && (query.receiptId === undefined || row.receiptId === query.receiptId))
      .sort((left, right) => cmp(right.createdAt, left.createdAt) || cmp(right.id, left.id));
    return { items: rows.slice(query.offset, query.offset + query.limit).map(strip), total: rows.length };
  }
}

function strip(row: Stored): PurchaseReturnRecord {
  const { scope: _scope, ...rest } = row;
  return clone(rest);
}
