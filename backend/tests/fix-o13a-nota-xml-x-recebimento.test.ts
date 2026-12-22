import { describe, expect, it } from 'vitest';

import { InMemoryOpenManualReceiptStore, isNoteEnteredByXmlDbError } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { OWN_ONLY_BUYER, P, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { EMITTER_CNPJ, KEY_HOMOLOGACAO, XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { ReceiptPayablePort } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * FIX-O13A (R2-M-01 e R2-B-02 da revisão independente 2 da F5-J3), em memória. O Postgres real (gatilho da 20261213001900, corrida
 * e o dobro de estoque e conta reproduzido) está em fix-o13a-nota-xml-antes-do-recebimento.integration.test.ts. Dados SINTETICOS.
 *
 * R2-M-01 — o caminho que sobrou do M-03: o recebimento manual SEM pedido ainda em conferência, a nota do mesmo fornecedor entra
 * por XML (estoque + conta da nota) e DEPOIS o recebimento é confirmado → antes: estoque e conta em dobro. Agora o confirm recusa
 * (409 PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED) apontando a nota; a saída é cancelar o recebimento ou, se for outra compra, "é outra
 * compra" (purchases.approve). Mesma regra dos outros caminhos (R-O10B-1): mesmo fornecedor (documento do emitente), 90 dias,
 * par nota × recebimento não dispensado, e a entrada por XML feita DEPOIS de o recebimento manual ser aberto (o recebimento aberto
 * depois da entrada é outra compra: a nota já tinha entrado e não segura). Pedido: quando o recebimento E a entrada por XML têm pedido, a conferência do pedido no
 * confirm (T6) já segura o que passa do pedido — a regra olha só quando um dos dois está sem pedido.
 *
 * R2-B-02 — "confirmar e ligar" com divergência aceita por quem não pode aprovar: o 403 vem logo depois de carregar o recebimento,
 * antes de qualquer erro de estado da nota (FIX-F5-O3, a mesma regra do confirm normal).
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

async function scenario() {
  const f = await payableFixture();
  // A porta do cenário é um objeto da memória: liga a conferência nova pela MESMA porta da C4 (como a junção faz no app.ts).
  (f.port as ReceiptPayablePort<unknown>).enteredNotes = (tx, scope, input) => f.effects.enteredNotes(tx, scope, input);
  f.documents.update(XP.docCx, { issuedAt: '2027-03-08T12:00:00.000Z' });
  /** Recebimento manual em conferência (start → itens → prévia), ainda sem confirmar; aberto em 09/03 (antes da entrada por XML de 10/03). */
  async function inReview(input: { supplierPartyId?: string; openedAt?: string } = {}, who = f.ctx('almoxarife-1', STOCKKEEPER)) {
    const opener = new PurchaseReceiptService({ backend: f.backend, now: () => new Date(input.openedAt ?? '2027-03-09T12:00:00.000Z'), payable: f.port });
    const { receipt } = await opener.start(who, { purchaseOrderId: null, supplierPartyId: input.supplierPartyId ?? P.supplierA, locationId: P.location },
      `inicio-sintetico-${Math.random().toString(36).slice(2, 12)}`);
    await opener.setLines(who, receipt.id, [copoLine], receipt.version);
    const preview = await opener.preview(who, receipt.id);
    return { id: receipt.id, preview };
  }
  const confirm = (draft: Awaited<ReturnType<typeof inReview>>, who = f.ctx('comprador-1')) => f.receipts.confirm(who, draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: newKey('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });
  /** "Compras → Notas para dar entrada": a entrada por XML da nota cx12. */
  async function xmlEntry() {
    const who = f.ctx('comprador-1');
    const choices = [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }];
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices });
    return f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
  }
  return { ...f, inReview, confirm, xmlEntry };
}

describe('FIX-O13A R2-M-01: nota que entrou por XML ANTES do confirm do recebimento manual em conferência', { timeout: 30_000 }, () => {
  it('o confirm recusa (409) apontando a nota que entrou por XML; nada entra de novo no estoque e nenhuma conta nasce', async () => {
    const f = await scenario();
    const draft = await f.inReview();
    await f.xmlEntry();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const refused = await errorOf(f.confirm(draft));
    expect(refused).toMatchObject({
      code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409,
      details: { receiptId: draft.id, enteredNotes: [expect.objectContaining({ id: XP.docCx, enteredBy: 'entrada_xml' })],
        dismissPath: '/api/purchases/receipt-note-dismissals', cancelPath: `/api/purchases/receipts/${draft.id}/cancel` },
    });
    expect(refused.details?.enteredNotes).toHaveLength(1);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(await f.documentsOf('compra', draft.id)).toEqual([]);
    expect(await f.receipts.get(f.ctx('comprador-1'), draft.id)).toMatchObject({ status: 'em_conferencia', payableDocumentId: null });
  });

  it('"é outra compra": o almoxarife não pode (403); quem aprova grava (com motivo e trilha) e então o confirm passa com a conta DELE', async () => {
    const f = await scenario();
    const draft = await f.inReview();
    await f.xmlEntry();
    const input = { receivedDocumentId: XP.docCx, receiptIds: [draft.id], reason: 'A nota é da compra da semana passada; este recebimento é outra compra.' };
    expect(await errorOf(f.link.dismiss(f.ctx('almoxarife-1', STOCKKEEPER), input))).toMatchObject({ statusCode: 403 });
    expect(await f.link.dismiss(f.ctx('comprador-1'), input)).toMatchObject({ receivedDocumentId: XP.docCx, dismissedReceiptIds: [draft.id] });
    expect(f.events.filter((event) => event.action === 'purchases.receipt_note.dismiss')).toHaveLength(1);
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const confirmed = await f.confirm(draft);
    expect(confirmed.receipt.status).toBe('confirmado');
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore + 1);
    expect(await f.documentsOf('compra', draft.id)).toHaveLength(1);
  });

  // JUNÇÃO O14 (T-O13-03): o título agora diz só o que o corpo prova; o vínculo tem o `it` próprio abaixo e o recebimento
  // cancelado ganhou o seu (a saída cancelPath do 409).
  it('não seguram: outro fornecedor e nota fora da janela de 90 dias (dentro da janela, a mesma nota segura)', async () => {
    const f = await scenario();
    await f.xmlEntry();
    await expect(f.confirm(await f.inReview({ supplierPartyId: P.supplierB }))).resolves.toMatchObject({ replayed: false });
    // O cenário confirma em 2027-03-10: nota emitida em 2026-11-01 está a mais de 90 dias.
    f.documents.update(XP.docCx, { issuedAt: '2026-11-01T12:00:00.000Z' });
    await expect(f.confirm(await f.inReview())).resolves.toMatchObject({ replayed: false });
    f.documents.update(XP.docCx, { issuedAt: '2027-03-01T12:00:00.000Z' });
    expect(await errorOf(f.confirm(await f.inReview()))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' });
  });

  it('recebimento cancelado (a saída cancelPath do 409): cancela com a nota já entrada, não confirma mais (estado, não a nota) e nada entra nem nasce conta', async () => {
    // A entrada por XML não tem "cancelado": o recebimento de origem xml nasce confirmado e só se corrige pela devolução de compra.
    // O cancelado da regra é o recebimento MANUAL: é a saída que o 409 aponta quando a mercadoria já entrou pela nota.
    const f = await scenario();
    const draft = await f.inReview();
    await f.xmlEntry();
    expect(await errorOf(f.confirm(draft))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', details: { cancelPath: `/api/purchases/receipts/${draft.id}/cancel` } });
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    expect(await f.receipts.cancel(f.ctx('comprador-1'), draft.id, 'A mercadoria já entrou pela nota (teste SINTETICO).')).toMatchObject({ status: 'cancelado' });
    const again = await errorOf(f.confirm(draft));
    expect(again).toMatchObject({ code: 'PURCHASE_RECEIPT_STATUS_INVALID', statusCode: 409 });
    expect(again.details?.enteredNotes).toBeUndefined();
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(await f.documentsOf('compra', draft.id)).toEqual([]);
  });

  it('recebimento manual aberto DEPOIS da entrada por XML é outra compra: a nota já tinha entrado e não segura o confirm', async () => {
    const f = await scenario();
    await f.xmlEntry();
    const later = await f.inReview({ openedAt: '2027-03-10T15:00:00.000Z' });
    await expect(f.confirm(later)).resolves.toMatchObject({ replayed: false });
    expect(await f.documentsOf('compra', later.id)).toHaveLength(1);
  });

  it('a nota que entrou por vínculo (a mercadoria entrou pelo recebimento manual, não pelo XML) não segura outro recebimento', async () => {
    const f = await scenario();
    const first = await f.inReview();
    await f.link.link(f.ctx('comprador-1'), first.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('confirma-e-liga'),
      confirm: { previewHash: first.preview.previewHash, acceptedDivergenceIds: first.preview.pendingDivergenceIds } });
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([expect.objectContaining({ kind: 'vinculo_recebimento' })]);
    await expect(f.confirm(await f.inReview())).resolves.toMatchObject({ replayed: false });
  });

  it('"confirmar e ligar" a OUTRA nota também recusa enquanto a nota que entrou por XML segura o recebimento', async () => {
    const f = await scenario();
    const draft = await f.inReview();
    await f.xmlEntry();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED', statusCode: 409 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
  });

  it('a recusa do gatilho do banco (20261213001900) é reconhecida em qualquer nível da causa', () => {
    expect(isNoteEnteredByXmlDbError({ message: 'Failed query', cause: { code: '23514', message: 'PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED' } })).toBe(true);
    expect(isNoteEnteredByXmlDbError({ code: '23514', message: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' })).toBe(false);
  });
});

describe('FIX-O13A: a regra da loja (memória) — pedido, janela, fornecedor e "outra compra"', () => {
  const scope = PURCHASE_SCOPE;
  const NOTE = 'e1300000-0000-4000-8000-000000000001';
  const RECEIPT = 'e1300000-0000-4000-8000-0000000000a1';
  const ORDER = 'e1300000-0000-4000-8000-0000000000d1';
  const OTHER_ORDER = 'e1300000-0000-4000-8000-0000000000d2';
  const store = (entryOrder: string | null) => new InMemoryOpenManualReceiptStore({
    receipts: () => [],
    partyDocument: async (_scope, partyId) => (partyId === P.supplierA ? EMITTER_CNPJ : '11222333000181'),
    note: async () => null,
    enteredNotes: async () => [{ id: NOTE, accessKey: KEY_HOMOLOGACAO, emitterCnpj: EMITTER_CNPJ, issuedAt: '2027-03-08T12:00:00.000Z', totalCents: 12_000,
      receiptId: 'e1300000-0000-4000-8000-0000000000b9', purchaseOrderId: entryOrder, enteredAt: '2027-03-10T12:00:00.000Z' }],
    now: () => new Date('2027-03-10T12:00:00.000Z'),
  });
  const at = '2027-03-10T12:00:00.000Z';
  const openedAt = '2027-03-09T12:00:00.000Z';

  it('pedido: segura quando um dos dois está sem pedido; com pedido nos dois (o mesmo ou outro), a conferência do pedido decide', async () => {
    const ids = async (receiptOrder: string | null, entryOrder: string | null) =>
      (await store(entryOrder).enteredNotesFor(undefined, scope, { receiptId: RECEIPT, supplierPartyId: P.supplierA, purchaseOrderId: receiptOrder, openedAt, at })).map((note) => note.id);
    expect(await ids(null, null)).toEqual([NOTE]);
    expect(await ids(null, ORDER)).toEqual([NOTE]);
    expect(await ids(ORDER, null)).toEqual([NOTE]);
    expect(await ids(ORDER, ORDER)).toEqual([]);
    expect(await ids(ORDER, OTHER_ORDER)).toEqual([]);
  });

  it('outro fornecedor, fora da janela, recebimento aberto depois (ou junto) da entrada e o par dispensado não aparecem', async () => {
    const memory = store(null);
    for (const after of ['2027-03-10T12:00:00.000Z', '2027-03-10T12:00:00.001Z']) {
      expect(await memory.enteredNotesFor(undefined, scope, { receiptId: RECEIPT, supplierPartyId: P.supplierA, purchaseOrderId: null, openedAt: after, at }), after).toEqual([]);
    }
    expect(await memory.enteredNotesFor(undefined, scope, { receiptId: RECEIPT, supplierPartyId: P.supplierB, purchaseOrderId: null, openedAt, at })).toEqual([]);
    expect(await memory.enteredNotesFor(undefined, scope, { receiptId: RECEIPT, supplierPartyId: P.supplierA, purchaseOrderId: null, openedAt, at: '2027-06-30T12:00:00.000Z' })).toEqual([]);
    await memory.dismiss(undefined, scope, { noteId: NOTE, receiptId: RECEIPT, reason: 'Outra compra (teste SINTETICO).', createdBy: 'aprovador-1' });
    expect(await memory.enteredNotesFor(undefined, scope, { receiptId: RECEIPT, supplierPartyId: P.supplierA, purchaseOrderId: null, openedAt, at })).toEqual([]);
  });
});

describe('FIX-O13A R2-B-02: "confirmar e ligar" — o 403 de aceitar divergência vem logo depois de carregar', { timeout: 30_000 }, () => {
  it('quem não aprova manda divergência aceita no vínculo com nota de homologação → 403 (antes: 409 PURCHASE_XML_HOMOLOGATION); sem aceite, o 409 continua', async () => {
    const f = await scenario();
    f.notes.add(PURCHASE_SCOPE, { id: XP.docHomolog, accessKey: KEY_HOMOLOGACAO, model: 'nfe', environment: 'homologacao', status: 'autorizada',
      manifestationStatus: 'ciencia', emitterCnpj: EMITTER_CNPJ, emitterName: 'Fornecedor SINTETICO Ltda', totalCents: 12_000, issuedOn: '2027-03-08', payableDocumentId: null });
    const keeper = f.ctx('almoxarife-1', STOCKKEEPER);
    const draft = await f.inReview({}, keeper);
    expect(draft.preview.pendingDivergenceIds.length).toBeGreaterThan(0);
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    expect(await errorOf(f.link.link(keeper, draft.id, { receivedDocumentId: XP.docHomolog, idempotencyKey: newKey('liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } }))).toMatchObject({ statusCode: 403 });
    expect(await errorOf(f.link.link(keeper, draft.id, { receivedDocumentId: XP.docHomolog, idempotencyKey: newKey('liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: [] } }))).toMatchObject({ code: 'PURCHASE_XML_HOMOLOGATION', statusCode: 409 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([]);
  });

  it('recebimento fora do alcance continua 404 (igual ao inexistente) antes do 403', async () => {
    const f = await scenario();
    const draft = await f.inReview({}, f.ctx('comprador-2'));
    expect(await errorOf(f.link.link(f.ctx('almoxarife-1', OWN_ONLY_BUYER), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } }))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND' });
  });
});
