import { afterEach, describe, expect, it, vi } from 'vitest';

import { isOpenNotePayableDbError } from '../api/src/purchases/payables/index.js';
import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER_APPROVER, P, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { AuditSink } from '../api/src/audit-trail/index.js';

/*
 * FIX-O11A (REQ-F5-011, caminho INVERSO do M-03 da revisão F5-J3): a conta a pagar da nota foi lançada pela tela da F4 ANTES
 * de a mercadoria ser recebida à mão (recebimento manual sem nota). Antes, confirmar o recebimento manual do mesmo fornecedor
 * criava a SEGUNDA conta (origem `compra`) e só o vínculo, depois, recusava (409 PURCHASE_PAYABLE_DUPLICATE). Agora:
 *   - o confirm recusa (409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE) apontando a nota e a conta; nada entra no estoque, nenhuma conta;
 *   - o caminho certo: "confirmar e ligar" (receipt-note-links com `confirm`) — a mercadoria entra, o recebimento usa a conta da
 *     nota, uma conta só;
 *   - "é outra compra" (purchases.approve, com motivo, a mesma rota e trilha do FIX-O10B) e então o confirm normal;
 *   - outro fornecedor, fora da janela de 90 dias ou nota que já tem entrada não seguram.
 * Memória; o Postgres real (trava, gatilho, ciclo da migração) está em f5-o11a-conta-inversa.integration.test.ts. Dados SINTETICOS.
 */
async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number };
  }
  throw new Error('esperava erro');
}

/** 10 copos (UN) a 10,00 = R$ 100,00, sem pedido (a mercadoria da nota cx12, cuja conta a F4 já lançou). */
const copoLine = { orderLineId: null, productId: XP.productCopo, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 1000, discountCents: 0,
  ipiCents: 0, icmsStCents: 0 };
/** A conta que a tela da F4 lançou para a nota cx12 (origem nota_recebida). */
const F4_PAYABLE = 'f0000000-0000-4000-8000-0000000000f4';

async function fixtureWithF4Payable() {
  const f = await payableFixture();
  // A F4 lança a conta da nota (a mesma gravação da tela de notas recebidas: a nota passa a apontar a conta).
  expect(await f.notes.setPayable(undefined, PURCHASE_SCOPE, XP.docCx, F4_PAYABLE)).toBe(true);
  /** Recebimento manual em conferência (start → itens → prévia), ainda sem confirmar. */
  async function inReview(input: { supplierPartyId?: string } = {}, who = f.ctx('comprador-1')) {
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: input.supplierPartyId ?? P.supplierA, locationId: P.location },
      `inicio-sintetico-${Math.random().toString(36).slice(2, 12)}`);
    await f.receipts.setLines(who, receipt.id, [copoLine], receipt.version);
    const preview = await f.receipts.preview(who, receipt.id);
    return { id: receipt.id, preview };
  }
  const confirm = (draft: Awaited<ReturnType<typeof inReview>>, who = f.ctx('comprador-1')) => f.receipts.confirm(who, draft.id, {
    previewHash: draft.preview.previewHash, idempotencyKey: newKey('confirma'), acceptedDivergenceIds: draft.preview.pendingDivergenceIds });
  return { ...f, inReview, confirm };
}

describe('FIX-O11A (REQ-F5-011): conta da nota lançada pela F4 ANTES do recebimento manual', { timeout: 30_000 }, () => {
  it('o confirm do recebimento manual do mesmo fornecedor recusa (409) apontando a nota e a conta; nada entra no estoque e nenhuma conta nasce', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const refused = await errorOf(f.confirm(draft));
    expect(refused).toMatchObject({
      code: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', statusCode: 409,
      details: { receiptId: draft.id, openNotes: [expect.objectContaining({ id: XP.docCx, payableDocumentId: F4_PAYABLE })], linkPath: '/api/purchases/receipt-note-links',
        dismissPath: '/api/purchases/receipt-note-dismissals' },
    });
    expect(refused.details?.openNotes).toHaveLength(1);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(await f.documentsOf('compra', draft.id)).toEqual([]);
    expect((await f.receipts.get(f.ctx('comprador-1'), draft.id))).toMatchObject({ status: 'em_conferencia', payableDocumentId: null });
  });

  it('o caminho certo: "confirmar e ligar" → a mercadoria entra uma vez, o recebimento usa a conta da nota (uma conta só) e o XML depois diz "já entrou"', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const costsBefore = f.calls.afterConfirm;
    const linked = await f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('confirma-e-liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } });
    expect(linked).toMatchObject({ confirmed: true, replayed: false, payableDocumentId: F4_PAYABLE,
      receipt: { id: draft.id, status: 'confirmado', receivedFiscalDocumentId: XP.docCx, payableDocumentId: F4_PAYABLE } });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore + 1);
    expect(f.calls.afterConfirm).toBe(costsBefore + 1);
    expect(await f.documentsOf('compra', draft.id)).toEqual([]);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([expect.objectContaining({ kind: 'vinculo_recebimento', receiptId: draft.id, receivedFiscalDocumentId: XP.docCx })]);
    expect(f.events.filter((event) => event.action === 'purchases.receipt.confirm')).toHaveLength(1);
    expect(f.events.filter((event) => event.action === 'purchases.xml_entry.link')).toHaveLength(1);
    expect(await errorOf(f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: XP.docCx, locationId: P.location,
      choices: [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }] }))).toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED' });
    // Sem a nota com conta em aberto, o próximo recebimento manual do fornecedor confirma normalmente.
    const next = await f.inReview();
    await expect(f.confirm(next)).resolves.toMatchObject({ replayed: false });
  });

  it('"confirmar e ligar" segue as regras do confirm: prévia velha → 409 e nada entra; emitente de outro fornecedor → 422', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('liga'),
      confirm: { previewHash: '0'.repeat(64), acceptedDivergenceIds: [] } }))).toMatchObject({ code: 'PURCHASE_RECEIPT_PREVIEW_STALE', statusCode: 409 });
    const other = await f.inReview({ supplierPartyId: P.supplierB });
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), other.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('liga'),
      confirm: { previewHash: other.preview.previewHash, acceptedDivergenceIds: [] } }))).toMatchObject({ code: 'PURCHASE_XML_SUPPLIER_MISMATCH', statusCode: 422 });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([]);
  });

  it('"é outra compra": só quem aprova, com motivo (mesma rota e trilha); depois o recebimento confirma com a conta dele', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const input = { receivedDocumentId: XP.docCx, receiptIds: [draft.id], reason: 'Nota da compra de janeiro; este recebimento é de outra compra.' };
    expect(await errorOf(f.link.dismiss(f.ctx('estoquista-1', STOCKKEEPER), input))).toMatchObject({ statusCode: 403 });
    expect(await f.link.dismiss(f.ctx('comprador-1'), input)).toEqual({ receivedDocumentId: XP.docCx, dismissedReceiptIds: [draft.id], remainingOpenReceiptIds: [] });
    expect(await f.link.dismiss(f.ctx('comprador-1'), input)).toMatchObject({ dismissedReceiptIds: [] });
    expect(f.events.filter((event) => event.action === 'purchases.receipt_note.dismiss')).toHaveLength(1);
    const confirmed = await f.confirm(draft);
    expect(confirmed.receipt.payableDocumentId).not.toBeNull();
    expect(confirmed.receipt.payableDocumentId).not.toBe(F4_PAYABLE);
    expect(await f.documentsOf('compra', draft.id)).toHaveLength(1);
  });

  it('recebimento de OUTRO fornecedor, nota fora da janela de 90 dias ou nota que já tem entrada não seguram o confirm', async () => {
    const f = await fixtureWithF4Payable();
    await expect(f.confirm(await f.inReview({ supplierPartyId: P.supplierB }))).resolves.toMatchObject({ replayed: false });
    // O cenário confirma em 2027-03-10: nota emitida em 2026-11-01 está a mais de 90 dias.
    f.documents.update(XP.docCx, { issuedAt: '2026-11-01T12:00:00.000Z' });
    await expect(f.confirm(await f.inReview())).resolves.toMatchObject({ replayed: false });
    f.documents.update(XP.docCx, { issuedAt: '2027-03-01T12:00:00.000Z' });
    expect(await errorOf(f.confirm(await f.inReview()))).toMatchObject({ code: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' });
  });

  it('a recusa do gatilho do banco (20261213001600) é reconhecida em qualquer nível da causa', () => {
    expect(isOpenNotePayableDbError({ message: 'Failed query', cause: { code: '23514', message: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' } })).toBe(true);
    expect(isOpenNotePayableDbError({ code: '23514', message: 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' })).toBe(false);
  });
});

describe('FIX-O11A (REQ-F5-011): rota POST /api/purchases/receipt-note-links com confirm (app de teste, memória)', { timeout: 60_000 }, () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (closers.length) await closers.pop()!();
  });

  it('corpo com confirm fora do formato → 400; confirmar e ligar pela rota → 201 confirmed, a conta é a da nota; repetição 200', async () => {
    const f = await fixtureWithF4Payable();
    const audit: AuditSink = { record: async () => undefined };
    const context = await buildTestApp({}, { ...accessTestMemberData(), purchasePayables: { receiptBackend: f.backend, payablesBackend: f.payablesBackend, entries: f.entries,
      openReceipts: f.xmlBackend.openReceipts, payable: f.port, audit, now: f.now } });
    await context.app.ready();
    closers.push(() => context.close());
    vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(BUYER_APPROVER);
    const draft = await f.inReview();
    const send = (payload: unknown) => sendAs(context.app, 'admin-1', { method: 'POST', url: '/api/purchases/receipt-note-links', payload });
    const base = { receiptId: draft.id, receivedDocumentId: XP.docCx, idempotencyKey: newKey('confirma-e-liga') };
    expect((await send({ ...base, confirm: { previewHash: draft.preview.previewHash } })).statusCode).toBe(400);
    expect((await send({ ...base, confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: [], extra: 1 } })).statusCode).toBe(400);
    const body = { ...base, confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } };
    const created = await send(body);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().data).toMatchObject({ confirmed: true, payableDocumentId: F4_PAYABLE, receipt: { status: 'confirmado', receivedFiscalDocumentId: XP.docCx } });
    const replay = await send(body);
    expect(replay.statusCode).toBe(200);
    expect(replay.json().data).toMatchObject({ replayed: true });
    expect(await f.documentsOf('compra', draft.id)).toEqual([]);
  });
});
