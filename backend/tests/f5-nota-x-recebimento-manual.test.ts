import { describe, expect, it } from 'vitest';

import { InMemoryFinanceLedgerRepository } from '../api/src/finance/ledger/index.js';
import { InMemoryFinancePartyReader } from '../api/src/finance/ledger/ledger.service.js';
import { InMemoryFinanceSetupRepository, defaultCategoryId } from '../api/src/finance/setup/index.js';
import { ReceivedPayableService, inMemoryReceivedPayableBackend } from '../api/src/fiscal/received/index.js';
import { isOpenManualReceiptDbError } from '../api/src/purchases/payables/index.js';
import { P, PURCHASE_SCOPE } from './helpers/purchase-fixtures.js';
import { payableFixture } from './helpers/purchase-payable-fixtures.js';
import { STOCKKEEPER, newKey } from './helpers/purchase-receipt-fixtures.js';
import { EMITTER_CNPJ, KEY_CX12, XP } from './helpers/purchase-xml-entry-fixtures.js';

import type { ReceivedPayableContext } from '../api/src/fiscal/received/index.js';

/*
 * FIX-O10B (M-03 da revisão independente F5-J3): mercadoria recebida à mão (recebimento manual SEM pedido e SEM nota) e
 * depois a MESMA nota pela entrada por XML ou pela conta a pagar da F4. Uma entrada de estoque e uma conta a pagar por compra:
 * a entrada por XML recusa (409 PURCHASE_XML_OPEN_MANUAL_RECEIPT, apontando o recebimento), a F4 recusa enquanto o recebimento
 * em aberto tem conta (409 FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT); o caminho certo (ligar a nota ao recebimento) e o
 * "é outra compra" (purchases.approve, com motivo) continuam. Memória; o Postgres real (gatilhos, RLS, ciclo) está em
 * f5-nota-x-recebimento-manual.integration.test.ts. Dados SINTETICOS.
 */
async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; statusCode?: number };
  }
  throw new Error('esperava erro');
}

/** 10 copos (UN) a 10,00 = R$ 100,00, sem pedido: a mercadoria da nota cx12 chegou antes da nota. */
const copoLine = { orderLineId: null, productId: XP.productCopo, qtyMilli: 10_000, purchaseUnit: 'UN', conversionFactor4: 10_000, unitPriceCents: 1000, discountCents: 0,
  ipiCents: 0, icmsStCents: 0 };
const cxChoices = [{ xmlItem: 1, productId: XP.productCopo, conversionFactor4: 120_000 }];

describe('FIX-O10B (M-03): nota que chega depois de um recebimento manual sem nota', { timeout: 30_000 }, () => {
  it('nota do fornecedor com recebimento manual sem nota aberto: entrada por XML pede a escolha (409) e não entra em dobro', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [copoLine] });
    expect(manual.receipt.payableDocumentId).not.toBeNull();
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const refused = await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices }));
    expect(refused).toMatchObject({
      code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', statusCode: 409,
      details: { receivedDocumentId: XP.docCx, hiddenCount: 0, openReceipts: [expect.objectContaining({ id: manual.receipt.id })], linkPath: '/api/purchases/receipt-note-links' },
    });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(await f.documentsOf('nota_recebida', XP.docCx)).toEqual([]);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([]);
  });

  it('a prévia saiu antes do recebimento manual: a confirmação confere de novo com a nota travada (409) e nada entra', async () => {
    const f = await payableFixture();
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices });
    const manual = await f.manualReceipt({ lines: [copoLine] });
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    expect(await errorOf(f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices, previewHash: preview.previewHash,
      idempotencyKey: newKey('xml') }))).toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', details: { openReceipts: [expect.objectContaining({ id: manual.receipt.id })] } });
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(f.entries.entriesOf(PURCHASE_SCOPE)).toEqual([]);
    expect(await f.documentsOf('nota_recebida', XP.docCx)).toEqual([]);
  });

  it('o caminho certo continua: ligar a nota ao recebimento → uma entrada de estoque e uma conta; o XML depois diz "já entrou"', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [copoLine] });
    const stockBefore = f.ledgerRepository.movements(PURCHASE_SCOPE).length;
    const linked = await f.link.link(f.ctx('comprador-1'), manual.receipt.id, { receivedDocumentId: XP.docCx, idempotencyKey: newKey('vinculo') });
    expect(linked.payableDocumentId).toBe(manual.receipt.payableDocumentId);
    expect(f.ledgerRepository.movements(PURCHASE_SCOPE)).toHaveLength(stockBefore);
    expect(await f.documentsOf('nota_recebida', XP.docCx)).toEqual([]);
    expect(await errorOf(f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices })))
      .toMatchObject({ code: 'PURCHASE_XML_ALREADY_ENTERED' });
  });

  it('"é outra compra": só quem aprova, com motivo; depois a nota entra por XML normalmente; recebimento de OUTRO fornecedor (não está em aberto para esta nota) → 422', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [copoLine] });
    const input = { receivedDocumentId: XP.docCx, receiptIds: [manual.receipt.id], reason: 'Nota da reposição de janeiro, não do lote recebido à mão.' };
    expect(await errorOf(f.link.dismiss(f.ctx('estoquista-1', STOCKKEEPER), input))).toMatchObject({ statusCode: 403 });
    expect(await errorOf(f.link.dismiss(f.ctx('comprador-1'), { ...input, reason: 'curto' }))).toMatchObject({ code: 'PURCHASE_PAYABLE_INVALID', statusCode: 422 });
    expect(await errorOf(f.link.dismiss(f.ctx('comprador-1'), { ...input, receiptIds: ['aa000000-0000-4000-8000-0000000000ff'] })))
      .toMatchObject({ code: 'PURCHASE_RECEIPT_NOT_FOUND', statusCode: 404 });
    const done = await f.link.dismiss(f.ctx('comprador-1'), input);
    expect(done).toEqual({ receivedDocumentId: XP.docCx, dismissedReceiptIds: [manual.receipt.id], remainingOpenReceiptIds: [] });
    // Repetir não duplica nem repete a trilha.
    expect(await f.link.dismiss(f.ctx('comprador-1'), input)).toMatchObject({ dismissedReceiptIds: [] });
    expect(f.events.filter((event) => event.action === 'purchases.receipt_note.dismiss')).toHaveLength(1);
    // JUNCAO-O11 (triagem O10, T4): a trilha aponta para a NOTA (recurso e id), com os recebimentos no depois.
    expect(f.events.find((event) => event.action === 'purchases.receipt_note.dismiss')).toMatchObject({
      resource: 'fiscal_received_documents', recordId: XP.docCx, after: { receiptIds: [manual.receipt.id] } });
    // Recebimento de outro fornecedor não está em aberto para esta nota → 422.
    const other = await f.manualReceipt({ lines: [copoLine], supplierPartyId: P.supplierB });
    expect(await errorOf(f.link.dismiss(f.ctx('comprador-1'), { ...input, receiptIds: [other.receipt.id] }))).toMatchObject({ code: 'PURCHASE_PAYABLE_INVALID', statusCode: 422 });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    const preview = await f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices });
    const result = await f.xmlEntries.confirm(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices, previewHash: preview.previewHash,
      idempotencyKey: newKey('xml') });
    expect(result.replayed).toBe(false);
  });

  it('recebimento manual de OUTRO fornecedor, já com nota ou fora da janela de 90 dias não segura a nota', async () => {
    const f = await payableFixture();
    await f.manualReceipt({ lines: [copoLine], supplierPartyId: P.supplierB });
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    await expect(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices })).resolves.toMatchObject({ readyToConfirm: true });
    // A nota emitida há mais de 90 dias do recebimento (o cenário confirma em 2027-03-10).
    await f.manualReceipt({ lines: [copoLine] });
    f.documents.update(XP.docCx, { issuedAt: '2026-11-01T12:00:00.000Z' });
    await expect(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices })).resolves.toMatchObject({ readyToConfirm: true });
    f.documents.update(XP.docCx, { issuedAt: '2027-03-01T12:00:00.000Z' });
    expect(await errorOf(f.xmlEntries.preview(who, { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices })))
      .toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT' });
  });

  it('quem não vê o recebimento (unidade) recebe a recusa sem o id dele (hiddenCount)', async () => {
    const f = await payableFixture();
    await f.manualReceipt({ lines: [copoLine], locationId: P.unitLocation }, f.ctx('comprador-unidade', undefined, { businessUnitIds: [P.unit] }));
    const refused = await errorOf(f.xmlEntries.preview(f.ctx('estoquista-sem-unidade', STOCKKEEPER, { businessUnitIds: [] }), { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices }));
    expect(refused).toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', details: { openReceipts: [], hiddenCount: 1 } });
  });

  // JUNCAO-O11 (triagem O10, T5): a entrada por XML pergunta o alcance pela porta pública do serviço de recebimentos
  // (visibleByIds), numa leitura só — sem alcançar o repositório interno nem ler recebimento por recebimento.
  it('o alcance dos recebimentos em aberto vem de visibleByIds (uma leitura), não do repositório interno', async () => {
    const f = await payableFixture();
    const manual = await f.manualReceipt({ lines: [copoLine] });
    const repository = f.receipts.backend.receipts;
    let finds = 0;
    let batches = 0;
    const originalFind = repository.find.bind(repository);
    const originalBatch = repository.visibilityOf.bind(repository);
    repository.find = async (...args) => { finds += 1; return originalFind(...args); };
    repository.visibilityOf = async (...args) => { batches += 1; return originalBatch(...args); };
    const refused = await errorOf(f.xmlEntries.preview(f.ctx('estoquista-1', STOCKKEEPER), { receivedDocumentId: XP.docCx, locationId: P.location, choices: cxChoices }));
    expect(refused).toMatchObject({ code: 'PURCHASE_XML_OPEN_MANUAL_RECEIPT', details: { openReceipts: [expect.objectContaining({ id: manual.receipt.id })], hiddenCount: 0 } });
    expect({ finds, batches }).toEqual({ finds: 0, batches: 1 });
    expect(await f.receipts.visibleByIds(undefined, f.ctx('estoquista-sem-unidade', STOCKKEEPER, { businessUnitIds: [] }), [manual.receipt.id])).toEqual(new Set([manual.receipt.id]));
  });
});

describe('FIX-O10B (M-03): conta a pagar da nota pela tela da F4 com recebimento manual em aberto', () => {
  const scope = { tenantId: PURCHASE_SCOPE.tenantId, companyId: PURCHASE_SCOPE.companyId };
  const ctx: ReceivedPayableContext = { ...scope, actorId: 'financeiro-1', access: 'system', audit: async () => undefined };

  function f4(openWithPayable: number) {
    const setup = new InMemoryFinanceSetupRepository();
    const backend = inMemoryReceivedPayableBackend({ ledger: new InMemoryFinanceLedgerRepository({ setup }), setup, parties: new InMemoryFinancePartyReader() });
    backend.memory.addReceived(scope, { id: XP.docCx, model: 'nfe', accessKey: KEY_CX12, issuerCnpj: EMITTER_CNPJ, issuerName: 'Fornecedor SINTETICO Ltda', totalCents: 12_000,
      issuedAt: '2026-12-08T12:00:00.000Z', providerStatus: 'autorizada', manifestationStatus: 'ciencia', payableDocumentId: null, environment: 'producao' });
    backend.memory.addSupplier(scope, { id: P.supplierA, document: EMITTER_CNPJ, name: 'Fornecedor A SINTETICO' });
    // JUNCAO-O11 (triagem O10, T6): a regra é obrigatória no contrato; a memória tem a implementação própria (padrão 0).
    expect(typeof backend.openManualReceiptsWithPayable).toBe('function');
    backend.memory.setOpenManualReceiptsWithPayable(scope, XP.docCx, openWithPayable);
    return { setup, backend };
  }

  it('recusa (409) e não cria a segunda conta; a sugestão avisa; sem recebimento em aberto, lança normal', async () => {
    const blocked = f4(1);
    await blocked.setup.provisionDefaults(scope);
    const service = new ReceivedPayableService({ backend: blocked.backend });
    expect((await service.suggestPayable(ctx, XP.docCx)).warnings.join(' ')).toMatch(/recebimento lançado à mão/u);
    expect(await errorOf(service.createPayable(ctx, XP.docCx, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: newKey('conta-f4') })))
      .toMatchObject({ code: 'FISCAL_RECEIVED_PAYABLE_OPEN_MANUAL_RECEIPT', statusCode: 409 });
    expect(blocked.backend.memory.received(scope, XP.docCx)!.payableDocumentId).toBeNull();

    const free = f4(0);
    await free.setup.provisionDefaults(scope);
    const created = await new ReceivedPayableService({ backend: free.backend })
      .createPayable(ctx, XP.docCx, { categoryId: defaultCategoryId(scope, 'fornecedores_insumos'), idempotencyKey: newKey('conta-f4') });
    expect(created.replayed).toBe(false);
  });

  it('a recusa do gatilho do banco é reconhecida em qualquer nível da causa', () => {
    expect(isOpenManualReceiptDbError({ message: 'Failed query', cause: { code: '23514', message: 'PURCHASE_NOTE_OPEN_MANUAL_RECEIPT' } })).toBe(true);
    expect(isOpenManualReceiptDbError({ code: '23514', message: 'OUTRA' })).toBe(false);
  });
});
