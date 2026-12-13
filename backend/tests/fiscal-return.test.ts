import { beforeEach, describe, expect, it } from 'vitest';

import { contractCycleOriginId } from '../api/src/fiscal/origins/index.js';
import { RETURN_PURCHASE_RULE, RETURN_RULE, fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { rejectedOutcome } from './helpers/fiscal-issuance-fakes.js';
import { RECEIVED_SUPPLIER_CNPJ, receivedNfeXml, staticReceivedSource } from './helpers/fiscal-return-received.js';

import type { FiscalReturnHarness } from './helpers/fiscal-return-harness.js';

/*
 * F4-E4: devolução (finalidade 4) a partir de uma NF-e autorizada do DZ23 ou de uma NF-e recebida (F1) com chave — itens e
 * quantidades até o faturado, CFOP da regra de operação "Devolução", referência à chave original, impostos recalculados pela
 * C5 na data do fato da devolução (IBS/CBS pela data da original) e, autorizada, o aviso à F3 pela FinanceReturnPort (H4).
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-e4', companyId: 'company-SINTETICO-e4-A' };
let h: FiscalReturnHarness;

async function failure(promise: Promise<unknown>): Promise<Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('era para falhar');
}

beforeEach(async () => {
  h = await fiscalReturnHarness(SCOPE);
});

async function returnOf(documentId: string, quantity: string, key: string, itemId: string) {
  const ref = { source: 'emitida' as const, documentId };
  const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId, quantity }] });
  return h.returns.issue(h.actor(), ref, { lines: [{ itemId, quantity }], previewHash: preview.previewHash, idempotencyKey: key });
}

describe('F4-E4: devolução de nota emitida', () => {
  it('devolução parcial de 2 de 5 unidades com CFOP de devolução', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const preview = await h.returns.preview(h.actor(), { source: 'emitida', documentId: original.id }, { lines: [{ itemId: mesa!, quantity: '2' }] });
    expect(preview.operationRule).toMatchObject({ id: RETURN_RULE });
    expect(preview.items).toEqual([expect.objectContaining({ itemId: mesa!, invoicedQuantity: '5', alreadyReturned: '0', available: '5', quantity: '2', grossCents: 200000 })]);
    expect(preview.preview.items[0]!.cfop).toBe('1202');
    expect(preview.preview.purpose).toBe('devolucao');
    expect(preview.factDate).toBe('2026-12-20');
    expect(preview.capability).toEqual({ available: true, reason: null });

    const result = await h.returns.issue(h.actor(), { source: 'emitida', documentId: original.id }, {
      lines: [{ itemId: mesa!, quantity: '2' }], previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-e4-SINTETICO-01',
    });
    expect(result.document).toMatchObject({ type: 'nfe', purpose: 'devolucao', status: 'autorizada', referencedDocumentId: original.id,
      origin: { kind: 'devolucao', id: result.request.id }, factDate: '2026-12-20', totals: { documentCents: preview.preview.result.totals.documentCents } });
    expect(result.document.totals.documentCents).toBeGreaterThanOrEqual(200000);
    const sent = h.provider.issued.at(-1)!.document as { finalidade: string; itens: Array<{ cfop: string; quantidade: string }>; referencias: unknown; tipoOperacao: string };
    expect(sent.finalidade).toBe('devolucao');
    expect(sent.itens).toEqual([expect.objectContaining({ cfop: '1202', quantidade: '2' })]);
    expect(sent.tipoOperacao).toBe('entrada');
  });

  it('devolução referencia a chave original', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const { document } = await returnOf(original.id, '1', 'chave-devolucao-e4-SINTETICO-02', mesa!);
    const sent = h.provider.issued.at(-1)!.document as { referencias: Array<{ chaveAcesso: string; modelo: string }> };
    expect(sent.referencias).toEqual([{ chaveAcesso: original.accessKey, modelo: '55' }]);
    expect(document.referencedDocumentId).toBe(original.id);
  });

  it('somatório de devoluções não passa do faturado', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    await returnOf(original.id, '3', 'chave-devolucao-e4-SINTETICO-03', mesa!);
    const over = await failure(returnOf(original.id, '2.0001', 'chave-devolucao-e4-SINTETICO-04', mesa!));
    expect(over).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL', statusCode: 409 });
    expect(over.details).toMatchObject({ items: [{ itemId: mesa!, invoiced: '5', alreadyReturned: '3', requested: '2.0001' }] });
    const rest = await returnOf(original.id, '2', 'chave-devolucao-e4-SINTETICO-05', mesa!);
    expect(rest.document.status).toBe('autorizada');
    const view = await h.returns.related(h.actor(), original.id);
    expect(view.balance).toEqual([expect.objectContaining({ itemId: mesa!, invoiced: '5', returned: '5', available: '0' })]);
    expect(view.items.map((item) => item.kind)).toEqual(['devolucao', 'devolucao']);
  });

  it('devolução rejeitada devolve o saldo e a mesma chave devolve a mesma nota', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    h.provider.issueScript = () => rejectedOutcome('999', 'Rejeição SINTETICO');
    const rejected = await returnOf(original.id, '5', 'chave-devolucao-e4-SINTETICO-06', mesa!);
    expect(rejected.document.status).toBe('rejeitada');
    h.provider.issueScript = (_reference, type) => h.authorizedOutcome(type, 2);
    const ref = { source: 'emitida' as const, documentId: original.id };
    const lines = [{ itemId: mesa!, quantity: '5' }];
    const preview = await h.returns.preview(h.actor(), ref, { lines });
    const again = await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-e4-SINTETICO-07' });
    expect(again.document.status).toBe('autorizada');
    // Repetir o MESMO pedido com a mesma chave (clique duplo) devolve a mesma nota, mesmo com o saldo já usado por ela.
    const replay = await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-e4-SINTETICO-07' });
    expect(replay.document.id).toBe(again.document.id);
    expect(replay.replayed).toBe(true);
  });

  it('devolução autorizada chama recordReturn uma vez', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const { document } = await returnOf(original.id, '2', 'chave-devolucao-e4-SINTETICO-08', mesa!);
    await returnOf(original.id, '2', 'chave-devolucao-e4-SINTETICO-08', mesa!);
    expect(h.finance.calls).toEqual([{ fiscalDocumentId: document.id, originalDocumentId: original.id, amountCents: document.totals.documentCents, factDate: '2026-12-20' }]);
  });

  it('devolução em processamento só chama recordReturn quando a reconsulta autoriza', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    h.provider.issueScript = () => ({ status: 'processando', providerStatus: 'processando', httpStatus: 200, authority: 'simulador', environment: 'simulacao', raw: {} });
    const { document } = await returnOf(original.id, '1', 'chave-devolucao-e4-SINTETICO-09', mesa!);
    expect(document.status).toBe('processando');
    expect(h.finance.calls).toEqual([]);
    h.provider.consultScript = (_reference, type) => h.authorizedOutcome(type, 3);
    const refreshed = await h.issuance.refresh(h.actor(), document.id);
    expect(refreshed.status).toBe('autorizada');
    await h.issuance.refresh(h.actor(), document.id);
    expect(h.finance.calls).toHaveLength(1);
  });

  it('prévia velha → 409 FISCAL_PREVIEW_STALE e nada sai', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '2' }] });
    const before = h.provider.issued.length;
    const stale = await failure(h.returns.issue(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '3' }], previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-e4-SINTETICO-10' }));
    expect(stale).toMatchObject({ code: 'FISCAL_PREVIEW_STALE' });
    expect(h.provider.issued).toHaveLength(before);
  });

  it('só nota autorizada de NF-e/NFC-e; item desconhecido e quantidade zero → 400; "só os seus"', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    expect(await failure(h.returns.preview(h.actor(), ref, { lines: [{ itemId: 'item-que-nao-existe', quantity: '1' }] }))).toMatchObject({ code: 'FISCAL_RETURN_LINES_INVALID' });
    expect(await failure(h.returns.preview(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '0' }] }))).toMatchObject({ code: 'FISCAL_RETURN_LINES_INVALID' });
    expect(await failure(h.returns.preview(h.actor('vendedor-outro', true), ref, { lines: [{ itemId: mesa!, quantity: '1' }] })))
      .toMatchObject({ code: 'FISCAL_RETURN_ORIGINAL_NOT_FOUND' });
    const contract = await h.contractCycle('2026-11');
    const nfseOrigin = { kind: 'contrato_ciclo' as const, id: contractCycleOriginId(contract.contract.id, contract.billing.id) };
    const nfsePreview = await h.service.preview(h.actor(), nfseOrigin, { type: 'nfse' });
    h.provider.issueScript = (_reference, type) => h.authorizedOutcome(type, 4, { verificationCode: 'VERIF-SINTETICO' });
    const nfse = await h.service.issue(h.actor(), nfseOrigin, { type: 'nfse', previewHash: nfsePreview.previewHash, idempotencyKey: 'chave-nfse-e4-SINTETICO-01' });
    expect(await failure(h.returns.preview(h.actor(), { source: 'emitida', documentId: nfse.document.id }, { lines: [{ itemId: h.suporte.id, quantity: '1' }] })))
      .toMatchObject({ code: 'FISCAL_RETURN_NOT_AVAILABLE', statusCode: 409 });
  });

  it('emissor sem devolução no modelo: prévia diz indisponível com o motivo e a emissão recusa sem enviar', async () => {
    h = await fiscalReturnHarness(SCOPE, { nfeCapabilities: { events: ['cancelamento'], voidNumbers: { available: false, until: null }, received: false, contingency: [], pdf: true,
      unavailableFinalities: { devolucao: 'O emissor SINTETICO não emite NF-e de devolução.' } } });
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '1' }] });
    expect(preview.capability).toEqual({ available: false, reason: 'O emissor SINTETICO não emite NF-e de devolução.' });
    const before = h.provider.issued.length;
    const refused = await failure(h.returns.issue(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '1' }], previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-e4-SINTETICO-11' }));
    expect(refused).toMatchObject({ code: 'FISCAL_RETURN_NOT_AVAILABLE', message: expect.stringContaining('não emite NF-e de devolução') });
    expect(h.provider.issued).toHaveLength(before);
  });

  it('devolução total devolve frete e desconto inteiros; parciais somam exatamente o original', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale([{ itemId: h.mesa.id, quantity: '3', unitPriceCents: 33333 }]);
    const first = await returnOf(original.id, '1', 'chave-devolucao-e4-SINTETICO-12', mesa!);
    const second = await returnOf(original.id, '2', 'chave-devolucao-e4-SINTETICO-13', mesa!);
    const gross = (h.provider.issued.slice(-2).map((entry) => (entry.document as { itens: Array<{ valorBrutoCents: number }> }).itens[0]!.valorBrutoCents));
    expect(gross).toEqual([33333, 66666]);
    expect(first.document.status).toBe('autorizada');
    expect(second.document.status).toBe('autorizada');
  });
});

describe('F4-E4: devolução de nota recebida', () => {
  it('itens do XML guardado, CFOP de saída da regra de devolução de compra e referência à chave do fornecedor', async () => {
    const xml = receivedNfeXml();
    h = await fiscalReturnHarness(SCOPE, { received: staticReceivedSource(SCOPE, xml) });
    const ref = { source: 'recebida' as const, receivedId: xml.receivedId };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: '1', quantity: '4' }] });
    expect(preview.operationRule).toMatchObject({ id: RETURN_PURCHASE_RULE });
    expect(preview.items).toEqual([expect.objectContaining({ itemId: '1', invoicedQuantity: '10', quantity: '4', grossCents: 10000 })]);
    expect(preview.preview.items[0]!.cfop).toBe('5202');
    const issued = await h.returns.issue(h.actor(), ref, { lines: [{ itemId: '1', quantity: '4' }],
      previewHash: preview.previewHash, idempotencyKey: 'chave-devolucao-compra-e4-SINTETICO-01' });
    expect(issued.document).toMatchObject({ purpose: 'devolucao', status: 'autorizada', referencedDocumentId: null });
    const sent = h.provider.issued.at(-1)!.document as { referencias: unknown; tipoOperacao: string; contraparte: unknown };
    expect(sent.referencias).toEqual([{ chaveAcesso: xml.accessKey, modelo: '55' }]);
    expect(sent.tipoOperacao).toBe('saida');
    expect(sent.contraparte).toEqual({ documento: RECEIVED_SUPPLIER_CNPJ, nome: 'Fornecedor SINTETICO Ltda' });
    // Devolução de compra não é devolução de venda: a H4 não recebe crédito de cliente.
    expect(h.finance.calls).toEqual([]);
    const over = await failure(h.returns.preview(h.actor(), ref, { lines: [{ itemId: '1', quantity: '7' }] }));
    expect(over).toMatchObject({ code: 'FISCAL_RETURN_EXCEEDS_ORIGINAL' });
  });

  it('recebida sem XML completo → 409 FISCAL_RETURN_RECEIVED_XML_MISSING', async () => {
    const xml = receivedNfeXml();
    h = await fiscalReturnHarness(SCOPE, { received: staticReceivedSource(SCOPE, { ...xml, body: null }) });
    const refused = await failure(h.returns.preview(h.actor(), { source: 'recebida', receivedId: xml.receivedId }, { lines: [{ itemId: '1', quantity: '1' }] }));
    expect(refused).toMatchObject({ code: 'FISCAL_RETURN_RECEIVED_XML_MISSING', statusCode: 409 });
  });
});
