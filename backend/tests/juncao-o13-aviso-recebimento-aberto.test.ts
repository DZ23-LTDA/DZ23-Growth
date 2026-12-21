import { describe, expect, it } from 'vitest';

import { InMemoryOpenManualReceiptStore } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { OWN_ONLY_BUYER, P } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { ReceiptPayablePort, ReceiptRecord } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * JUNCAO-O13 (sugestão (b) da R2-M-01, revisão independente 2 da F5-J3), em memória: a prévia da entrada por XML AVISA os
 * recebimentos manuais ainda abertos (rascunho ou em conferência, sem nota) do fornecedor emitente — se a nota entrar agora, o
 * confirm deles recusa (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED, FIX-O13A). Só aviso: fora do previewHash e não recusa a
 * entrada. Mesma regra lida do lado da nota: mesmo fornecedor (documento do emitente), 90 dias, par nota × recebimento não
 * dispensado, e com pedido nos dois não segura. Só os recebimentos que a pessoa vê; os outros só contam. O Postgres está em
 * fix-o13a-nota-xml-antes-do-recebimento.integration.test.ts. Dados SINTETICOS.
 */

const copoLine = { orderLineId: null, productId: XP.productCopo, qtyMilli: 24_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0,
  ipiCents: 0, icmsStCents: 0 };
const choices = [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }];

async function scenario() {
  const f = await payableFixture();
  (f.port as ReceiptPayablePort<unknown>).enteredNotes = (tx, scope, input) => f.effects.enteredNotes(tx, scope, input);
  f.documents.update(XP.docCx, { issuedAt: '2027-03-08T12:00:00.000Z' });
  /** Recebimento manual (o almoxarife): `lines` false → fica em rascunho; true → em conferência. */
  async function manual(input: { supplierPartyId?: string; lines?: boolean } = {}, who = f.ctx('almoxarife-1', STOCKKEEPER)) {
    const opener = new PurchaseReceiptService({ backend: f.backend, now: () => new Date('2027-03-09T12:00:00.000Z'), payable: f.port });
    const { receipt } = await opener.start(who, { purchaseOrderId: null, supplierPartyId: input.supplierPartyId ?? P.supplierA, locationId: P.location },
      `inicio-sintetico-${Math.random().toString(36).slice(2, 12)}`);
    if (input.lines !== false) await opener.setLines(who, receipt.id, [copoLine], receipt.version);
    return receipt.id;
  }
  const preview = (who = f.ctx('comprador-1')) => f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices });
  return { ...f, manual, preview };
}

describe('JUNCAO-O13: a prévia da entrada por XML avisa o recebimento manual aberto do fornecedor', { timeout: 30_000 }, () => {
  it('sem recebimento manual aberto: lista vazia e nada escondido', async () => {
    const f = await scenario();
    expect(await f.preview()).toMatchObject({ manualReceiptsInReview: [], hiddenManualReceiptsInReview: 0 });
  });

  it('em conferência e em rascunho do mesmo fornecedor aparecem (mais antigos primeiro); o previewHash não muda e a entrada continua possível', async () => {
    const f = await scenario();
    const before = await f.preview();
    const review = await f.manual();
    const draft = await f.manual({ lines: false });
    const after = await f.preview();
    expect(after.manualReceiptsInReview.map((item) => [item.id, item.status, item.purchaseOrderId])).toEqual(
      [[review, 'em_conferencia', null], [draft, 'rascunho', null]].sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
    expect(after.hiddenManualReceiptsInReview).toBe(0);
    expect(after.previewHash).toBe(before.previewHash);
    const done = await f.xmlEntries.confirm(f.ctx('comprador-1'), { receivedDocumentId: XP.docCx, locationId: P.location, choices, previewHash: after.previewHash,
      idempotencyKey: newKey('xml') });
    expect(done.replayed).toBe(false);
  });

  it('não aparecem: outro fornecedor e nota fora da janela de 90 dias (dentro da janela, volta)', async () => {
    const f = await scenario();
    await f.manual({ supplierPartyId: P.supplierB });
    expect((await f.preview()).manualReceiptsInReview).toEqual([]);
    const mine = await f.manual();
    expect((await f.preview()).manualReceiptsInReview.map((item) => item.id)).toEqual([mine]);
    f.documents.update(XP.docCx, { issuedAt: '2026-11-01T12:00:00.000Z' });
    expect((await f.preview()).manualReceiptsInReview).toEqual([]);
    f.documents.update(XP.docCx, { issuedAt: '2027-03-08T12:00:00.000Z' });
    expect((await f.preview()).manualReceiptsInReview.map((item) => item.id)).toEqual([mine]);
  });

  it('quem só vê os próprios recebimentos recebe a contagem dos outros, sem a lista', async () => {
    const f = await scenario();
    await f.manual();
    const own = await f.preview(f.ctx('comprador-2', OWN_ONLY_BUYER));
    expect(own).toMatchObject({ manualReceiptsInReview: [], hiddenManualReceiptsInReview: 1 });
  });
});

describe('JUNCAO-O13: regra do aviso na memória (InMemoryOpenManualReceiptStore.inReviewFor)', () => {
  const scope = { tenantId: 't-sintetico', companyId: 'c-sintetico' };
  const receipt = (id: string, patch: Partial<ReceiptRecord>) => ({ id, source: 'manual', status: 'em_conferencia', supplierPartyId: 'fornecedor', purchaseOrderId: null,
    receivedFiscalDocumentId: null, createdAt: '2027-03-09T12:00:00.000Z', ...patch }) as ReceiptRecord;
  const store = (receipts: ReceiptRecord[]) => new InMemoryOpenManualReceiptStore({
    receipts: () => receipts,
    partyDocument: async (_scope, partyId) => (partyId === 'fornecedor' ? '11222333000181' : '99888777000166'),
    note: async () => ({ emitterCnpj: '11222333000181', issuedAt: '2027-03-08T12:00:00.000Z', entered: false }),
  });
  const at = '2027-03-10T12:00:00.000Z';

  it('com pedido na entrada E no recebimento não avisa; com pedido só num dos dois, avisa; confirmado, cancelado, de xml ou já com nota não avisam', async () => {
    const all = [
      receipt('r1', {}), receipt('r2', { purchaseOrderId: 'pedido' }), receipt('r3', { status: 'confirmado' }), receipt('r4', { status: 'cancelado' }),
      receipt('r5', { source: 'xml' }), receipt('r6', { receivedFiscalDocumentId: 'nota' }), receipt('r7', { status: 'rascunho', createdAt: '2027-03-01T12:00:00.000Z' }),
      receipt('r8', { supplierPartyId: 'outro' }),
    ];
    expect((await store(all).inReviewFor(undefined, scope, { noteId: 'n', purchaseOrderId: null, at })).map((item) => item.id)).toEqual(['r7', 'r1', 'r2']);
    expect((await store(all).inReviewFor(undefined, scope, { noteId: 'n', purchaseOrderId: 'pedido-da-entrada', at })).map((item) => item.id)).toEqual(['r7', 'r1']);
    expect(await store(all).inReviewFor(undefined, scope, { noteId: 'n', purchaseOrderId: null, at: 'data-invalida' })).toEqual([]);
    expect(await store(all).inReviewFor(undefined, scope, { noteId: 'n', purchaseOrderId: null, at: '2027-07-01T12:00:00.000Z' })).toEqual([]);
  });
});
