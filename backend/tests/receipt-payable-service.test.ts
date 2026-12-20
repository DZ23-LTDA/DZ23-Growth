import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository } from '../api/src/finance/setup/index.js';
import {
  InMemoryPayableNoteStore, InMemoryPurchasePayableRepository, PURCHASE_PAYABLE_ERRORS, PurchasePayableError, ReceiptPayableService, inMemoryPayablesBackend, noteNumberOf,
  payableInstallments, purchaseReceiptEffects, termsFor,
} from '../api/src/purchases/payables/index.js';
import { P, PURCHASE_OTHER_SCOPE, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { NOTE_CX_TOTAL_CENTS, NOTE_THREE_TOTAL_CENTS, confirmedReceipt, payableFixture } from './helpers/purchase-payable-fixtures.js';
import { RP, STOCKKEEPER, lineFrom, newKey } from './helpers/purchase-receipt-fixtures.js';
import { KEY_3_ITENS, XP } from './helpers/purchase-xml-entry-fixtures.js';

/*
 * F5-C4 (REQ-F5-011): a conta a pagar do recebimento — UMA por recebimento e UMA por nota (decisão 7), na MESMA transação do
 * confirm da C2/C3 (porta `ReceiptPayablePort`). Memória (regras e contas); o Postgres real (índices únicos, travas, corrida
 * F4 × C4 em duas conexões, gatilhos) está em f5-compra-a-pagar.integration.test.ts. Dados SINTETICOS.
 */
async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number };
  }
  throw new Error('esperava erro');
}

const PPM_THIRD = 333_333;
const order3x = { supplierPartyId: P.supplierA, locationId: P.location, freightCents: 1000, lines: [{ productId: P.productA, qtyMilli: 10_000, unitPriceCents: 1200 }],
  paymentTerms: { installments: [{ days: 30, percentPpm: PPM_THIRD }, { days: 60, percentPpm: PPM_THIRD }, { days: 90, percentPpm: 1_000_000 - 2 * PPM_THIRD }] } };

describe('F5-C4: contas puras da conta a pagar', () => {
  it('parcelas da condição: soma = total ao centavo (maior resto); vencimento = data base + dias', () => {
    const rows = payableInstallments(13_000, termsFor(order3x.paymentTerms.installments, null), '2027-03-10');
    expect(rows).toEqual([
      { number: 1, days: 30, dueDate: '2027-04-09', amountCents: 4333 },
      { number: 2, days: 60, dueDate: '2027-05-09', amountCents: 4333 },
      { number: 3, days: 90, dueDate: '2027-06-08', amountCents: 4334 },
    ]);
    expect(rows.reduce((sum, row) => sum + row.amountCents, 0)).toBe(13_000);
    // Sem pedido: o prazo do cadastro do fornecedor; sem nada, à vista.
    expect(termsFor(null, 28)).toEqual([{ days: 28, percentPpm: 1_000_000 }]);
    expect(termsFor(null, null)).toEqual([{ days: 0, percentPpm: 1_000_000 }]);
    expect(payableInstallments(1, termsFor(order3x.paymentTerms.installments, null), '2027-12-31').map((row) => row.amountCents)).toEqual([0, 0, 1]);
    expect(noteNumberOf(KEY_3_ITENS)).toBe('1234');
  });

  it('mensagens em português', () => {
    for (const { message } of Object.values(PURCHASE_PAYABLE_ERRORS)) {
      expect(message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
    }
  });
});

describe('F5-C4: conta a pagar do recebimento (porta da C2/C3)', { timeout: 30_000 }, () => {
  it('recebimento sem nota cria uma conta de origem compra com as parcelas do pedido; soma = custo do recebimento', async () => {
    const f = await payableFixture();
    const order = await f.approvedOrder(order3x);
    const result = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 10_000)] });
    expect(result.receipt).toMatchObject({ status: 'confirmado', totalCostCents: 13_000 });
    const docs = await f.documentsOf('compra', result.receipt.id);
    expect(docs).toHaveLength(1);
    const doc = docs[0]!;
    expect(result.receipt.payableDocumentId).toBe(doc.document.id);
    expect(doc.document).toMatchObject({ direction: 'pagar', origin: 'compra', originRef: result.receipt.id, totalCents: 13_000, partyId: P.supplierA,
      competenceDate: '2027-03-10', documentNumber: order.number });
    expect(doc.installments.map((row) => [row.dueDate, row.amountCents])).toEqual([['2027-04-09', 4333], ['2027-05-09', 4333], ['2027-06-08', 4334]]);
    expect(doc.allocations.map((row) => row.amountCents)).toEqual([13_000]);
    expect(f.events.map((event) => event.action)).toEqual(expect.arrayContaining(['purchases.receipt.confirm', 'finance.document.create', 'purchases.payable.create']));
    const audit = f.events.find((event) => event.action === 'purchases.payable.create')!;
    expect(audit).toMatchObject({ resource: 'purchase_receipts', recordId: result.receipt.id, after: { origin: 'compra', totalCents: 13_000 } });
  });

  it('recebimento parcial: a conta é do que entrou; dois parciais somam o total do pedido (uma conta por recebimento)', async () => {
    const f = await payableFixture();
    const order = await f.approvedOrder(order3x);
    const first = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 4_000)] });
    expect(first.orderStatus).toBe('parcialmente_recebido');
    const second = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 6_000)] });
    expect(second.orderStatus).toBe('recebido');
    const a = (await f.documentsOf('compra', first.receipt.id))[0]!;
    const b = (await f.documentsOf('compra', second.receipt.id))[0]!;
    // 4,000 × 12,00 + frete 10,00 (o cabeçalho vem todo no primeiro) = 58,00; 6,000 × 12,00 = 72,00.
    expect([a.document.totalCents, b.document.totalCents]).toEqual([first.receipt.totalCostCents, second.receipt.totalCostCents]);
    expect([a.document.totalCents, b.document.totalCents]).toEqual([5800, 7200]);
    expect(a.document.totalCents + b.document.totalCents).toBe(order.totalCents);
    expect(a.installments.map((row) => row.amountCents)).toEqual([1933, 1933, 1934]);
    expect(a.document.id).not.toBe(b.document.id);
  });

  it('sem pedido: o prazo do cadastro do fornecedor (uma parcela); confirmar duas vezes: uma conta', async () => {
    const f = await payableFixture();
    f.repository.setSupplierTerms(PURCHASE_SCOPE, P.supplierA, 28);
    const who = f.ctx('comprador-1');
    const { receipt } = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierA, locationId: P.location }, newKey('inicio'));
    await f.receipts.setLines(who, receipt.id, [{ orderLineId: null, productId: P.productB, qtyMilli: 3_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 333,
      discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await f.receipts.preview(who, receipt.id);
    const body = { previewHash: preview.previewHash, idempotencyKey: newKey('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds };
    const once = await f.receipts.confirm(who, receipt.id, body);
    const twice = await f.receipts.confirm(who, receipt.id, body);
    expect(twice).toMatchObject({ replayed: true, receipt: { payableDocumentId: once.receipt.payableDocumentId } });
    const docs = await f.documentsOf('compra', receipt.id);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.installments.map((row) => [row.dueDate, row.amountCents])).toEqual([['2027-04-07', 999]]);
    expect(f.calls.ensurePayable).toBe(1);
  });

  it('recebimento de total zero (bonificação): nenhuma conta', async () => {
    const f = await payableFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: P.productA, qtyMilli: 1_000, unitPriceCents: 0 }] });
    const result = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 1_000)] });
    expect(result.receipt.payableDocumentId).toBeNull();
    expect(await f.documentsOf('compra', result.receipt.id)).toEqual([]);
  });

  it('recebimento com nota sem conta cria a conta nota_recebida (total da nota, data da emissão) e liga a nota', async () => {
    const f = await payableFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docThree, locationId: P.location });
    expect(preview.payable).toEqual({ existingDocumentId: null, willCreate: true });
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docThree, locationId: P.location, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    const docs = await f.documentsOf('nota_recebida', XP.docThree);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.document).toMatchObject({ origin: 'nota_recebida', originRef: XP.docThree, totalCents: NOTE_THREE_TOTAL_CENTS, competenceDate: '2026-12-08', documentNumber: '1234' });
    expect(docs[0]!.installments.map((row) => [row.dueDate, row.amountCents])).toEqual([['2026-12-08', NOTE_THREE_TOTAL_CENTS]]);
    expect(result.payableDocumentId).toBe(docs[0]!.document.id);
    expect((await f.documents.read(undefined, PURCHASE_SCOPE, XP.docThree))!.payableDocumentId).toBe(docs[0]!.document.id);
    expect(await f.documentsOf('compra', result.receiptId)).toEqual([]);
  });

  it('recebimento com nota que já tinha conta (F4) só liga: a porta não cria nada; o último custo ainda é atualizado', async () => {
    const f = await payableFixture();
    f.documents.update(XP.docCx, { payableDocumentId: XP.payable });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const choices = [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }];
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices });
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices, previewHash: preview.previewHash, idempotencyKey: newKey('xml') });
    expect(result).toMatchObject({ payableDocumentId: XP.payable, receipt: { payableDocumentId: XP.payable } });
    expect(f.calls).toEqual({ ensurePayable: 0, afterConfirm: 1 });
    expect(await f.documentsOf('nota_recebida', XP.docCx)).toEqual([]);
    expect(f.repository.product(PURCHASE_SCOPE, XP.productCopo)!.last).toMatchObject({ costCents: 500, receiptId: result.receiptId });
    expect(NOTE_CX_TOTAL_CENTS).toBe(12_000);
  });
});

describe('F5-C4: nota que chega depois do recebimento manual (vínculo)', { timeout: 30_000 }, () => {
  const productALine = { orderLineId: null, productId: P.productA, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 457, discountCents: 0, ipiCents: 0,
    icmsStCents: 0 };

  it('recebimento à mão e depois o XML: uma conta só (a nota passa a apontar a conta compra); a nota não entra de novo no estoque', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [productALine] });
    const payable = manual.receipt.payableDocumentId!;
    const movementsBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const linked = await f.link.link(f.ctx('comprador-1'), manual.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') });
    expect(linked).toMatchObject({ replayed: false, payableDocumentId: payable, receivedDocumentId: XP.docThree, receipt: { receivedFiscalDocumentId: XP.docThree, payableDocumentId: payable } });
    expect((await f.documents.read(undefined, PURCHASE_SCOPE, XP.docThree))!.payableDocumentId).toBe(payable);
    expect(await f.documentsOf('nota_recebida', XP.docThree)).toEqual([]);
    expect(await f.documentsOf('compra', manual.receipt.id)).toHaveLength(1);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(movementsBefore);
    expect(f.entries.entriesOf(PURCHASE_SCOPE).map((entry) => [entry.kind, entry.receiptId])).toEqual([['vinculo_recebimento', manual.receipt.id]]);
    // A entrada por XML da mesma nota recusa (uma entrada por nota) e a situação mostra o vínculo.
    expect(await errorOf(f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: XP.docThree, locationId: P.location })))
      .toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED', details: { enteredBy: 'vinculo_recebimento' } });
    expect(await f.xmlEntries.status(f.ctx('comprador-1'), XP.docThree)).toMatchObject({ entered: true, enteredBy: 'vinculo_recebimento', receiptId: manual.receipt.id });
    expect(f.events.filter((event) => event.action === 'purchases.xml_entry.link')).toHaveLength(1);
  });

  it('repetir o vínculo com a mesma chave → replayed; outra chave → 409 PURCHASE_XML_ALREADY_ENTERED', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [productALine] });
    const key = newKey('vinculo');
    const who = f.ctx('comprador-1');
    await f.link.link(who, manual.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: key });
    expect(await f.link.link(who, manual.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: key })).toMatchObject({ replayed: true });
    expect(await errorOf(f.link.link(who, manual.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') })))
      .toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED', statusCode: 409 });
  });

  it('nota com conta da F4 e recebimento com outra conta → 409 PURCHASE_PAYABLE_DUPLICATE; nota com conta e recebimento sem → o recebimento usa a da nota', async () => {
    const f = await payableFixture();
    // FIX-O11A: com a conta da nota lançada ANTES, o confirm do recebimento manual já recusa (f5-o11a-conta-inversa.test.ts). O
    // vínculo continua sendo a rede: a conta da nota gravada DEPOIS do recebimento (por fora da F4) ainda é recusada aqui.
    const manual = await f.manualReceipt({ lines: [productALine] });
    f.documents.update(XP.docThree, { payableDocumentId: XP.payable });
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), manual.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') })))
      .toMatchObject({ code: 'PURCHASE_PAYABLE_DUPLICATE', statusCode: 409, details: { notePayableDocumentId: XP.payable } });
    // Recebimento de total zero (sem conta): passa a usar a conta da nota.
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: P.productA, qtyMilli: 1_000, unitPriceCents: 0 }] });
    const free = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 1_000)] });
    expect(free.receipt.payableDocumentId).toBeNull();
    const linked = await f.link.link(f.ctx('comprador-1'), free.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') });
    expect(linked).toMatchObject({ payableDocumentId: XP.payable, receipt: { payableDocumentId: XP.payable } });
  });

  it('nenhum dos dois com conta: nasce a conta da NOTA (nota_recebida) e os dois apontam para ela', async () => {
    const f = await payableFixture();
    const order = await f.approvedOrder({ supplierPartyId: P.supplierA, locationId: P.location, lines: [{ productId: P.productA, qtyMilli: 1_000, unitPriceCents: 0 }] });
    const free = await f.manualReceipt({ orderId: order.id, lines: [lineFrom(order.lines[0]!, 1_000)] });
    const linked = await f.link.link(f.ctx('comprador-1'), free.receipt.id, { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') });
    const docs = await f.documentsOf('nota_recebida', XP.docThree);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.document.totalCents).toBe(NOTE_THREE_TOTAL_CENTS);
    expect(linked.payableDocumentId).toBe(docs[0]!.document.id);
    expect((await f.documents.read(undefined, PURCHASE_SCOPE, XP.docThree))!.payableDocumentId).toBe(docs[0]!.document.id);
  });

  it('recebimento fora do alcance → 404 igual ao inexistente (outra empresa; unidade que a pessoa não tem); não confirmado → 409; emitente diferente → 422', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [productALine] });
    // Empresa B: a nota da B existe, o recebimento da A não (mesma resposta do inexistente).
    expect(await errorOf(f.link.link(f.ctx('comprador-b', undefined, { scope: PURCHASE_OTHER_SCOPE }), manual.receipt.id, { receivedDocumentId: XP.docOther,
      idempotencyKey: newKey('vinculo') }))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(f.link.link(f.ctx('comprador-1'), 'aa000000-0000-4000-8000-0000000000ff', { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
    // Recebimento numa unidade: membro SEM unidade não o vê (lista vazia = só registros sem unidade); o dono vê.
    const hidden = await f.manualReceipt({ lines: [productALine], locationId: RP.hiddenLocation }, f.ctx('comprador-2', undefined, { businessUnitIds: [RP.hiddenUnit] }));
    expect(await errorOf(f.link.link(f.ctx('comprador-1', undefined, { businessUnitIds: [] }), hidden.receipt.id, { receivedDocumentId: XP.docCx,
      idempotencyKey: newKey('vinculo') }))).toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
    // Recebimento em conferência → 409; emitente da nota diferente do fornecedor (B) → 422.
    const who = f.ctx('comprador-1');
    const draft = await f.receipts.start(who, { purchaseOrderId: null, supplierPartyId: P.supplierB, locationId: P.location }, newKey('inicio'));
    expect(await errorOf(f.link.link(who, draft.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('vinculo') })))
      .toMatchObject({ code: 'PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', statusCode: 409 });
    const fromB = await f.manualReceipt({ lines: [productALine], supplierPartyId: P.supplierB });
    expect(await errorOf(f.link.link(who, fromB.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('vinculo') })))
      .toMatchObject({ code: 'PURCHASE_XML_SUPPLIER_MISMATCH', statusCode: 422 });
    // Sem purchases.edit → 403 antes de ler qualquer coisa.
    expect(await errorOf(f.link.link(f.ctx('leitor-1', { ...STOCKKEEPER, grants: [{ resource: 'purchases', actions: ['view'], ownOnly: false }] }), manual.receipt.id,
      { receivedDocumentId: XP.docThree, idempotencyKey: newKey('vinculo') }))).toMatchObject({ statusCode: 403 });
  });
});

describe('F5-C4: categoria e auditoria', () => {
  it('sem categoria de despesa ativa → 409 PURCHASE_PAYABLE_CATEGORY_MISSING (nada é gravado)', async () => {
    const setup = new InMemoryFinanceSetupRepository();
    const ledger = new InMemoryFinanceLedgerRepository({ setup });
    const service = new ReceiptPayableService({ backend: {
      notes: new InMemoryPayableNoteStore(), repository: new InMemoryPurchasePayableRepository(), auditTransaction: () => undefined,
      ledger: { ledger, setup, parties: new InMemoryFinancePartyReader(), savepoint: (tx, work) => work(tx) },
    } });
    const ctx = { scope: PURCHASE_SCOPE, actorId: 'comprador-1', access: STOCKKEEPER, businessUnitIds: [], audit: async () => undefined };
    expect(await errorOf(service.ensurePayable(undefined, ctx, confirmedReceipt()))).toMatchObject({ code: 'PURCHASE_PAYABLE_CATEGORY_MISSING', statusCode: 409 });
    expect(await ledger.findDocumentsByOrigin(undefined, PURCHASE_SCOPE, ['compra'], confirmedReceipt().id)).toEqual([]);
  });

  it('recebimento ainda não confirmado → erro de domínio 409 PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED (nada é gravado)', async () => {
    const setup = new InMemoryFinanceSetupRepository();
    const ledger = new InMemoryFinanceLedgerRepository({ setup });
    const service = new ReceiptPayableService({ backend: {
      notes: new InMemoryPayableNoteStore(), repository: new InMemoryPurchasePayableRepository(), auditTransaction: () => undefined,
      ledger: { ledger, setup, parties: new InMemoryFinancePartyReader(), savepoint: (tx, work) => work(tx) },
    } });
    const ctx = { scope: PURCHASE_SCOPE, actorId: 'comprador-1', access: STOCKKEEPER, businessUnitIds: [], audit: async () => undefined };
    const error = await errorOf(service.ensurePayable(undefined, ctx, confirmedReceipt({ status: 'rascunho' })));
    // C-01 (triagem O5): `{ code, message }` em português, não um `Error` cru que vira 500.
    expect(error).toBeInstanceOf(PurchasePayableError);
    expect(error).toMatchObject({ code: 'PURCHASE_PAYABLE_RECEIPT_NOT_CONFIRMED', statusCode: 409, details: { status: 'rascunho' } });
    expect(await ledger.findDocumentsByOrigin(undefined, PURCHASE_SCOPE, ['compra'], confirmedReceipt().id)).toEqual([]);
  });
});

describe('FIX-O12C (T-O11-09): a porta do confirm não liga sem a loja do caminho inverso', { timeout: 30_000 }, () => {
  it('montar purchaseReceiptEffects SEM openReceipts → erro de configuração (a guarda "uma conta por compra" não fica desligada em silêncio)', () => {
    // @ts-expect-error -- o tipo já exige `openReceipts`; a prova é que JS solto ou uma composição futura também falha ao montar.
    expect(() => purchaseReceiptEffects(inMemoryPayablesBackend())).toThrow(/openReceipts/u);
    // @ts-expect-error -- idem: `openReceipts` presente mas indefinido.
    expect(() => purchaseReceiptEffects(inMemoryPayablesBackend(), { openReceipts: undefined })).toThrow(/openReceipts/u);
  });

  it('com a loja em memória: a nota do fornecedor com conta da F4 aparece na guarda e o confirm recusa (409 PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE)', async () => {
    const f = await payableFixture();
    expect(f.effects.openReceipts).toBeDefined();
    const notePayable = 'f0000000-0000-4000-8000-0000000000f9';
    expect(await f.notes.setPayable(undefined, PURCHASE_SCOPE, XP.docCx, notePayable)).toBe(true);
    const open = await f.effects.openNotePayables(undefined, PURCHASE_SCOPE, { receiptId: 'aa000000-0000-4000-8000-000000000009', supplierPartyId: P.supplierA,
      at: '2027-03-10T12:00:00.000Z' });
    expect(open).toEqual([expect.objectContaining({ id: XP.docCx, payableDocumentId: notePayable })]);
    const line = { orderLineId: null, productId: XP.productCopo, qtyMilli: 1000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 500, discountCents: 0,
      ipiCents: 0, icmsStCents: 0 };
    expect(await errorOf(f.manualReceipt({ lines: [line] }))).toMatchObject({ code: 'PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE', statusCode: 409 });
  });
});
