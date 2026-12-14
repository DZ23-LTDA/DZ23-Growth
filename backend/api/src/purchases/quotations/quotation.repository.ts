import { sql } from 'drizzle-orm';

import { centsOf, iso, isoOrNull, qtyOf, qtyText, queryRows, textOrNull } from '../purchase-db.js';
import { databaseErrorCode } from '../purchases.errors.js';
import { PurchaseRepositoryConflict } from '../orders/order.types.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { DbRow } from '../purchase-db.js';
import type { PurchaseQuotationStatus, PurchaseScope, Quotation, QuotationProposalLine } from '../purchases.types.js';

/** A cotação como guardada: o que a API mostra mais as chaves de idempotência (nunca saem na resposta). */
export type QuotationRecord = Quotation & {
  idempotencyKey: string;
  requestFingerprint: string;
  choiceIdempotencyKey: string | null;
  choiceFingerprint: string | null;
};

export type QuotationCloseChange = {
  status: Exclude<PurchaseQuotationStatus, 'aberta'>;
  version: number;
  closedAt: string;
  closedBy: string;
  choiceIdempotencyKey?: string;
  choiceFingerprint?: string;
  cancelReason?: string;
};

/**
 * F5-C1: armazenamento das cotações. `find(..., { lock: true })` trava a cotação (`FOR UPDATE`): é o documento da
 * escolha (o pedido que nasce dela é inserido depois, na mesma transação).
 */
export interface PurchaseQuotationRepository<Tx> {
  find(tx: Tx, scope: PurchaseScope, id: string, options?: { lock?: boolean }): Promise<QuotationRecord | null>;
  /** Cotação criada com esta chave POR ESTA PESSOA (a chave é de quem envia: único por empresa, autor e chave). */
  findByIdempotencyKey(tx: Tx, scope: PurchaseScope, key: string, createdBy: string): Promise<QuotationRecord | null>;
  /** Grava a cotação, os itens e os convidados. Chave repetida → `PurchaseRepositoryConflict('quotation_idempotency')`. */
  insert(tx: Tx, scope: PurchaseScope, record: QuotationRecord): Promise<void>;
  /** Regrava a proposta de um convidado (troca as linhas) se a versão ainda é `previousVersion`; senão `false`. */
  replaceProposal(tx: Tx, scope: PurchaseScope, input: {
    quotationId: string; supplierPartyId: string; lines: QuotationProposalLine[]; terms: string | null; respondedAt: string; actorId: string;
    version: number; previousVersion: number;
  }): Promise<boolean>;
  close(tx: Tx, scope: PurchaseScope, id: string, change: QuotationCloseChange, previousVersion: number): Promise<boolean>;
  list(tx: Tx, scope: PurchaseScope, query: { status?: PurchaseQuotationStatus; createdBy?: string; limit: number; offset: number }): Promise<{ items: QuotationRecord[]; total: number }>;
}

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

const COLUMNS = sql`q.id::text AS id, q.status, q.due_on::text AS due_on, q.notes, q.version, q.created_by, q.created_at, q.closed_at, q.closed_by,
  q.cancel_reason, q.idempotency_key, q.request_fingerprint, q.choice_idempotency_key, q.choice_fingerprint`;

function idArray(values: readonly string[]) {
  return sql`ARRAY[${sql.join(values.length > 0 ? values.map((value) => sql`${value}`) : [sql`NULL`], sql`, `)}]::text[]`;
}

export class PostgresPurchaseQuotationRepository implements PurchaseQuotationRepository<DatabaseTransaction> {
  async find(tx: DatabaseTransaction, scope: PurchaseScope, id: string, options: { lock?: boolean } = {}): Promise<QuotationRecord | null> {
    const rows = await queryRows(tx, options.lock
      ? sql`SELECT ${COLUMNS} FROM public.purchase_quotations AS q WHERE q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} AND q.id = ${id}::uuid FOR UPDATE`
      : sql`SELECT ${COLUMNS} FROM public.purchase_quotations AS q WHERE q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} AND q.id = ${id}::uuid`);
    return rows[0] ? (await this.hydrate(tx, scope, rows))[0]! : null;
  }

  async findByIdempotencyKey(tx: DatabaseTransaction, scope: PurchaseScope, key: string, createdBy: string): Promise<QuotationRecord | null> {
    const rows = await queryRows(tx, sql`SELECT ${COLUMNS} FROM public.purchase_quotations AS q
      WHERE q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} AND q.created_by = ${createdBy} AND q.idempotency_key = ${key}`);
    return rows[0] ? (await this.hydrate(tx, scope, rows))[0]! : null;
  }

  async insert(tx: DatabaseTransaction, scope: PurchaseScope, record: QuotationRecord): Promise<void> {
    try {
      await tx.execute(sql`
        INSERT INTO public.purchase_quotations (id, tenant_id, company_id, status, due_on, notes, idempotency_key, request_fingerprint, version, created_at, created_by, updated_by)
        VALUES (${record.id}::uuid, ${scope.tenantId}, ${scope.companyId}, 'aberta', ${record.dueOn}::date, ${record.notes}, ${record.idempotencyKey},
          ${record.requestFingerprint}, 1, ${record.createdAt}::timestamptz, ${record.createdBy}, ${record.createdBy})`);
    } catch (error) {
      const { code, constraint } = databaseErrorCode(error);
      if (code === '23505' && constraint === 'purchase_quotations_idempotency_key') throw new PurchaseRepositoryConflict('quotation_idempotency');
      throw error;
    }
    for (const item of record.items) {
      await tx.execute(sql`
        INSERT INTO public.purchase_quotation_items (tenant_id, company_id, quotation_id, line_no, product_id, qty, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${record.id}::uuid, ${item.lineNo}, ${item.productId}::uuid, ${qtyText(item.qtyMilli)}::numeric, ${record.createdBy})`);
    }
    for (const supplier of record.suppliers) {
      await tx.execute(sql`
        INSERT INTO public.purchase_quotation_suppliers (tenant_id, company_id, quotation_id, supplier_party_id, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${record.id}::uuid, ${supplier.supplierPartyId}::uuid, ${record.createdBy})`);
    }
  }

  async replaceProposal(tx: DatabaseTransaction, scope: PurchaseScope, input: {
    quotationId: string; supplierPartyId: string; lines: QuotationProposalLine[]; terms: string | null; respondedAt: string; actorId: string;
    version: number; previousVersion: number;
  }): Promise<boolean> {
    const bumped = await queryRows(tx, sql`
      UPDATE public.purchase_quotations AS q SET version = ${input.version}, updated_by = ${input.actorId}
       WHERE q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} AND q.id = ${input.quotationId}::uuid
         AND q.version = ${input.previousVersion} AND q.status = 'aberta'
      RETURNING q.id::text AS id`);
    if (bumped.length === 0) return false;
    await tx.execute(sql`DELETE FROM public.purchase_quotation_proposals AS p
      WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.quotation_id = ${input.quotationId}::uuid
        AND p.supplier_party_id = ${input.supplierPartyId}::uuid`);
    for (const line of input.lines) {
      await tx.execute(sql`
        INSERT INTO public.purchase_quotation_proposals (tenant_id, company_id, quotation_id, supplier_party_id, product_id, unit_price_cents, lead_time_days, created_by)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.quotationId}::uuid, ${input.supplierPartyId}::uuid, ${line.productId}::uuid,
          ${line.unitPriceCents}, ${line.leadTimeDays}, ${input.actorId})`);
    }
    await tx.execute(sql`
      UPDATE public.purchase_quotation_suppliers AS s SET terms = ${input.terms}, responded_at = ${input.respondedAt}::timestamptz, responded_by = ${input.actorId}
       WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.quotation_id = ${input.quotationId}::uuid
         AND s.supplier_party_id = ${input.supplierPartyId}::uuid`);
    return true;
  }

  async close(tx: DatabaseTransaction, scope: PurchaseScope, id: string, change: QuotationCloseChange, previousVersion: number): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      UPDATE public.purchase_quotations AS q SET status = ${change.status}, version = ${change.version}, closed_at = ${change.closedAt}::timestamptz,
        closed_by = ${change.closedBy}, updated_by = ${change.closedBy}, choice_idempotency_key = ${change.choiceIdempotencyKey ?? null},
        choice_fingerprint = ${change.choiceFingerprint ?? null}, cancel_reason = ${change.cancelReason ?? null}
       WHERE q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} AND q.id = ${id}::uuid AND q.version = ${previousVersion}
         AND q.status = 'aberta'
      RETURNING q.id::text AS id`);
    return rows.length > 0;
  }

  async list(tx: DatabaseTransaction, scope: PurchaseScope, query: { status?: PurchaseQuotationStatus; createdBy?: string; limit: number; offset: number }): Promise<{ items: QuotationRecord[]; total: number }> {
    const where = sql`q.tenant_id = ${scope.tenantId} AND q.company_id = ${scope.companyId} ${query.status === undefined ? sql`` : sql`AND q.status = ${query.status}`}
      ${query.createdBy === undefined ? sql`` : sql`AND q.created_by = ${query.createdBy}`}`;
    const rows = await queryRows(tx, sql`SELECT ${COLUMNS} FROM public.purchase_quotations AS q WHERE ${where}
      ORDER BY q.created_at DESC, q.id DESC LIMIT ${query.limit} OFFSET ${query.offset}`);
    const total = await queryRows(tx, sql`SELECT pg_catalog.count(*)::text AS total FROM public.purchase_quotations AS q WHERE ${where}`);
    return { items: await this.hydrate(tx, scope, rows), total: Number(total[0]?.total ?? 0) };
  }

  private async hydrate(tx: DatabaseTransaction, scope: PurchaseScope, rows: DbRow[]): Promise<QuotationRecord[]> {
    if (rows.length === 0) return [];
    const ids = idArray(rows.map((row) => String(row.id)));
    const items = await queryRows(tx, sql`SELECT i.quotation_id::text AS quotation_id, i.line_no, i.product_id::text AS product_id, i.qty::text AS qty
      FROM public.purchase_quotation_items AS i WHERE i.tenant_id = ${scope.tenantId} AND i.company_id = ${scope.companyId} AND i.quotation_id::text = ANY(${ids})
      ORDER BY i.quotation_id, i.line_no`);
    const suppliers = await queryRows(tx, sql`SELECT s.quotation_id::text AS quotation_id, s.supplier_party_id::text AS supplier_party_id, s.terms,
        s.responded_at, s.responded_by
      FROM public.purchase_quotation_suppliers AS s WHERE s.tenant_id = ${scope.tenantId} AND s.company_id = ${scope.companyId} AND s.quotation_id::text = ANY(${ids})
      ORDER BY s.quotation_id, s.supplier_party_id`);
    const proposals = await queryRows(tx, sql`SELECT p.quotation_id::text AS quotation_id, p.supplier_party_id::text AS supplier_party_id,
        p.product_id::text AS product_id, p.unit_price_cents::text AS unit_price_cents, p.lead_time_days
      FROM public.purchase_quotation_proposals AS p WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.quotation_id::text = ANY(${ids})
      ORDER BY p.quotation_id, p.supplier_party_id, p.product_id`);
    return rows.map((row) => {
      const id = String(row.id);
      return {
        id,
        status: String(row.status) as PurchaseQuotationStatus,
        dueOn: String(row.due_on),
        notes: textOrNull(row.notes),
        items: items.filter((item) => item.quotation_id === id).map((item) => ({ lineNo: Number(item.line_no), productId: String(item.product_id), qtyMilli: qtyOf(item.qty) })),
        suppliers: suppliers.filter((item) => item.quotation_id === id).map((item) => ({
          supplierPartyId: String(item.supplier_party_id), terms: textOrNull(item.terms), respondedAt: isoOrNull(item.responded_at), respondedBy: textOrNull(item.responded_by),
        })),
        proposals: proposals.filter((item) => item.quotation_id === id).map((item) => ({
          supplierPartyId: String(item.supplier_party_id), productId: String(item.product_id), unitPriceCents: centsOf(item.unit_price_cents),
          leadTimeDays: item.lead_time_days === null || item.lead_time_days === undefined ? null : Number(item.lead_time_days),
        })),
        version: Number(row.version),
        createdBy: String(row.created_by),
        createdAt: iso(row.created_at),
        closedAt: isoOrNull(row.closed_at),
        closedBy: textOrNull(row.closed_by),
        cancelReason: textOrNull(row.cancel_reason),
        idempotencyKey: String(row.idempotency_key),
        requestFingerprint: String(row.request_fingerprint),
        choiceIdempotencyKey: textOrNull(row.choice_idempotency_key),
        choiceFingerprint: textOrNull(row.choice_fingerprint),
      };
    });
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória
 * ---------------------------------------------------------------------------------------------- */

export class InMemoryPurchaseQuotationRepository implements PurchaseQuotationRepository<unknown> {
  private rows = new Map<string, QuotationRecord & { scope: string }>();

  snapshot(): Map<string, QuotationRecord & { scope: string }> {
    return structuredClone(this.rows);
  }

  restore(snapshot: Map<string, QuotationRecord & { scope: string }>): void {
    this.rows = structuredClone(snapshot);
  }

  async find(_tx: unknown, scope: PurchaseScope, id: string): Promise<QuotationRecord | null> {
    const row = this.rows.get(id);
    return row && row.scope === key(scope) ? strip(row) : null;
  }

  async findByIdempotencyKey(_tx: unknown, scope: PurchaseScope, idempotencyKey: string, createdBy: string): Promise<QuotationRecord | null> {
    const row = [...this.rows.values()].find((item) => item.scope === key(scope) && item.createdBy === createdBy && item.idempotencyKey === idempotencyKey);
    return row ? strip(row) : null;
  }

  async insert(_tx: unknown, scope: PurchaseScope, record: QuotationRecord): Promise<void> {
    if ([...this.rows.values()].some((item) => item.scope === key(scope) && item.createdBy === record.createdBy && item.idempotencyKey === record.idempotencyKey)) {
      throw new PurchaseRepositoryConflict('quotation_idempotency');
    }
    this.rows.set(record.id, { ...structuredClone(record), scope: key(scope) });
  }

  async replaceProposal(_tx: unknown, scope: PurchaseScope, input: {
    quotationId: string; supplierPartyId: string; lines: QuotationProposalLine[]; terms: string | null; respondedAt: string; actorId: string;
    version: number; previousVersion: number;
  }): Promise<boolean> {
    const row = this.rows.get(input.quotationId);
    if (!row || row.scope !== key(scope) || row.version !== input.previousVersion || row.status !== 'aberta') return false;
    row.version = input.version;
    row.proposals = [...row.proposals.filter((item) => item.supplierPartyId !== input.supplierPartyId), ...structuredClone(input.lines)]
      .sort((left, right) => cmp(left.supplierPartyId, right.supplierPartyId) || cmp(left.productId, right.productId));
    row.suppliers = row.suppliers.map((item) => (item.supplierPartyId === input.supplierPartyId
      ? { ...item, terms: input.terms, respondedAt: input.respondedAt, respondedBy: input.actorId } : item));
    return true;
  }

  async close(_tx: unknown, scope: PurchaseScope, id: string, change: QuotationCloseChange, previousVersion: number): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.scope !== key(scope) || row.version !== previousVersion || row.status !== 'aberta') return false;
    Object.assign(row, {
      status: change.status, version: change.version, closedAt: change.closedAt, closedBy: change.closedBy,
      choiceIdempotencyKey: change.choiceIdempotencyKey ?? null, choiceFingerprint: change.choiceFingerprint ?? null, cancelReason: change.cancelReason ?? null,
    });
    return true;
  }

  async list(_tx: unknown, scope: PurchaseScope, query: { status?: PurchaseQuotationStatus; createdBy?: string; limit: number; offset: number }): Promise<{ items: QuotationRecord[]; total: number }> {
    const rows = [...this.rows.values()]
      .filter((item) => item.scope === key(scope) && (query.status === undefined || item.status === query.status)
        && (query.createdBy === undefined || item.createdBy === query.createdBy))
      .sort((left, right) => cmp(right.createdAt, left.createdAt) || cmp(right.id, left.id));
    return { items: rows.slice(query.offset, query.offset + query.limit).map(strip), total: rows.length };
  }
}

const key = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;
/** Ordem por código de caractere, como o Postgres compara uuid e texto ISO. */
const cmp = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

function strip(row: QuotationRecord & { scope: string }): QuotationRecord {
  const { scope: _scope, ...rest } = row;
  return structuredClone(rest);
}
