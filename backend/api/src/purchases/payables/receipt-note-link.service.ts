import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { generatesFinancialEffect } from '../../fiscal/issuance/financial-effects.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { isConcurrencyFailure } from '../purchases.errors.js';
import { PurchaseReceiptError } from '../receipts/receipt.errors.js';
import { PurchaseXmlError } from '../xml-entry/xml-entry.errors.js';
import { XmlEntryConflict } from '../xml-entry/xml-entry.repository.js';
import { isNoteEnteredByXmlDbError, isOpenNotePayableDbError } from './open-manual-receipts.js';
import { PurchasePayableError } from './payable.errors.js';

import type { AccessAction } from '../../access-control/access.types.js';
import type { PurchaseActorContext, PurchaseReadContext, PurchaseScope } from '../purchases.types.js';
import type { PurchaseReceiptService } from '../receipts/receipt.service.js';
import type { Receipt, ReceiptRecord } from '../receipts/receipt.types.js';
import type { XmlEntryRecord, XmlEntryRepository } from '../xml-entry/xml-entry.repository.js';
import type { OpenManualReceiptStore } from './open-manual-receipts.js';
import type { PayableNote } from './payable.repository.js';
import type { ReceiptPayableService } from './receipt-payable.service.js';

/**
 * F5-C4: XML que chega DEPOIS de um recebimento manual — liga a nota recebida ao recebimento, NÃO entra no estoque de novo
 * e NÃO cria outra conta (decisão 7; a entrada `vinculo_recebimento` reservada pela C3 em `purchase_xml_entries` ocupa a chave
 * de acesso: a entrada por XML e a importação F2-I2 da mesma nota passam a recusar).
 *
 * Numa transação: a nota `FOR UPDATE` (a MESMA trava da F4 e da entrada por XML — a nota é sempre travada antes do
 * recebimento; FIX-O12C: no "confirmar e ligar" também as notas candidatas do fornecedor, antes dela, e o confirm normal
 * trava as notas antes do recebimento) → o recebimento `FOR UPDATE` → conferências → a conta:
 *   recebimento com conta e nota sem → a nota passa a apontar a conta do recebimento (`compra`): a F4 vê "já virou conta";
 *   nota com conta e recebimento sem → o recebimento passa a apontar a conta da nota;
 *   nenhum dos dois com conta → nasce a conta da NOTA (`nota_recebida`, pela porta da C4) e os dois apontam para ela;
 *   os dois com contas DIFERENTES → 409 PURCHASE_PAYABLE_DUPLICATE (uma conta por compra: cancelar uma no Financeiro).
 * Regras da nota (as da C3): homologação → 409 PURCHASE_XML_HOMOLOGATION; cancelada, denegada, recusada ou que não é NF-e →
 * 409 PURCHASE_XML_NOT_ENTERABLE; já entrou (XML, importação F2-I2 ou outro vínculo) → 409 PURCHASE_XML_ALREADY_ENTERED;
 * emitente ≠ fornecedor do recebimento → 422 PURCHASE_XML_SUPPLIER_MISMATCH. Recebimento fora do alcance → 404 igual ao
 * inexistente. Mesma chave e mesmo corpo → o mesmo resultado (`replayed`); outra nota com a mesma chave → 409.
 * Acesso: `purchases.edit` (ligar a nota é conferir o recebimento; A1). Trilha `purchases.xml_entry.link`.
 * FIX-O11A (REQ-F5-011, caminho inverso): com `confirm` o recebimento manual ainda EM CONFERÊNCIA é confirmado (regras do
 * confirm: prévia, aceite de divergência com `purchases.approve`; trilha `purchases.receipt.confirm`) e ligado à nota na mesma
 * transação — a nota que já virou conta pela F4 empresta a conta dela (nenhuma conta nova). O "é outra compra" também aceita o
 * recebimento manual que uma nota com conta da F4 segura (ainda em conferência).
 * FIX-O13A (R2-M-01): o "é outra compra" aceita também o recebimento manual em conferência que uma nota JÁ entrada por XML
 * segura (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED no confirm). R2-B-02: no "confirmar e ligar", divergência aceita por quem
 * não aprova → 403 logo depois de carregar o recebimento (antes dos erros de estado da nota).
 */
export interface ReceiptNoteLinkResult {
  receipt: Receipt;
  receivedDocumentId: string;
  payableDocumentId: string | null;
  replayed: boolean;
  /** FIX-O11A: o recebimento em conferência foi confirmado (entrou no estoque) nesta mesma operação. */
  confirmed?: boolean;
}

/**
 * FIX-O11A (REQ-F5-011, caminho inverso): "confirmar e ligar" — o recebimento manual ainda em conferência é confirmado (a
 * mercadoria entra no estoque, com a prévia e os aceites do confirm normal) e ligado à nota na MESMA transação. Com a nota que
 * já virou conta pela F4, o recebimento usa a conta da nota: nenhuma segunda conta.
 */
export interface ReceiptNoteLinkConfirm {
  previewHash: string;
  acceptedDivergenceIds: string[];
}

export interface ReceiptNoteLinkBackend<Tx> {
  readonly receipts: PurchaseReceiptService<Tx>;
  readonly entries: XmlEntryRepository<Tx>;
  readonly payables: ReceiptPayableService<Tx>;
  /** FIX-O10B (M-03): recebimentos manuais em aberto da nota e a decisão "é outra compra". */
  readonly openReceipts: OpenManualReceiptStore<Tx>;
}

export interface ReceiptNoteDismissResult {
  receivedDocumentId: string;
  /** Os recebimentos marcados agora (os que já estavam marcados não repetem a trilha). */
  dismissedReceiptIds: string[];
  /** Os recebimentos manuais em aberto que a pessoa vê e que ainda seguram a nota. */
  remainingOpenReceiptIds: string[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const REFUSED = new Set(['desconhecimento', 'nao_realizada']);

function invalid(message: string): PurchasePayableError {
  return new PurchasePayableError('PURCHASE_PAYABLE_INVALID', message);
}

function assertEnterable(note: PayableNote): void {
  if (note.model !== 'nfe' || note.status !== 'autorizada' || REFUSED.has(note.manifestationStatus)) {
    throw new PurchaseXmlError('PURCHASE_XML_NOT_ENTERABLE', undefined, { model: note.model, status: note.status, manifestationStatus: note.manifestationStatus });
  }
  if (!generatesFinancialEffect(note.environment)) throw new PurchaseXmlError('PURCHASE_XML_HOMOLOGATION', undefined, { environment: note.environment });
}

function toView(record: ReceiptRecord): Receipt {
  const { idempotencyKey: _key, requestFingerprint: _fingerprint, confirmIdempotencyKey: _confirmKey, confirmFingerprint: _confirmFingerprint, ...receipt } = record;
  return receipt;
}

export class ReceiptNoteLinkService<Tx = unknown> {
  private readonly newId: () => string;
  private readonly now: () => Date;

  constructor(private readonly deps: { backend: ReceiptNoteLinkBackend<Tx>; newId?: () => string; now?: () => Date }) {
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date());
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, ownerId?: string): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(ownerId ? { record: { ownerId } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  async link(ctx: PurchaseActorContext, receiptId: string, input: { receivedDocumentId: string; idempotencyKey: string; confirm?: ReceiptNoteLinkConfirm }): Promise<ReceiptNoteLinkResult> {
    this.assertAction(ctx, 'edit');
    if (typeof receiptId !== 'string' || !UUID.test(receiptId)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
    if (!input || typeof input.receivedDocumentId !== 'string' || !UUID.test(input.receivedDocumentId)) throw invalid('Nota recebida: identificador inválido.');
    const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
    const confirm = input.confirm;
    if (confirm !== undefined && (!confirm || typeof confirm.previewHash !== 'string' || !Array.isArray(confirm.acceptedDivergenceIds))) {
      throw invalid('confirm: informe o previewHash da prévia do recebimento e as divergências aceitas.');
    }
    const id = receiptId.toLowerCase();
    const noteId = input.receivedDocumentId.toLowerCase();
    // FIX-O12C (T-O11-03): "mesma chave e mesmo corpo → mesmo resultado; outro corpo → 409". Com `confirm`, a prévia e as
    // divergências aceitas (sem repetição, em ordem, minúsculas) entram na impressão digital; sem `confirm`, a impressão é a de
    // antes (as chaves já gravadas continuam repetindo).
    const fingerprint = purchaseFingerprint(confirm === undefined
      ? { kind: 'purchase-receipt-note-link:v1', receiptId: id, receivedDocumentId: noteId }
      : { kind: 'purchase-receipt-note-link:v1', receiptId: id, receivedDocumentId: noteId, confirm: { previewHash: confirm.previewHash,
        acceptedDivergenceIds: [...new Set(confirm.acceptedDivergenceIds.map((value) => (typeof value === 'string' ? value.toLowerCase() : String(value))))].sort() } });
    const receipts = this.deps.backend.receipts;
    const scope: PurchaseScope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    try {
      return await receipts.backend.transaction(scope, async (tx) => {
        // FIX-O12C (T-O11-02): no "confirmar e ligar", o confirm de dentro confere as notas candidatas do fornecedor (caminho
        // inverso). Elas são travadas AQUI, antes da nota do vínculo e do recebimento: todas as notas antes de qualquer
        // recebimento e as notas do fornecedor na ordem de id — a mesma ordem do confirm normal (notas → recebimento). Leitura
        // do recebimento sem trava e sem recusa: as recusas seguem na ordem de antes (nota, depois recebimento).
        if (confirm) {
          const peek = await receipts.backend.receipts.find(tx, scope, id, { lock: false });
          if (peek && receipts.isVisible(ctx, peek)) {
            // FIX-O13A (T-O12-02 e R2-B-02): o 403 (editar este recebimento; aceitar divergência) vem ANTES de travar qualquer nota.
            this.assertAction(ctx, 'edit', peek.createdBy);
            if (confirm.acceptedDivergenceIds.length > 0) this.assertAction(ctx, 'approve', peek.createdBy);
          }
          if (peek && receipts.isVisible(ctx, peek) && peek.source === 'manual' && peek.status === 'em_conferencia' && peek.receivedFiscalDocumentId === null) {
            const at = this.now().toISOString();
            // FIX-O13A: primeiro TODAS as notas do fornecedor na janela (com ou sem entrada, ordem de id) — a mesma ordem do
            // confirm de dentro, que confere a nota que já entrou por XML; as notas sem entrada abaixo já estão seguras.
            await this.deps.backend.openReceipts.enteredNotesFor(tx, scope, { receiptId: peek.id, supplierPartyId: peek.supplierPartyId,
              purchaseOrderId: peek.purchaseOrderId, openedAt: peek.createdAt, at }, { lock: true });
            if (peek.totalCostCents > 0) {
              await this.deps.backend.openReceipts.openNotesFor(tx, scope, { receiptId: peek.id, supplierPartyId: peek.supplierPartyId, at }, { lock: true });
            }
          }
        }
        /* a nota (a mesma trava da F4 e da entrada por XML), depois o recebimento */
        const note = await this.deps.backend.payables.lockNote(tx, scope, noteId);
        let receipt = await receipts.backend.receipts.find(tx, scope, id, { lock: true });
        if (!receipt || !receipts.isVisible(ctx, receipt)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
        this.assertAction(ctx, 'edit', receipt.createdBy);
        // FIX-O13A (R2-B-02): aceitar divergência exige purchases.approve — o 403 vem LOGO depois de carregar o recebimento, antes
        // de qualquer erro de estado da nota (já entrou, homologação, outro emitente), a mesma regra do confirm normal (FIX-F5-O3).
        if (confirm && confirm.acceptedDivergenceIds.length > 0) this.assertAction(ctx, 'approve', receipt.createdBy);
        const entry = await this.deps.backend.entries.findByAccessKey(tx, scope, note.accessKey);
        if (entry) return this.replayOrRefuse(ctx, entry, receipt, key, fingerprint);
        let confirmed = false;
        if (confirm && receipt.status !== 'confirmado') {
          // FIX-O11A (caminho inverso): confirmar o recebimento manual em conferência E ligá-lo à nota, numa transação. A nota
          // (já travada acima, antes do recebimento) é conferida ANTES do estoque; com conta da F4, o recebimento usa a conta da
          // nota (nenhuma conta nova); sem conta, a conta nasce como no confirm e a nota passa a apontar para ela.
          if (receipt.source !== 'manual' || receipt.receivedFiscalDocumentId !== null) throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED');
          assertEnterable(note);
          await this.assertSameSupplier(tx, scope, receipt.supplierPartyId, note);
          // FIX-F6-RISCO b: a conta ainda não existe; na nota de 2027 em diante ela nasce pelo que a nota cobra (com CBS e IBS), não pelo custo.
          // FIX-REV-B M2: a nota já tem conta (tela fiscal): a parte cobrada também é gravada quando a conta e a nota dizem o mesmo valor; a devolução volta por ela.
          const due = note.payableDocumentId === null ? await this.deps.backend.payables.amountDue(tx, scope, note) : await this.deps.backend.payables.chargedByAccount(tx, scope, note);
          await receipts.confirmWithin(tx, ctx, receipt.id, { previewHash: confirm.previewHash, idempotencyKey: key, acceptedDivergenceIds: confirm.acceptedDivergenceIds },
            { linkNote: { id: note.id, payableDocumentId: note.payableDocumentId, ...(due ? { due: { cents: due.cents, issuedOn: note.issuedOn } } : {}) } });
          receipt = await receipts.backend.receipts.find(tx, scope, id, { lock: true });
          if (!receipt) throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
          confirmed = true;
        }
        if (receipt.status !== 'confirmado') throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', undefined, { status: receipt.status });
        if (receipt.source !== 'manual' || receipt.receivedFiscalDocumentId !== null) throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED');
        assertEnterable(note);
        await this.assertSameSupplier(tx, scope, receipt.supplierPartyId, note);

        if (receipt.payableDocumentId && note.payableDocumentId && receipt.payableDocumentId !== note.payableDocumentId) {
          throw new PurchasePayableError('PURCHASE_PAYABLE_DUPLICATE', undefined, { receiptPayableDocumentId: receipt.payableDocumentId, notePayableDocumentId: note.payableDocumentId });
        }
        // FIX-O10B: a entrada vinculo_recebimento ocupa a chave ANTES da conta (e depois das conferências) — o gatilho do banco
        // (20261213001500) deixa a nota ligada a um recebimento ganhar conta (não há mais recebimento em aberto para ela).
        const entryId = this.newId();
        await this.deps.backend.entries.insert(tx, scope, {
          id: entryId, kind: 'vinculo_recebimento', accessKey: note.accessKey, receivedFiscalDocumentId: note.id, receiptId: receipt.id, fiscalProductImportId: null,
          supplierPartyId: receipt.supplierPartyId, purchaseOrderId: receipt.purchaseOrderId, idempotencyKey: key, requestFingerprint: fingerprint, previewHash: null,
          createdBy: ctx.actorId,
        });
        /* a conta: uma por compra */
        let payableDocumentId: string | null;
        let createdPayable = false;
        if (receipt.payableDocumentId && note.payableDocumentId) {
          if (receipt.payableDocumentId !== note.payableDocumentId) {
            throw new PurchasePayableError('PURCHASE_PAYABLE_DUPLICATE', undefined, { receiptPayableDocumentId: receipt.payableDocumentId, notePayableDocumentId: note.payableDocumentId });
          }
          payableDocumentId = receipt.payableDocumentId;
        } else if (receipt.payableDocumentId) {
          payableDocumentId = receipt.payableDocumentId;
          if (!(await this.deps.backend.payables.notes.setPayable(tx, scope, note.id, payableDocumentId, ctx.actorId))) {
            throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
          }
        } else if (note.payableDocumentId) {
          payableDocumentId = note.payableDocumentId;
        } else {
          const order = receipt.purchaseOrderId ? await receipts.backend.purchases.orders.find(tx, scope, receipt.purchaseOrderId) : null;
          const ensured = await this.deps.backend.payables.ensurePayable(tx, ctx, {
            ...toView(receipt), receivedFiscalDocumentId: note.id, purchaseOrderNumber: order?.number ?? null,
            paymentTerms: order ? order.paymentTerms.installments.map((item) => ({ days: item.days, percentPpm: item.percentPpm })) : null,
          });
          payableDocumentId = ensured.payableDocumentId;
          createdPayable = ensured.created;
        }
        const version = receipt.version + 1;
        if (!(await receipts.backend.receipts.setReceivedDocument(tx, scope, receipt.id, { receivedFiscalDocumentId: note.id, payableDocumentId, version, by: ctx.actorId },
          receipt.version))) {
          throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
        }
        await ctx.audit({ scope, action: 'purchases.xml_entry.link', resource: 'purchase_xml_entries', recordId: entryId,
          summary: confirmed
            ? `Recebimento ${receipt.id} confirmado e ligado à nota recebida ${note.accessKey} (a mercadoria entrou pelo recebimento; uma conta por compra)`
            : `Nota recebida ${note.accessKey} ligada ao recebimento ${receipt.id} (sem nova entrada no estoque; uma conta por compra)`,
          after: { receivedFiscalDocumentId: note.id, accessKey: note.accessKey, receiptId: receipt.id, payableDocumentId, createdPayable, confirmed,
            receiptCostCents: receipt.totalCostCents, noteTotalCents: note.totalCents,
            // FIX-CUSTO-2027: na nota de 2027 em diante, o valor devido (com CBS e IBS), para comparar com a conta que o recebimento já tinha.
            ...(note.amountDue && note.amountDue.source !== 'vnf' ? { noteAmountDueCents: note.amountDue.cents, noteAmountDueSource: note.amountDue.source } : {}) } },
        receipts.backend.purchases.auditTransaction(tx));
        return {
          receipt: toView({ ...receipt, receivedFiscalDocumentId: note.id, payableDocumentId: receipt.payableDocumentId ?? payableDocumentId, version, updatedBy: ctx.actorId }),
          receivedDocumentId: note.id, payableDocumentId, replayed: false, confirmed,
        };
      });
    } catch (error) {
      if (error instanceof XmlEntryConflict) throw new PurchaseXmlError('PURCHASE_XML_ALREADY_ENTERED', undefined, { reason: 'corrida' });
      if (isConcurrencyFailure(error)) throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
      if (isOpenNotePayableDbError(error)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE');
      if (isNoteEnteredByXmlDbError(error)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED');
      throw error;
    }
  }

  /** Emitente da nota = documento do fornecedor do recebimento (senão 422 PURCHASE_XML_SUPPLIER_MISMATCH). */
  private async assertSameSupplier(tx: Tx, scope: PurchaseScope, supplierPartyId: string, note: PayableNote): Promise<void> {
    const supplierDocument = await this.deps.backend.entries.partyDocument(tx, scope, supplierPartyId);
    if ((supplierDocument ?? '').toUpperCase() !== note.emitterCnpj.toUpperCase()) {
      throw new PurchaseXmlError('PURCHASE_XML_SUPPLIER_MISMATCH', 'O emitente da nota é diferente do fornecedor do recebimento. Ligue a nota ao recebimento do mesmo fornecedor.',
        { emitterCnpj: note.emitterCnpj });
    }
  }

  /**
   * FIX-O10B (M-03): "a nota NÃO é destes recebimentos manuais" (é outra compra). Só quem aprova compras (`purchases.approve`,
   * conferido antes pela rota e aqui), com motivo (10 a 500 caracteres). Numa transação: a nota `FOR UPDATE` (a mesma trava do
   * vínculo, da F4 e da entrada por XML) → cada recebimento precisa ser visível para a pessoa (senão 404 igual ao inexistente) e
   * estar em aberto para esta nota (senão 422) → a decisão por par nota × recebimento (repetir o par não duplica) e a trilha
   * `purchases.receipt_note.dismiss`. Depois disso a nota entra por XML ou vira conta normalmente.
   */
  async dismiss(ctx: PurchaseActorContext, input: { receivedDocumentId: string; receiptIds: string[]; reason: string }): Promise<ReceiptNoteDismissResult> {
    this.assertAction(ctx, 'approve');
    if (!input || typeof input.receivedDocumentId !== 'string' || !UUID.test(input.receivedDocumentId)) throw invalid('Nota recebida: identificador inválido.');
    if (!Array.isArray(input.receiptIds) || input.receiptIds.length < 1 || input.receiptIds.length > 50 || input.receiptIds.some((id) => typeof id !== 'string' || !UUID.test(id))) {
      throw invalid('Recebimentos: de 1 a 50 identificadores.');
    }
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (reason.length < 10 || reason.length > 500) throw invalid('Motivo: de 10 a 500 caracteres (por que a nota é de outra compra).');
    const noteId = input.receivedDocumentId.toLowerCase();
    const receiptIds = [...new Set(input.receiptIds.map((id) => id.toLowerCase()))].sort();
    const receipts = this.deps.backend.receipts;
    const scope: PurchaseScope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    try {
      return await receipts.backend.transaction(scope, async (tx) => {
        const note = await this.deps.backend.payables.lockNote(tx, scope, noteId);
        // Em aberto agora, ou já marcado antes (repetir a decisão não é erro).
        const open = new Set([...(await this.deps.backend.openReceipts.openFor(tx, scope, note.id)).map((item) => item.id),
          ...await this.deps.backend.openReceipts.dismissedFor(tx, scope, note.id)]);
        for (const id of receiptIds) {
          const receipt = await receipts.backend.receipts.find(tx, scope, id);
          if (!receipt || !receipts.isVisible(ctx, receipt)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
          // FIX-O11A (caminho inverso): o recebimento manual ainda não confirmado (ou confirmado sem conta) que esta nota com conta
          // da F4 segura também pode ser marcado: depois disso ele confirma normalmente (com a conta dele).
          if (!open.has(id) && receipt.source === 'manual' && receipt.receivedFiscalDocumentId === null && receipt.status !== 'cancelado') {
            const reverse = await this.deps.backend.openReceipts.openNotesFor(tx, scope, { receiptId: id, supplierPartyId: receipt.supplierPartyId,
              at: receipt.confirmedAt ?? this.now().toISOString() });
            if (reverse.some((item) => item.id === note.id)) open.add(id);
          }
          // FIX-O13A (R2-M-01): o recebimento manual ainda em conferência que esta nota — já entrada por XML — segura também pode
          // ser marcado ("é outra compra"): depois disso ele confirma normalmente (com a conta e a entrada dele).
          if (!open.has(id) && receipt.source === 'manual' && receipt.receivedFiscalDocumentId === null && receipt.status === 'em_conferencia') {
            const entered = await this.deps.backend.openReceipts.enteredNotesFor(tx, scope, { receiptId: id, supplierPartyId: receipt.supplierPartyId,
              purchaseOrderId: receipt.purchaseOrderId, openedAt: receipt.createdAt, at: this.now().toISOString() });
            if (entered.some((item) => item.id === note.id)) open.add(id);
          }
          if (!open.has(id)) {
            throw new PurchasePayableError('PURCHASE_PAYABLE_INVALID',
              'Este recebimento não é um recebimento manual em aberto do fornecedor desta nota (já tem nota, não está confirmado ou é de outro fornecedor).', { receiptId: id });
          }
        }
        const dismissed: string[] = [];
        for (const id of receiptIds) {
          if (await this.deps.backend.openReceipts.dismiss(tx, scope, { noteId: note.id, receiptId: id, reason, createdBy: ctx.actorId })) dismissed.push(id);
        }
        if (dismissed.length > 0) {
          // JUNCAO-O11 (triagem O10, T4): o registro da trilha é a NOTA (recurso e id da nota recebida); os recebimentos vão no depois.
          await ctx.audit({ scope, action: 'purchases.receipt_note.dismiss', resource: 'fiscal_received_documents', recordId: note.id,
            summary: `Nota recebida ${note.accessKey} marcada como outra compra (não é de ${dismissed.length} recebimento(s) manual(is) em aberto)`,
            after: { receivedFiscalDocumentId: note.id, accessKey: note.accessKey, receiptIds: dismissed, reason } }, receipts.backend.purchases.auditTransaction(tx));
        }
        const remaining: string[] = [];
        for (const item of await this.deps.backend.openReceipts.openFor(tx, scope, note.id)) {
          const receipt = await receipts.backend.receipts.find(tx, scope, item.id);
          if (receipt && receipts.isVisible(ctx, receipt)) remaining.push(item.id);
        }
        return { receivedDocumentId: note.id, dismissedReceiptIds: dismissed, remainingOpenReceiptIds: remaining };
      });
    } catch (error) {
      if (isConcurrencyFailure(error)) throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
      throw error;
    }
  }

  /** A nota já tem entrada: o mesmo vínculo pela mesma chave de quem enviou → repete; senão → já entrou. */
  private replayOrRefuse(ctx: PurchaseReadContext, entry: XmlEntryRecord, receipt: ReceiptRecord, key: string, fingerprint: string): ReceiptNoteLinkResult {
    if (entry.kind === 'vinculo_recebimento' && entry.idempotencyKey === key && entry.createdBy === ctx.actorId) {
      if (entry.requestFingerprint !== fingerprint || entry.receiptId !== receipt.id) throw new PurchasePayableError('PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT');
      return { receipt: toView(receipt), receivedDocumentId: entry.receivedFiscalDocumentId ?? '', payableDocumentId: receipt.payableDocumentId, replayed: true };
    }
    const viaImport = entry.kind === 'importacao_produtos';
    throw new PurchaseXmlError('PURCHASE_XML_ALREADY_ENTERED', undefined, {
      enteredBy: entry.kind,
      reason: viaImport ? 'entrou pela importação de produtos' : entry.kind === 'vinculo_recebimento' ? 'ligada a um recebimento manual' : 'entrou por XML',
      ...(entry.receiptId === receipt.id ? { receiptId: receipt.id } : {}),
    });
  }
}
