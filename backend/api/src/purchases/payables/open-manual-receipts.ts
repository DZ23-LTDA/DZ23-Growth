import { sql } from 'drizzle-orm';

import { centsOf, iso, queryRows, textOrNull } from '../purchase-db.js';

import type { DatabaseTransaction } from '../../database/index.js';
import type { PurchaseScope } from '../purchases.types.js';
import type { ReceiptRecord } from '../receipts/receipt.types.js';

/**
 * FIX-O10B (M-03): "recebimento manual em aberto" de uma nota recebida — a mercadoria entrou à mão (recebimento manual SEM
 * nota) e a nota do mesmo fornecedor chega depois. Uma entrada de estoque e uma conta a pagar por compra real:
 *   - a entrada por XML dessa nota recusa (409 PURCHASE_XML_OPEN_MANUAL_RECEIPT) e aponta o recebimento: ligue a nota a ele
 *     (POST /api/purchases/receipt-note-links, sem nova entrada no estoque e sem outra conta);
 *   - a conta a pagar da nota pela tela da F4 recusa (409 FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT) enquanto há recebimento
 *     em aberto COM conta;
 *   - quem aprova compras pode registrar que a nota é OUTRA compra (POST /api/purchases/receipt-note-dismissals, com motivo).
 *
 * Regra (Ruling R-O10B-1, a mesma no banco: dz23_private.purchase_note_open_manual_receipt_guard, migração 20261213001500):
 * o recebimento manual não guarda número nem série da nota, então "a mesma compra" é: recebimento de origem manual,
 * CONFIRMADO, sem nota ligada, do fornecedor cujo documento é o emitente da nota, confirmado até 90 dias antes ou depois da
 * emissão (sem data: de agora), não dispensado para esta nota, e a nota ainda sem entrada nenhuma (purchase_xml_entries).
 */
export const OPEN_MANUAL_RECEIPT_WINDOW_DAYS = 90;
/** Mensagem da recusa do banco (23514). */
export const OPEN_MANUAL_RECEIPT_DB_MESSAGE = 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT';
/** FIX-O11A (caminho inverso): mensagem da recusa do banco (23514) da migração 20261213001600. */
export const OPEN_NOTE_PAYABLE_DB_MESSAGE = 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE';

/**
 * FIX-O11A (REQ-F5-011, caminho INVERSO do M-03): nota recebida do fornecedor do recebimento manual que JÁ virou conta a pagar
 * pela tela da F4 (conta de origem `nota_recebida`) e ainda não tem entrada nenhuma (XML, vínculo com recebimento, importação),
 * emitida até 90 dias antes ou depois da confirmação do recebimento (sem data: de agora), e que ninguém marcou como "outra
 * compra" para ESTE recebimento. Confirmar o recebimento manual geraria a segunda conta (`compra`) da mesma compra.
 * A mesma regra no banco: dz23_private.purchase_receipt_open_note_payable_guard (migração 20261213001600).
 */
export interface OpenNotePayable {
  id: string;
  accessKey: string;
  issuedAt: string | null;
  totalCents: number | null;
  payableDocumentId: string;
}

export interface OpenManualReceipt {
  id: string;
  supplierPartyId: string;
  purchaseOrderId: string | null;
  businessUnitId: string | null;
  createdBy: string;
  confirmedAt: string;
  totalCostCents: number;
  payableDocumentId: string | null;
}

export interface OpenManualReceiptStore<Tx> {
  /** Recebimentos manuais em aberto da nota (mais antigos primeiro). `payableOnly`: só os que já têm conta a pagar. */
  openFor(tx: Tx, scope: PurchaseScope, noteId: string, options?: { payableOnly?: boolean }): Promise<OpenManualReceipt[]>;
  /** Os recebimentos já marcados como "outra compra" para a nota. */
  dismissedFor(tx: Tx, scope: PurchaseScope, noteId: string): Promise<string[]>;
  /** "Esta nota não é deste recebimento" (é outra compra). `false` se o par já estava dispensado. */
  dismiss(tx: Tx, scope: PurchaseScope, input: { noteId: string; receiptId: string; reason: string; createdBy: string }): Promise<boolean>;
  /**
   * FIX-O11A (caminho inverso): as notas com conta da F4 em aberto para o recebimento manual (mais antigas primeiro).
   * `lock`: trava as notas candidatas do fornecedor (`FOR UPDATE`, ordem de id) ANTES de conferir a conta — a conta da F4 que
   * chega em corrida espera esta transação e, depois dela, vê o recebimento com conta (recusa da regra direta).
   */
  openNotesFor(tx: Tx, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; at: string }, options?: { lock?: boolean }): Promise<OpenNotePayable[]>;
}

type ErrorLike = { code?: unknown; message?: unknown; cause?: unknown };

function isDbRefusal(error: unknown, message: string): boolean {
  let current = error as ErrorLike | undefined;
  for (let depth = 0; current && typeof current === 'object' && depth < 6; depth += 1) {
    if (current.code === '23514' && current.message === message) return true;
    current = current.cause as ErrorLike | undefined;
  }
  return false;
}

/** A recusa do gatilho do banco (corrida que escapou da conferência do app). */
export function isOpenManualReceiptDbError(error: unknown): boolean {
  return isDbRefusal(error, OPEN_MANUAL_RECEIPT_DB_MESSAGE);
}

/** FIX-O11A: a recusa do gatilho do banco do caminho inverso (recebimento manual ganhando a conta `compra`). */
export function isOpenNotePayableDbError(error: unknown): boolean {
  return isDbRefusal(error, OPEN_NOTE_PAYABLE_DB_MESSAGE);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const WINDOW_MS = OPEN_MANUAL_RECEIPT_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

export class PostgresOpenManualReceiptStore implements OpenManualReceiptStore<DatabaseTransaction> {
  async openFor(tx: DatabaseTransaction, scope: PurchaseScope, noteId: string, options: { payableOnly?: boolean } = {}): Promise<OpenManualReceipt[]> {
    if (!UUID.test(noteId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return [];
    const rows = await queryRows(tx, sql`
      SELECT r.id::text AS id, r.supplier_party_id::text AS supplier_party_id, r.purchase_order_id::text AS purchase_order_id,
             r.business_unit_id::text AS business_unit_id, r.created_by, r.confirmed_at, r.total_cost_cents::text AS total_cost_cents,
             r.payable_document_id::text AS payable_document_id
        FROM public.fiscal_received_documents AS d
        JOIN public.parties AS p ON p.tenant_id = d.tenant_key AND p.company_id = d.company_key AND pg_catalog.upper(p.document_value) = pg_catalog.upper(d.issuer_cnpj)
        JOIN public.purchase_receipts AS r ON r.tenant_id = p.tenant_id AND r.company_id = p.company_id AND r.supplier_party_id = p.id
       WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${noteId}::uuid
         AND r.source = 'manual' AND r.status = 'confirmado' AND r.received_fiscal_document_id IS NULL
         AND r.confirmed_at >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
         AND r.confirmed_at <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
         ${options.payableOnly ? sql`AND r.payable_document_id IS NOT NULL` : sql``}
         AND NOT EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
                          WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id)
         AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                          WHERE x.tenant_id = r.tenant_id AND x.company_id = r.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = r.id)
       ORDER BY r.confirmed_at, r.id`);
    return rows.map((row) => ({
      id: String(row.id), supplierPartyId: String(row.supplier_party_id), purchaseOrderId: textOrNull(row.purchase_order_id), businessUnitId: textOrNull(row.business_unit_id),
      createdBy: String(row.created_by), confirmedAt: iso(row.confirmed_at), totalCostCents: centsOf(row.total_cost_cents), payableDocumentId: textOrNull(row.payable_document_id),
    }));
  }

  async dismissedFor(tx: DatabaseTransaction, scope: PurchaseScope, noteId: string): Promise<string[]> {
    if (!UUID.test(noteId)) return [];
    const rows = await queryRows(tx, sql`SELECT x.receipt_id::text AS id FROM public.purchase_note_receipt_dismissals AS x
      WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.received_fiscal_document_id = ${noteId}::uuid ORDER BY x.receipt_id, x.id`);
    return rows.map((row) => String(row.id));
  }

  async dismiss(tx: DatabaseTransaction, scope: PurchaseScope, input: { noteId: string; receiptId: string; reason: string; createdBy: string }): Promise<boolean> {
    const rows = await queryRows(tx, sql`
      INSERT INTO public.purchase_note_receipt_dismissals (tenant_id, company_id, received_fiscal_document_id, receipt_id, reason, created_by)
      VALUES (${scope.tenantId}, ${scope.companyId}, ${input.noteId}::uuid, ${input.receiptId}::uuid, ${input.reason}, ${input.createdBy})
      ON CONFLICT (tenant_id, company_id, received_fiscal_document_id, receipt_id) DO NOTHING
      RETURNING id::text AS id`);
    return rows.length > 0;
  }

  async openNotesFor(tx: DatabaseTransaction, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; at: string },
    options: { lock?: boolean } = {}): Promise<OpenNotePayable[]> {
    if (!UUID.test(input.receiptId) || !UUID.test(input.supplierPartyId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return [];
    const candidates = sql`
        FROM public.parties AS p
        JOIN public.fiscal_received_documents AS d
          ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${input.supplierPartyId}::uuid
         AND d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
         AND ${input.at}::timestamptz >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
         AND ${input.at}::timestamptz <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'
         AND NOT EXISTS (SELECT 1 FROM public.purchase_xml_entries AS e
                          WHERE e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id)`;
    // Trava as notas candidatas (com ou sem conta) antes de ler a conta: a conta da F4 em corrida trava a nota primeiro.
    if (options.lock) await queryRows(tx, sql`SELECT d.id::text AS id ${candidates} ORDER BY d.id FOR UPDATE OF d`);
    const rows = await queryRows(tx, sql`
      SELECT d.id::text AS id, d.access_key, d.issued_at, d.total_cents::text AS total_cents, d.payable_document_id::text AS payable_document_id
        ${candidates}
         AND EXISTS (SELECT 1 FROM public.fin_documents AS f
                      WHERE f.tenant_id = d.tenant_key AND f.company_id = d.company_key AND f.id = d.payable_document_id AND f.origin = 'nota_recebida')
         AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                          WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.received_fiscal_document_id = d.id
                            AND x.receipt_id = ${input.receiptId}::uuid)
       ORDER BY d.issued_at NULLS LAST, d.id`);
    return rows.map((row) => ({
      id: String(row.id), accessKey: String(row.access_key), issuedAt: row.issued_at === null || row.issued_at === undefined ? null : iso(row.issued_at),
      totalCents: row.total_cents === null || row.total_cents === undefined ? null : centsOf(row.total_cents), payableDocumentId: String(row.payable_document_id),
    }));
  }
}

/* ------------------------------------------------------------------------------------------------
 * Memória (testes sem banco; a prova do banco está em f5-nota-x-recebimento-manual.integration.test.ts)
 * ---------------------------------------------------------------------------------------------- */

export interface InMemoryOpenManualReceiptSources {
  /** Todos os recebimentos da empresa. */
  receipts(scope: PurchaseScope): ReceiptRecord[];
  partyDocument(scope: PurchaseScope, partyId: string): Promise<string | null>;
  /** A nota: emitente, emissão (ISO ou null) e se já tem entrada (XML, vínculo, importação). */
  note(scope: PurchaseScope, noteId: string): Promise<{ emitterCnpj: string; issuedAt: string | null; entered: boolean } | null>;
  /**
   * FIX-O11A: todas as notas da empresa com a conta já lançada (em memória a conta da nota sem entrada é a da F4: a do XML e a
   * do vínculo vêm com a entrada). Ausente: nenhuma (o caminho inverso não segura nada).
   */
  notes?(scope: PurchaseScope): Promise<Array<{ id: string; accessKey: string; emitterCnpj: string; issuedAt: string | null; totalCents: number | null;
    payableDocumentId: string | null; entered: boolean }>>;
  now?: () => Date;
}

const scopeKey = (scope: PurchaseScope) => `${scope.tenantId}\u0000${scope.companyId}`;

export class InMemoryOpenManualReceiptStore implements OpenManualReceiptStore<unknown> {
  private readonly dismissals = new Map<string, { reason: string; createdBy: string }>();

  constructor(private readonly sources: InMemoryOpenManualReceiptSources) {}

  dismissalsOf(scope: PurchaseScope): Array<{ noteId: string; receiptId: string; reason: string; createdBy: string }> {
    const prefix = `${scopeKey(scope)}\u0000`;
    return [...this.dismissals.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => {
      const [, , noteId, receiptId] = key.split('\u0000');
      return { noteId: noteId!, receiptId: receiptId!, ...value };
    });
  }

  async openFor(_tx: unknown, scope: PurchaseScope, noteId: string, options: { payableOnly?: boolean } = {}): Promise<OpenManualReceipt[]> {
    const note = await this.sources.note(scope, noteId);
    if (!note || note.entered) return [];
    const reference = note.issuedAt ? Date.parse(note.issuedAt) : (this.sources.now?.() ?? new Date()).getTime();
    const emitter = note.emitterCnpj.toUpperCase();
    const result: OpenManualReceipt[] = [];
    for (const receipt of this.sources.receipts(scope)) {
      if (receipt.source !== 'manual' || receipt.status !== 'confirmado' || receipt.receivedFiscalDocumentId !== null || !receipt.confirmedAt) continue;
      if (options.payableOnly && !receipt.payableDocumentId) continue;
      const confirmed = Date.parse(receipt.confirmedAt);
      if (confirmed < reference - WINDOW_MS || confirmed > reference + WINDOW_MS) continue;
      if (this.dismissals.has(`${scopeKey(scope)}\u0000${noteId}\u0000${receipt.id}`)) continue;
      if (((await this.sources.partyDocument(scope, receipt.supplierPartyId)) ?? '').toUpperCase() !== emitter) continue;
      result.push({ id: receipt.id, supplierPartyId: receipt.supplierPartyId, purchaseOrderId: receipt.purchaseOrderId, businessUnitId: receipt.businessUnitId,
        createdBy: receipt.createdBy, confirmedAt: receipt.confirmedAt, totalCostCents: receipt.totalCostCents, payableDocumentId: receipt.payableDocumentId });
    }
    return result.sort((left, right) => left.confirmedAt.localeCompare(right.confirmedAt) || left.id.localeCompare(right.id));
  }

  async dismissedFor(_tx: unknown, scope: PurchaseScope, noteId: string): Promise<string[]> {
    return this.dismissalsOf(scope).filter((row) => row.noteId === noteId).map((row) => row.receiptId).sort();
  }

  async dismiss(_tx: unknown, scope: PurchaseScope, input: { noteId: string; receiptId: string; reason: string; createdBy: string }): Promise<boolean> {
    const key = `${scopeKey(scope)}\u0000${input.noteId}\u0000${input.receiptId}`;
    if (this.dismissals.has(key)) return false;
    this.dismissals.set(key, { reason: input.reason, createdBy: input.createdBy });
    return true;
  }

  async openNotesFor(_tx: unknown, scope: PurchaseScope, input: { receiptId: string; supplierPartyId: string; at: string }): Promise<OpenNotePayable[]> {
    if (!this.sources.notes) return [];
    const supplier = ((await this.sources.partyDocument(scope, input.supplierPartyId)) ?? '').toUpperCase();
    if (supplier === '') return [];
    const at = Date.parse(input.at);
    const now = (this.sources.now?.() ?? new Date()).getTime();
    const result: OpenNotePayable[] = [];
    for (const note of await this.sources.notes(scope)) {
      if (note.entered || note.payableDocumentId === null || note.emitterCnpj.toUpperCase() !== supplier) continue;
      const reference = note.issuedAt ? Date.parse(note.issuedAt) : now;
      if (at < reference - WINDOW_MS || at > reference + WINDOW_MS) continue;
      if (this.dismissals.has(`${scopeKey(scope)}\u0000${note.id}\u0000${input.receiptId}`)) continue;
      result.push({ id: note.id, accessKey: note.accessKey, issuedAt: note.issuedAt, totalCents: note.totalCents, payableDocumentId: note.payableDocumentId });
    }
    return result.sort((left, right) => (left.issuedAt ?? '\uffff').localeCompare(right.issuedAt ?? '\uffff') || left.id.localeCompare(right.id));
  }
}
