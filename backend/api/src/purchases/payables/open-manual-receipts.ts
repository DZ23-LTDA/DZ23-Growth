import { sql } from 'drizzle-orm';

import { receiptBilledCents } from '../receipts/receipt-credits.js';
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
/** FIX-O13A (R2-M-01): mensagem da recusa do banco (23514) da migração 20261213001900. */
export const NOTE_ENTERED_BY_XML_DB_MESSAGE = 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED';

/**
 * FIX-O13A (R2-M-01, o caminho que sobrou do M-03): nota recebida do fornecedor do recebimento manual que JÁ entrou no estoque
 * pela entrada por XML (`purchase_xml_entries.kind = 'entrada_xml'`, com a conta da nota) enquanto o recebimento manual ainda
 * estava aberto (rascunho ou em conferência: o recebimento de origem xml da entrada nasceu DEPOIS da abertura do manual — a guarda
 * da entrada por XML só enxerga recebimento manual confirmado). Recebimento manual aberto DEPOIS da entrada por XML é outra
 * compra (a nota já tinha entrado e não segura). Confirmar o recebimento daria a segunda entrada no estoque e a segunda conta
 * (`compra`) da mesma compra. Mesma regra R-O10B-1 lida deste lado: emitente = documento do fornecedor, emitida até 90 dias antes ou depois do confirm (sem
 * data: de agora), par nota × recebimento não marcado como "outra compra". Pedido: com pedido no recebimento E na entrada por
 * XML, a conferência do pedido no confirm (T6, `checkOrderReceiving`) já recusa o que passa do pedido — a nota só segura quando
 * um dos dois está SEM pedido. A mesma regra no banco: dz23_private.purchase_receipt_note_entered_by_xml_guard (20261213001900).
 */
export interface EnteredNote {
  id: string;
  accessKey: string;
  issuedAt: string | null;
  /** FIX-F6-FINAL: fuso do estabelecimento da nota (só para escrever a hora; não sai na API). */
  timeZone?: string | null;
  totalCents: number | null;
  receiptId: string | null;
  purchaseOrderId: string | null;
}

/** `openedAt`: quando o recebimento manual foi aberto (`created_at`) — só a entrada por XML feita DEPOIS dele segura o confirm. */
export type EnteredNotesInput = { receiptId: string; supplierPartyId: string; purchaseOrderId: string | null; openedAt: string; at: string };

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
  /** FIX-F6-FINAL: fuso do estabelecimento da nota (só para escrever a hora; não sai na API). */
  timeZone?: string | null;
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
  /** O valor da compra como digitado (custo do estoque mais o crédito de imposto abatido): é ele que se compara com a nota e com a conta. */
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
  /**
   * FIX-O13A (R2-M-01): as notas do fornecedor que já entraram por XML e seguram o confirm do recebimento manual (mais antigas
   * primeiro). `lock`: trava TODAS as notas do fornecedor na janela (com ou sem entrada; `FOR UPDATE`, ordem de id) antes de ler
   * — a entrada por XML em corrida trava a nota primeiro e, depois desta transação, vê o recebimento confirmado (recusa da
   * regra direta, 409 PURCHASE_XML_OPEN_MANUAL_RECEIPT). Chamada ANTES de `openNotesFor` com trava (mesma ordem global de id).
   */
  enteredNotesFor(tx: Tx, scope: PurchaseScope, input: EnteredNotesInput, options?: { lock?: boolean }): Promise<EnteredNote[]>;
  /**
   * FIX-O14A (R3-B-01, só aviso da prévia do recebimento manual): o COMPLEMENTO de `enteredNotesFor` — as notas do fornecedor que
   * entraram por XML ANTES (ou junto) da abertura do recebimento manual (o recebimento de origem xml nasceu até `openedAt`). Mesma
   * janela de 90 dias, mesmo fornecedor, mesma regra do pedido e do "outra compra". O confirm NÃO recusa por elas ("aberto depois
   * é outra compra", decisão da FIX-O13A); a tela avisa. Leitura sem trava. Mais antigas primeiro.
   */
  enteredNotesBeforeFor?(tx: Tx, scope: PurchaseScope, input: EnteredNotesInput): Promise<EnteredNote[]>;
  /**
   * JUNCAO-O13 (sugestão (b) da R2-M-01, só aviso): os recebimentos manuais AINDA ABERTOS (rascunho ou em conferência, sem nota)
   * do fornecedor emitente da nota — se a nota entrar por XML agora, o confirm deles passa a recusar (409
   * PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED). Mesma regra de `enteredNotesFor` lida do lado da nota: emitida até 90 dias antes ou
   * depois de agora (sem data: agora), par nota × recebimento não marcado como "outra compra", e com pedido nos DOIS (o
   * `purchaseOrderId` da entrada e o do recebimento) não segura. Mais antigos primeiro. Leitura sem trava (é só a prévia).
   */
  inReviewFor?(tx: Tx, scope: PurchaseScope, input: { noteId: string; purchaseOrderId: string | null; at: string }): Promise<ManualReceiptInReview[]>;
}

/** JUNCAO-O13: recebimento manual aberto do fornecedor da nota (aviso da prévia da entrada por XML). */
export interface ManualReceiptInReview {
  id: string;
  status: 'rascunho' | 'em_conferencia';
  openedAt: string;
  purchaseOrderId: string | null;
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

/** FIX-O13A: a recusa do gatilho do banco do confirm do recebimento manual com nota do fornecedor que já entrou por XML. */
export function isNoteEnteredByXmlDbError(error: unknown): boolean {
  return isDbRefusal(error, NOTE_ENTERED_BY_XML_DB_MESSAGE);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** Fuso do estabelecimento destinatário da nota `d`. */
const NOTE_TIME_ZONE = sql.raw(`(SELECT te.time_zone FROM public.company_establishments AS te
  WHERE te.tenant_id = d.tenant_key AND te.company_id = d.company_key AND te.id = d.establishment_id)`);
const WINDOW_MS = OPEN_MANUAL_RECEIPT_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------------------------------------
 * Postgres
 * ---------------------------------------------------------------------------------------------- */

export class PostgresOpenManualReceiptStore implements OpenManualReceiptStore<DatabaseTransaction> {
  async openFor(tx: DatabaseTransaction, scope: PurchaseScope, noteId: string, options: { payableOnly?: boolean } = {}): Promise<OpenManualReceipt[]> {
    if (!UUID.test(noteId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return [];
    const rows = await queryRows(tx, sql`
      SELECT r.id::text AS id, r.supplier_party_id::text AS supplier_party_id, r.purchase_order_id::text AS purchase_order_id,
             r.business_unit_id::text AS business_unit_id, r.created_by, r.confirmed_at,
             (r.total_cost_cents + COALESCE((SELECT pg_catalog.sum(l.credit_icms_cents + l.credit_pis_cents + l.credit_cofins_cents) FROM public.purchase_receipt_lines AS l
               WHERE l.tenant_id = r.tenant_id AND l.company_id = r.company_id AND l.receipt_id = r.id), 0))::text AS total_cost_cents,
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
      SELECT d.id::text AS id, d.access_key, d.issued_at, COALESCE(d.amount_due_cents, d.total_cents)::text AS total_cents, d.payable_document_id::text AS payable_document_id, ${NOTE_TIME_ZONE} AS time_zone
        ${candidates}
         AND EXISTS (SELECT 1 FROM public.fin_documents AS f
                      WHERE f.tenant_id = d.tenant_key AND f.company_id = d.company_key AND f.id = d.payable_document_id AND f.origin = 'nota_recebida')
         AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                          WHERE x.tenant_id = ${scope.tenantId} AND x.company_id = ${scope.companyId} AND x.received_fiscal_document_id = d.id
                            AND x.receipt_id = ${input.receiptId}::uuid)
       ORDER BY d.issued_at NULLS LAST, d.id`);
    return rows.map((row) => ({
      id: String(row.id), accessKey: String(row.access_key), issuedAt: row.issued_at === null || row.issued_at === undefined ? null : iso(row.issued_at),
      totalCents: row.total_cents === null || row.total_cents === undefined ? null : centsOf(row.total_cents), payableDocumentId: String(row.payable_document_id), timeZone: textOrNull(row.time_zone),
    }));
  }

  async enteredNotesFor(tx: DatabaseTransaction, scope: PurchaseScope, input: EnteredNotesInput, options: { lock?: boolean } = {}): Promise<EnteredNote[]> {
    return this.enteredNotesSide(tx, scope, input, 'after', options);
  }

  async enteredNotesBeforeFor(tx: DatabaseTransaction, scope: PurchaseScope, input: EnteredNotesInput): Promise<EnteredNote[]> {
    return this.enteredNotesSide(tx, scope, input, 'before', {});
  }

  /** `after`: entrada por XML DEPOIS da abertura (segura o confirm); `before`: até a abertura (só aviso, sem trava). */
  private async enteredNotesSide(tx: DatabaseTransaction, scope: PurchaseScope, input: EnteredNotesInput, side: 'after' | 'before', options: { lock?: boolean }): Promise<EnteredNote[]> {
    if (!UUID.test(input.receiptId) || !UUID.test(input.supplierPartyId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId)) return [];
    if (input.purchaseOrderId !== null && !UUID.test(input.purchaseOrderId)) return [];
    if (Number.isNaN(Date.parse(input.openedAt))) return [];
    const notes = sql`
        FROM public.parties AS p
        JOIN public.fiscal_received_documents AS d
          ON d.tenant_key = p.tenant_id AND d.company_key = p.company_id AND pg_catalog.upper(d.issuer_cnpj) = pg_catalog.upper(p.document_value)`;
    const window = sql`
       WHERE p.tenant_id = ${scope.tenantId} AND p.company_id = ${scope.companyId} AND p.id = ${input.supplierPartyId}::uuid
         AND d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid
         AND ${input.at}::timestamptz >= COALESCE(d.issued_at, pg_catalog.now()) - interval '90 days'
         AND ${input.at}::timestamptz <= COALESCE(d.issued_at, pg_catalog.now()) + interval '90 days'`;
    // Trava TODAS as notas do fornecedor na janela (com ou sem entrada), na ordem de id, antes de ler as entradas: a entrada
    // por XML em corrida trava a nota antes de gravar a entrada; e as notas sem entrada que `openNotesFor` trava depois já
    // estão seguras (nenhuma inversão de ordem entre as duas conferências).
    if (options.lock) await queryRows(tx, sql`SELECT d.id::text AS id ${notes} ${window} ORDER BY d.id FOR UPDATE OF d`);
    const rows = await queryRows(tx, sql`
      SELECT d.id::text AS id, d.access_key, d.issued_at, COALESCE(d.amount_due_cents, d.total_cents)::text AS total_cents, e.receipt_id::text AS receipt_id,
             e.purchase_order_id::text AS purchase_order_id, ${NOTE_TIME_ZONE} AS time_zone
        ${notes}
        JOIN public.purchase_xml_entries AS e
          ON e.tenant_id = d.tenant_key AND e.company_id = d.company_key AND e.received_fiscal_document_id = d.id AND e.kind = 'entrada_xml'
        JOIN public.purchase_receipts AS xr ON xr.tenant_id = e.tenant_id AND xr.company_id = e.company_id AND xr.id = e.receipt_id
        ${window}
         ${side === 'after' ? sql`AND xr.created_at > ${input.openedAt}::timestamptz` : sql`AND xr.created_at <= ${input.openedAt}::timestamptz`}
         AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS n
                          WHERE n.tenant_id = ${scope.tenantId} AND n.company_id = ${scope.companyId} AND n.received_fiscal_document_id = d.id
                            AND n.receipt_id = ${input.receiptId}::uuid)
         ${input.purchaseOrderId === null ? sql`` : sql`AND e.purchase_order_id IS NULL`}
       ORDER BY d.issued_at NULLS LAST, d.id`);
    return rows.map((row) => ({
      id: String(row.id), accessKey: String(row.access_key), issuedAt: row.issued_at === null || row.issued_at === undefined ? null : iso(row.issued_at),
      totalCents: row.total_cents === null || row.total_cents === undefined ? null : centsOf(row.total_cents), receiptId: textOrNull(row.receipt_id),
      purchaseOrderId: textOrNull(row.purchase_order_id), timeZone: textOrNull(row.time_zone),
    }));
  }

  async inReviewFor(tx: DatabaseTransaction, scope: PurchaseScope, input: { noteId: string; purchaseOrderId: string | null; at: string }): Promise<ManualReceiptInReview[]> {
    if (!UUID.test(input.noteId) || !UUID.test(scope.tenantId) || !UUID.test(scope.companyId) || Number.isNaN(Date.parse(input.at))) return [];
    if (input.purchaseOrderId !== null && !UUID.test(input.purchaseOrderId)) return [];
    const rows = await queryRows(tx, sql`
      SELECT r.id::text AS id, r.status, r.created_at, r.purchase_order_id::text AS purchase_order_id
        FROM public.fiscal_received_documents AS d
        JOIN public.parties AS p ON p.tenant_id = d.tenant_key AND p.company_id = d.company_key AND pg_catalog.upper(p.document_value) = pg_catalog.upper(d.issuer_cnpj)
        JOIN public.purchase_receipts AS r ON r.tenant_id = p.tenant_id AND r.company_id = p.company_id AND r.supplier_party_id = p.id
       WHERE d.tenant_id = ${scope.tenantId}::uuid AND d.company_id = ${scope.companyId}::uuid AND d.id = ${input.noteId}::uuid
         AND r.source = 'manual' AND r.status IN ('rascunho', 'em_conferencia') AND r.received_fiscal_document_id IS NULL
         AND ${input.at}::timestamptz >= COALESCE(d.issued_at, ${input.at}::timestamptz) - interval '90 days'
         AND ${input.at}::timestamptz <= COALESCE(d.issued_at, ${input.at}::timestamptz) + interval '90 days'
         ${input.purchaseOrderId === null ? sql`` : sql`AND r.purchase_order_id IS NULL`}
         AND NOT EXISTS (SELECT 1 FROM public.purchase_note_receipt_dismissals AS x
                          WHERE x.tenant_id = r.tenant_id AND x.company_id = r.company_id AND x.received_fiscal_document_id = d.id AND x.receipt_id = r.id)
       ORDER BY r.created_at, r.id`);
    return rows.map((row) => ({
      id: String(row.id), status: row.status === 'rascunho' ? 'rascunho' : 'em_conferencia', openedAt: iso(row.created_at), purchaseOrderId: textOrNull(row.purchase_order_id),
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
  /**
   * FIX-O13A: as notas da empresa que entraram pela entrada por XML (`entrada_xml`), com o pedido da entrada e quando o
   * recebimento de origem xml dela nasceu (`enteredAt`). Ausente: nenhuma
   * (a conferência do R2-M-01 não segura nada na memória).
   */
  enteredNotes?(scope: PurchaseScope): Promise<Array<{ id: string; accessKey: string; emitterCnpj: string; issuedAt: string | null; totalCents: number | null;
    receiptId: string | null; purchaseOrderId: string | null; enteredAt: string }>>;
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
        createdBy: receipt.createdBy, confirmedAt: receipt.confirmedAt, totalCostCents: receiptBilledCents(receipt), payableDocumentId: receipt.payableDocumentId });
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

  async enteredNotesFor(_tx: unknown, scope: PurchaseScope, input: EnteredNotesInput): Promise<EnteredNote[]> {
    return this.enteredNotesSide(scope, input, 'after');
  }

  async enteredNotesBeforeFor(_tx: unknown, scope: PurchaseScope, input: EnteredNotesInput): Promise<EnteredNote[]> {
    return this.enteredNotesSide(scope, input, 'before');
  }

  private async enteredNotesSide(scope: PurchaseScope, input: EnteredNotesInput, side: 'after' | 'before'): Promise<EnteredNote[]> {
    if (!this.sources.enteredNotes) return [];
    const supplier = ((await this.sources.partyDocument(scope, input.supplierPartyId)) ?? '').toUpperCase();
    if (supplier === '') return [];
    const at = Date.parse(input.at);
    const now = (this.sources.now?.() ?? new Date()).getTime();
    const result: EnteredNote[] = [];
    for (const note of await this.sources.enteredNotes(scope)) {
      if (note.emitterCnpj.toUpperCase() !== supplier) continue;
      if (input.purchaseOrderId !== null && note.purchaseOrderId !== null) continue;
      if ((Date.parse(note.enteredAt) <= Date.parse(input.openedAt)) === (side === 'after')) continue;
      const reference = note.issuedAt ? Date.parse(note.issuedAt) : now;
      if (at < reference - WINDOW_MS || at > reference + WINDOW_MS) continue;
      if (this.dismissals.has(`${scopeKey(scope)}\u0000${note.id}\u0000${input.receiptId}`)) continue;
      result.push({ id: note.id, accessKey: note.accessKey, issuedAt: note.issuedAt, totalCents: note.totalCents, receiptId: note.receiptId, purchaseOrderId: note.purchaseOrderId });
    }
    return result.sort((left, right) => (left.issuedAt ?? '\uffff').localeCompare(right.issuedAt ?? '\uffff') || left.id.localeCompare(right.id));
  }

  async inReviewFor(_tx: unknown, scope: PurchaseScope, input: { noteId: string; purchaseOrderId: string | null; at: string }): Promise<ManualReceiptInReview[]> {
    const note = await this.sources.note(scope, input.noteId);
    if (!note) return [];
    const now = Date.parse(input.at);
    if (Number.isNaN(now)) return [];
    const reference = note.issuedAt ? Date.parse(note.issuedAt) : now;
    if (now < reference - WINDOW_MS || now > reference + WINDOW_MS) return [];
    const emitter = note.emitterCnpj.toUpperCase();
    const result: ManualReceiptInReview[] = [];
    for (const receipt of this.sources.receipts(scope)) {
      if (receipt.source !== 'manual' || receipt.receivedFiscalDocumentId !== null) continue;
      if (receipt.status !== 'rascunho' && receipt.status !== 'em_conferencia') continue;
      if (input.purchaseOrderId !== null && receipt.purchaseOrderId !== null) continue;
      if (this.dismissals.has(`${scopeKey(scope)}\u0000${input.noteId}\u0000${receipt.id}`)) continue;
      if (((await this.sources.partyDocument(scope, receipt.supplierPartyId)) ?? '').toUpperCase() !== emitter) continue;
      result.push({ id: receipt.id, status: receipt.status, openedAt: receipt.createdAt, purchaseOrderId: receipt.purchaseOrderId });
    }
    return result.sort((left, right) => left.openedAt.localeCompare(right.openedAt) || left.id.localeCompare(right.id));
  }
}
