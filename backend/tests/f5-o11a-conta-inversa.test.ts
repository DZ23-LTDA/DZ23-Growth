import { afterEach, describe, expect, it, vi } from 'vitest';

import { isOpenNotePayableDbError } from '../api/src/purchases/payables/index.js';
import { accessTestMemberData, sendAs } from './helpers/access-members.js';
import { buildTestApp } from './helpers/app.js';
import { BUYER_APPROVER, P, PURCHASE_SCOPE, accessWith } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { AuditSink } from '../api/src/audit-trail/index.js';
import type { PurchaseScope } from '../api/src/purchases/purchases.types.js';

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

/**
 * FIX-O12C (T-O11-02): espião da ORDEM das travas (memória; a corrida real está no teste de integração). Registra, na ordem em
 * que acontecem: `nota` (a nota do vínculo, `lockNote`), `notas` (as notas candidatas do fornecedor, `openNotesFor` com trava)
 * e `recebimento` (`find` do recebimento com trava).
 */
function lockOrderSpy(f: Awaited<ReturnType<typeof fixtureWithF4Payable>>) {
  const log: string[] = [];
  const receipts = f.backend.receipts;
  const find = receipts.find.bind(receipts);
  // O serviço chama `find(tx, escopo, id, { lock })`; a memória ignora a trava — o espião só registra.
  vi.spyOn(receipts, 'find').mockImplementation(async (tx: unknown, scope: PurchaseScope, id: string, ...rest: unknown[]) => {
    if ((rest[0] as { lock?: boolean } | undefined)?.lock) log.push('recebimento');
    return find(tx, scope, id);
  });
  const store = f.xmlBackend.openReceipts;
  const openNotesFor = store.openNotesFor.bind(store);
  vi.spyOn(store, 'openNotesFor').mockImplementation(async (tx, scope, input, options) => {
    if (options?.lock) log.push('notas');
    return openNotesFor(tx, scope, input, options);
  });
  // FIX-O13A: a trava de TODAS as notas do fornecedor (a nota que já entrou por XML) também é `notas`.
  const enteredNotesFor = store.enteredNotesFor.bind(store);
  vi.spyOn(store, 'enteredNotesFor').mockImplementation(async (tx, scope, input, options) => {
    if (options?.lock) log.push('notas');
    return enteredNotesFor(tx, scope, input, options);
  });
  const effects = f.effects;
  const enteredNotes = effects.enteredNotes.bind(effects);
  vi.spyOn(effects, 'enteredNotes').mockImplementation(async (tx, scope, input) => {
    log.push('notas');
    return enteredNotes(tx, scope, input);
  });
  const payables = f.effects.payables;
  const lockNote = payables.lockNote.bind(payables);
  vi.spyOn(payables, 'lockNote').mockImplementation(async (tx, scope, noteId) => {
    log.push('nota');
    return lockNote(tx, scope, noteId);
  });
  /**
   * A PRIMEIRA trava de cada tipo de nota (`nota`, `notas`) acontece ANTES da primeira trava do recebimento. Depois disso, travar
   * de novo as mesmas linhas (o confirm dentro do vínculo confere as notas candidatas que o vínculo já travou) não espera ninguém.
   */
  const notesFirst = () => {
    const firstReceipt = log.indexOf('recebimento');
    const noteLocks = ['nota', 'notas'].map((kind) => log.indexOf(kind)).filter((index) => index >= 0);
    return { firstReceipt, noteLocks, ok: firstReceipt >= 0 && noteLocks.length > 0 && noteLocks.every((index) => index < firstReceipt) };
  };
  return { log, notesFirst };
}

describe('FIX-O12C (T-O11-02, T-O11-03): ordem das travas e idempotência do "confirmar e ligar"', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('T-O11-02: o confirm normal trava as notas candidatas do fornecedor ANTES do recebimento (mesma ordem do vínculo: nota → recebimento)', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const spy = lockOrderSpy(f);
    expect(await errorOf(f.confirm(draft))).toMatchObject({ code: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE' });
    expect(spy.notesFirst(), spy.log.join(' → ')).toMatchObject({ ok: true });
  });

  it('T-O11-02: o "confirmar e ligar" trava a nota e as notas candidatas ANTES do recebimento', async () => {
    const f = await fixtureWithF4Payable();
    // Sem a conta da F4 na nota: o confirm do vínculo confere o caminho inverso (as OUTRAS notas candidatas do fornecedor).
    f.documents.update(XP.docCx, { payableDocumentId: null });
    const draft = await f.inReview();
    const spy = lockOrderSpy(f);
    const linked = await f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('confirma-e-liga'),
      confirm: { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } });
    expect(linked).toMatchObject({ confirmed: true });
    expect(spy.log).toContain('nota');
    expect(spy.log).toContain('notas');
    expect(spy.notesFirst(), spy.log.join(' → ')).toMatchObject({ ok: true });
  });

  /** FIX-O13A (T-O12-02): ver tudo, mas editar e aprovar só os próprios ("só os seus" na edição). */
  const EDIT_OWN_ONLY = accessWith(['view'], { extra: [{ resource: 'purchases', actions: ['create', 'edit', 'approve'], ownOnly: true }] });

  it('T-O12-02: confirm com divergência aceita por quem não aprova → 403 ANTES de qualquer trava de nota ou do recebimento', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    expect(draft.preview.pendingDivergenceIds.length).toBeGreaterThan(0);
    const spy = lockOrderSpy(f);
    expect(await errorOf(f.confirm(draft, f.ctx('estoquista-1', STOCKKEEPER)))).toMatchObject({ statusCode: 403 });
    expect(spy.log, spy.log.join(' → ')).toEqual([]);
  });

  it('T-O12-02: confirm de recebimento de OUTRA pessoa por quem edita só os seus → 403 ANTES de qualquer trava', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const spy = lockOrderSpy(f);
    expect(await errorOf(f.confirm(draft, f.ctx('comprador-2', EDIT_OWN_ONLY)))).toMatchObject({ statusCode: 403 });
    expect(spy.log, spy.log.join(' → ')).toEqual([]);
  });

  it('T-O12-02: "confirmar e ligar" — sem aprovar com aceite, ou editando só os seus no de outra pessoa → 403 ANTES de travar notas', async () => {
    const f = await fixtureWithF4Payable();
    f.documents.update(XP.docCx, { payableDocumentId: null });
    const draft = await f.inReview();
    const confirm = { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds };
    for (const who of [f.ctx('estoquista-1', STOCKKEEPER), f.ctx('comprador-2', EDIT_OWN_ONLY)]) {
      const spy = lockOrderSpy(f);
      expect(await errorOf(f.link.link(who, draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('liga'), confirm }))).toMatchObject({ statusCode: 403 });
      expect(spy.log, spy.log.join(' → ')).toEqual([]);
      vi.restoreAllMocks();
    }
    // Quem pode: a ordem da O12C continua (notas antes do recebimento).
    const spy = lockOrderSpy(f);
    expect(await f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('liga'), confirm })).toMatchObject({ confirmed: true });
    expect(spy.notesFirst(), spy.log.join(' → ')).toMatchObject({ ok: true });
  });

  it('T-O11-03: a mesma chave com OUTRO confirm (ou sem ele) → 409 PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT; o mesmo confirm → replayed', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const key = newKey('confirma-e-liga');
    const confirmA = { previewHash: draft.preview.previewHash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds };
    const send = (confirm?: { previewHash: string; acceptedDivergenceIds: string[] }) => f.link.link(f.ctx('comprador-1'), draft.id, {
      receivedDocumentId: XP.docCx, idempotencyKey: key, ...(confirm ? { confirm } : {}) });
    expect(await send(confirmA)).toMatchObject({ confirmed: true, replayed: false });
    expect(await errorOf(send({ previewHash: 'f'.repeat(64), acceptedDivergenceIds: [] })))
      .toMatchObject({ code: 'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(await errorOf(send())).toMatchObject({ code: 'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(await send(confirmA)).toMatchObject({ replayed: true, payableDocumentId: F4_PAYABLE });
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toHaveLength(1);
  });

  it('T-O11-03: outra lista de divergências aceitas com a mesma chave também é outro corpo (409)', async () => {
    const f = await fixtureWithF4Payable();
    const draft = await f.inReview();
    const key = newKey('confirma-e-liga');
    const hash = draft.preview.previewHash;
    expect(await f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: key,
      confirm: { previewHash: hash, acceptedDivergenceIds: draft.preview.pendingDivergenceIds } })).toMatchObject({ confirmed: true });
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), draft.id, { receivedDocumentId: XP.docCx, idempotencyKey: key,
      confirm: { previewHash: hash, acceptedDivergenceIds: ['d1000000-0000-4000-8000-000000000001'] } }))).toMatchObject({ code: 'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT' });
  });

  it('T-O11-03: sem confirm nas duas chamadas → o mesmo de antes (repete com replayed)', async () => {
    const f = await payableFixture();
    const confirmed = await f.manualReceipt({ lines: [copoLine] });
    const key = newKey('liga');
    const first = await f.link.link(f.ctx('comprador-1'), confirmed.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: key });
    expect(first).toMatchObject({ replayed: false });
    expect(await f.link.link(f.ctx('comprador-1'), confirmed.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: key })).toMatchObject({ replayed: true });
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), confirmed.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: key,
      confirm: { previewHash: 'a'.repeat(64), acceptedDivergenceIds: [] } }))).toMatchObject({ code: 'PURCHASE_PAYABLE_IDEMPOTENCY_CONFLICT' });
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
