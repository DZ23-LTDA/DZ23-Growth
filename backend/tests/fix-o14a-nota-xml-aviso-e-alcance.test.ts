import { describe, expect, it } from 'vitest';

import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { BUYER_APPROVER, P, accessWith } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { KEY_CX12, XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { ReceiptPayablePort } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * FIX-O14A (R3-B-01 e R3-B-05 da revisão independente 3 da F5-J3), em memória. O Postgres real está em
 * fix-o14a-compras.integration.test.ts. Dados SINTETICOS.
 *
 * R3-B-01 — a ordem que sobrou do M-03: a NF-e entra por XML ANTES e o recebimento manual é aberto e confirmado DEPOIS → a mesma
 * mercadoria e a mesma conta duas vezes, sem aviso. O confirm continua passando ("aberto depois é outra compra", decisão da
 * FIX-O13A), mas a PRÉVIA do recebimento manual aberto agora avisa (não bloqueia, fora do hash) as notas do mesmo fornecedor (mesmo
 * CNPJ, 90 dias) que já entraram por XML: `enteredNotesBefore` (só o que a pessoa alcança) e `hiddenEnteredNotesBefore`.
 *
 * R3-B-05 — o 409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED não entrega mais o id do recebimento (nem do pedido) da entrada por XML
 * fora do alcance de quem pede (unidade, "só os seus"): a nota segue listada, sem esses campos, e `hiddenEnteredNoteRefs` conta.
 */
async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number; details?: Record<string, unknown> };
  }
  throw new Error('esperava erro');
}

/** 24 copos (UN) a 5,00 = R$ 120,00, sem pedido: a mercadoria da nota cx12 (2 CX de 12). */
const copoLine = { orderLineId: null, productId: XP.productCopo, qtyMilli: 24_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0,
  ipiCents: 0, icmsStCents: 0 };
const DONO = accessWith([], { owner: true });

async function scenario() {
  const f = await payableFixture();
  // A porta do cenário é um objeto da memória: liga as conferências pela MESMA porta da C4 (como a junção faz no app.ts).
  const port = f.port as ReceiptPayablePort<unknown>;
  port.enteredNotes = (tx, scope, input) => f.effects.enteredNotes(tx, scope, input);
  port.enteredNotesBefore = (tx, scope, input) => f.effects.enteredNotesBefore(tx, scope, input);
  f.documents.update(XP.docCx, { issuedAt: '2027-03-08T12:00:00.000Z' });
  /** Recebimento manual em conferência (start → itens → prévia), aberto em `openedAt` (padrão: 10/03 15:00, DEPOIS da entrada por XML de 10/03 12:00). */
  async function inReview(input: { supplierPartyId?: string; openedAt?: string } = {}, who = f.ctx('almoxarife-1', STOCKKEEPER)) {
    const opener = new PurchaseReceiptService({ backend: f.backend, now: () => new Date(input.openedAt ?? '2027-03-10T15:00:00.000Z'), payable: f.port });
    const { receipt } = await opener.start(who, { purchaseOrderId: null, supplierPartyId: input.supplierPartyId ?? P.supplierA, locationId: P.location },
      `inicio-sintetico-${Math.random().toString(36).slice(2, 12)}`);
    await opener.setLines(who, receipt.id, [copoLine], receipt.version);
    const preview = await opener.preview(who, receipt.id);
    return { id: receipt.id, preview, previewAs: (other: ReturnType<typeof f.ctx>) => opener.preview(other, receipt.id) };
  }
  const confirm = (draft: Awaited<ReturnType<typeof inReview>>, who = f.ctx('comprador-1')) => f.receipts.confirm(who, draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: newKey('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });
  /** A entrada por XML da nota cx12 (10/03 12:00); `unit`: no depósito da unidade P.unit, por quem alcança a unidade. */
  async function xmlEntry(options: { unit?: boolean } = {}) {
    const who = f.ctx('comprador-1', BUYER_APPROVER, options.unit ? { businessUnitIds: [P.unit] } : {});
    const locationId = options.unit ? P.unitLocation : P.location;
    const choices = [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }];
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId, choices });
    return f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId, choices, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
  }
  return { ...f, inReview, confirm, xmlEntry };
}

describe('FIX-O14A R3-B-01: aviso na prévia do recebimento manual aberto DEPOIS da entrada por XML da nota do mesmo fornecedor', { timeout: 30_000 }, () => {
  it('a prévia traz a nota que já entrou por XML (com o recebimento dela, que a pessoa alcança); não bloqueia nem muda o hash', async () => {
    const f = await scenario();
    const entered = await f.xmlEntry();
    const draft = await f.inReview();
    expect(draft.preview.enteredNotesBefore).toEqual([{ id: XP.docCx, accessKey: KEY_CX12, issuedAt: '2027-03-08T12:00:00.000Z', enteredBy: 'entrada_xml',
      receiptId: entered.receipt.id, purchaseOrderId: null }]);
    expect(draft.preview.hiddenEnteredNotesBefore).toBe(0);
    // Só aviso: o confirm passa (decisão da FIX-O13A mantida) e a mercadoria entra (a pessoa decidiu seguir).
    const confirmed = await f.confirm(draft);
    expect(confirmed.receipt.status).toBe('confirmado');
  });

  it('sem aviso: recebimento aberto ANTES da entrada (esse o confirm recusa), outro fornecedor, nota fora dos 90 dias e o par marcado "outra compra"', async () => {
    const f = await scenario();
    const before = await f.inReview({ openedAt: '2027-03-09T12:00:00.000Z' });
    await f.xmlEntry();
    expect((await before.previewAs(f.ctx('almoxarife-1', STOCKKEEPER))).enteredNotesBefore).toEqual([]);
    expect(await errorOf(f.confirm(before))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' });
    expect((await f.inReview({ supplierPartyId: P.supplierB })).preview.enteredNotesBefore).toEqual([]);
    const later = await f.inReview();
    expect(later.preview.enteredNotesBefore).toHaveLength(1);
    // O par marcado como "outra compra" (a loja; a rota só aceita o recebimento que a nota segura) sai do aviso.
    await f.xmlBackend.openReceipts.dismiss(undefined, f.ctx('comprador-1').scope, { noteId: XP.docCx, receiptId: later.id, reason: 'Outra compra (teste SINTETICO).', createdBy: 'comprador-1' });
    expect((await later.previewAs(f.ctx('almoxarife-1', STOCKKEEPER))).enteredNotesBefore).toEqual([]);
    f.documents.update(XP.docCx, { issuedAt: '2026-11-01T12:00:00.000Z' });
    expect((await f.inReview()).preview.enteredNotesBefore).toEqual([]);
  });

  it('a entrada por XML em depósito de unidade fora do alcance aparece sem o recebimento dela e conta em hiddenEnteredNotesBefore; o dono vê', async () => {
    const f = await scenario();
    const entered = await f.xmlEntry({ unit: true });
    const draft = await f.inReview();
    expect(draft.preview.enteredNotesBefore).toEqual([{ id: XP.docCx, accessKey: KEY_CX12, issuedAt: '2027-03-08T12:00:00.000Z', enteredBy: 'entrada_xml',
      purchaseOrderId: null }]);
    expect(draft.preview.hiddenEnteredNotesBefore).toBe(1);
    const owner = await draft.previewAs(f.ctx('dono-1', DONO));
    expect(owner.enteredNotesBefore).toEqual([expect.objectContaining({ id: XP.docCx, receiptId: entered.receipt.id })]);
    expect(owner.hiddenEnteredNotesBefore).toBe(0);
  });

  it('sem a porta do aviso (composição sem a C4) a prévia não traz o campo; o recebimento de origem xml nunca avisa', async () => {
    const f = await scenario();
    const entered = await f.xmlEntry();
    const bare = new PurchaseReceiptService({ backend: f.backend, now: () => new Date('2027-03-10T15:00:00.000Z') });
    const who = f.ctx('almoxarife-1', STOCKKEEPER);
    const { receipt } = await bare.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('inicio'));
    await bare.setLines(who, receipt.id, [copoLine], receipt.version);
    expect('enteredNotesBefore' in await bare.preview(who, receipt.id)).toBe(false);
    expect('enteredNotesBefore' in await f.receipts.preview(f.ctx('comprador-1'), entered.receipt.id)).toBe(false);
  });
});

describe('FIX-O14A R3-B-05: o 409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED só entrega o que a pessoa alcança', { timeout: 30_000 }, () => {
  it('nota entrada por XML em depósito de outra unidade: o 409 lista a nota SEM o recebimento dela e conta; o dono recebe o id', async () => {
    const f = await scenario();
    const draft = await f.inReview({ openedAt: '2027-03-09T12:00:00.000Z' });
    const entered = await f.xmlEntry({ unit: true });
    const refused = await errorOf(f.confirm(draft, f.ctx('comprador-2')));
    expect(refused).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409,
      details: { receiptId: draft.id, hiddenEnteredNoteRefs: 1, enteredNotes: [{ id: XP.docCx, accessKey: KEY_CX12, enteredBy: 'entrada_xml', purchaseOrderId: null }] } });
    const note = (refused.details?.enteredNotes as Array<Record<string, unknown>>)[0]!;
    expect('receiptId' in note).toBe(false);
    expect(JSON.stringify(refused.details)).not.toContain(entered.receipt.id);

    const owner = await errorOf(f.confirm(draft, f.ctx('dono-1', DONO)));
    expect(owner).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', details: { hiddenEnteredNoteRefs: 0,
      enteredNotes: [expect.objectContaining({ id: XP.docCx, receiptId: entered.receipt.id, purchaseOrderId: null })] } });
  });

  it('a entrada que a pessoa alcança continua com o recebimento no 409 (comportamento da FIX-O13A)', async () => {
    const f = await scenario();
    const draft = await f.inReview({ openedAt: '2027-03-09T12:00:00.000Z' });
    const entered = await f.xmlEntry();
    expect(await errorOf(f.confirm(draft))).toMatchObject({ details: { hiddenEnteredNoteRefs: 0,
      enteredNotes: [expect.objectContaining({ id: XP.docCx, receiptId: entered.receipt.id, purchaseOrderId: null })] } });
  });
});
