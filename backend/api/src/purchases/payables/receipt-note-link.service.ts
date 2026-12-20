import { randomUUID } from 'node:crypto';

import { decideAccess } from '../../access-control/access-policy.js';
import { AccessDeniedError, accessDeniedMessage } from '../../access-control/require-access.js';
import { generatesFinancialEffect } from '../../fiscal/issuance/financial-effects.js';
import { purchaseFingerprint } from '../purchase-fingerprint.js';
import { isConcurrencyFailure } from '../purchases.errors.js';
import { PurchaseReceiptError } from '../receipts/receipt.errors.js';
import { PurchaseXmlError } from '../xml-entry/xml-entry.errors.js';
import { XmlEntryConflict } from '../xml-entry/xml-entry.repository.js';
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
 * recebimento) → o recebimento `FOR UPDATE` → conferências → a conta:
 *   recebimento com conta e nota sem → a nota passa a apontar a conta do recebimento (`compra`): a F4 vê "já virou conta";
 *   nota com conta e recebimento sem → o recebimento passa a apontar a conta da nota;
 *   nenhum dos dois com conta → nasce a conta da NOTA (`nota_recebida`, pela porta da C4) e os dois apontam para ela;
 *   os dois com contas DIFERENTES → 409 PURCHASE_PAYABLE_DUPLICATE (uma conta por compra: cancelar uma no Financeiro).
 * Regras da nota (as da C3): homologação → 409 PURCHASE_XML_HOMOLOGATION; cancelada, denegada, recusada ou que não é NF-e →
 * 409 PURCHASE_XML_NOT_ENTERABLE; já entrou (XML, importação F2-I2 ou outro vínculo) → 409 PURCHASE_XML_ALREADY_ENTERED;
 * emitente ≠ fornecedor do recebimento → 422 PURCHASE_XML_SUPPLIER_MISMATCH. Recebimento fora do alcance → 404 igual ao
 * inexistente. Mesma chave e mesmo corpo → o mesmo resultado (`replayed`); outra nota com a mesma chave → 409.
 * Acesso: `purchases.edit` (ligar a nota é conferir o recebimento; A1). Trilha `purchases.xml_entry.link`.
 */
export interface ReceiptNoteLinkResult {
  receipt: Receipt;
  receivedDocumentId: string;
  payableDocumentId: string | null;
  replayed: boolean;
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

  constructor(private readonly deps: { backend: ReceiptNoteLinkBackend<Tx>; newId?: () => string }) {
    this.newId = deps.newId ?? (() => randomUUID());
  }

  private assertAction(ctx: PurchaseReadContext, action: AccessAction, ownerId?: string): void {
    const decision = decideAccess(ctx.actorId, ctx.access, { resource: 'purchases', action, ...(ownerId ? { record: { ownerId } } : {}) });
    if (!decision.allowed) throw new AccessDeniedError(decision.code, accessDeniedMessage(decision.code, { resource: 'purchases', action }));
  }

  async link(ctx: PurchaseActorContext, receiptId: string, input: { receivedDocumentId: string; idempotencyKey: string }): Promise<ReceiptNoteLinkResult> {
    this.assertAction(ctx, 'edit');
    if (typeof receiptId !== 'string' || !UUID.test(receiptId)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
    if (!input || typeof input.receivedDocumentId !== 'string' || !UUID.test(input.receivedDocumentId)) throw invalid('Nota recebida: identificador inválido.');
    const key = typeof input.idempotencyKey === 'string' ? input.idempotencyKey.trim() : '';
    if (key.length < 16 || key.length > 128) throw invalid('Chave de envio (idempotencyKey): de 16 a 128 caracteres.');
    const id = receiptId.toLowerCase();
    const noteId = input.receivedDocumentId.toLowerCase();
    const fingerprint = purchaseFingerprint({ kind: 'purchase-receipt-note-link:v1', receiptId: id, receivedDocumentId: noteId });
    const receipts = this.deps.backend.receipts;
    const scope: PurchaseScope = { tenantId: ctx.scope.tenantId, companyId: ctx.scope.companyId };
    try {
      return await receipts.backend.transaction(scope, async (tx) => {
        /* a nota (a mesma trava da F4 e da entrada por XML), depois o recebimento */
        const note = await this.deps.backend.payables.lockNote(tx, scope, noteId);
        const receipt = await receipts.backend.receipts.find(tx, scope, id, { lock: true });
        if (!receipt || !receipts.isVisible(ctx, receipt)) throw new PurchaseReceiptError('PURCHASE_RECEIPT_NOT_FOUND');
        this.assertAction(ctx, 'edit', receipt.createdBy);
        const entry = await this.deps.backend.entries.findByAccessKey(tx, scope, note.accessKey);
        if (entry) return this.replayOrRefuse(ctx, entry, receipt, key, fingerprint);
        if (receipt.status !== 'confirmado') throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', undefined, { status: receipt.status });
        if (receipt.source !== 'manual' || receipt.receivedFiscalDocumentId !== null) throw new PurchasePayableError('PURCHASE_PAYABLE_RECEIPT_ALREADY_LINKED');
        assertEnterable(note);
        const supplierDocument = await this.deps.backend.entries.partyDocument(tx, scope, receipt.supplierPartyId);
        if ((supplierDocument ?? '').toUpperCase() !== note.emitterCnpj.toUpperCase()) {
          throw new PurchaseXmlError('PURCHASE_XML_SUPPLIER_MISMATCH', 'O emitente da nota é diferente do fornecedor do recebimento. Ligue a nota ao recebimento do mesmo fornecedor.',
            { emitterCnpj: note.emitterCnpj });
        }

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
          summary: `Nota recebida ${note.accessKey} ligada ao recebimento ${receipt.id} (sem nova entrada no estoque; uma conta por compra)`,
          after: { receivedFiscalDocumentId: note.id, accessKey: note.accessKey, receiptId: receipt.id, payableDocumentId, createdPayable,
            receiptCostCents: receipt.totalCostCents, noteTotalCents: note.totalCents } }, receipts.backend.purchases.auditTransaction(tx));
        return {
          receipt: toView({ ...receipt, receivedFiscalDocumentId: note.id, payableDocumentId: receipt.payableDocumentId ?? payableDocumentId, version, updatedBy: ctx.actorId }),
          receivedDocumentId: note.id, payableDocumentId, replayed: false,
        };
      });
    } catch (error) {
      if (error instanceof XmlEntryConflict) throw new PurchaseXmlError('PURCHASE_XML_ALREADY_ENTERED', undefined, { reason: 'corrida' });
      if (isConcurrencyFailure(error)) throw new PurchasePayableError('PURCHASE_PAYABLE_CONCURRENT_UPDATE');
      throw error;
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
          await ctx.audit({ scope, action: 'purchases.receipt_note.dismiss', resource: 'purchase_receipts', recordId: note.id,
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
