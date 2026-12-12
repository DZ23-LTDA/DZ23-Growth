import { beforeEach, describe, expect, it } from 'vitest';

import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { PAYMENT_TPAG } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { RECEIVED_SUPPLIER_CNPJ, receivedNfeXml, staticReceivedSource } from './helpers/fiscal-return-received.js';
import { NFE_RULE, matrizSintetica } from './helpers/sales-fiscal-harness.js';

import type { FiscalReturnHarness } from './helpers/fiscal-return-harness.js';

/*
 * ONB-T18: a identificação que o emissor exige (emitente, destinatário, código e unidade dos itens, pagamentos, dhEmi) também
 * nos caminhos de emissão que não são venda/contrato/PDV:
 *  - devolução e complementar de nota EMITIDA: do cadastro do estabelecimento (emitente) e da operação original congelada no
 *    pedido (cliente, itens do catálogo e formas de pagamento da venda);
 *  - devolução de nota RECEBIDA: do XML do fornecedor (emit/enderEmit e det/prod: cProd, uCom, cEAN);
 *  - emissão manual: do que o usuário informou (destinatário, produto de cada item, pagamentos, observação) + cadastro do
 *    estabelecimento.
 * A identificação não entra no previewHash (a prévia continua valendo). Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-t18', companyId: 'company-SINTETICO-t18' };
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do documento no teste
let h: FiscalReturnHarness;

const EMITENTE = {
  cnpj: '12345678000195', nome: 'Matriz SINTETICO', inscricaoEstadual: '110042490114', inscricaoMunicipal: '12345',
  endereco: { logradouro: 'Rua SINTETICO', numero: '1', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR', cidade: null },
};
const CLIENTE = {
  documento: { tipo: 'cnpj', valor: '11222333000181' }, nome: 'Cliente Contribuinte SINTETICO', inscricaoEstadual: '110042490114', inscricaoMunicipal: null, email: null,
  endereco: { logradouro: 'Rua A', numero: '10', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR', cidade: 'São Paulo' },
};

async function setup(options: Parameters<typeof fiscalReturnHarness>[1] = {}) {
  h = await fiscalReturnHarness(SCOPE, options);
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
}

const lastSent = () => h.provider.issued.at(-1)!.document as Json;

describe('ONB-T18: identificação na devolução e na complementar', () => {
  beforeEach(async () => { await setup(); });

  it('devolução de nota emitida: emitente, cliente, itens e dhEmi; traduz para o open_notas_br (finNFe 4, NFref, tPag 90)', async () => {
    const { sale, document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '2' }] });
    await h.returns.issue(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '2' }], previewHash: preview.previewHash, idempotencyKey: 'chave-t18-devolucao-SINTETICO-1' });
    const document = lastSent();
    expect(document.previewHash).toBe(preview.previewHash);
    expect(document.identificacao).toEqual({
      dhEmi: '2026-12-20T09:00:00-03:00', presenca: 'nao_presencial', emitente: EMITENTE, destinatario: CLIENTE,
      itens: [{ itemId: mesa!, codigo: 'MESA', unidade: 'UN', gtin: null }],
      pagamentos: sale.installments.map((entry) => ({ forma: entry.method, valorCents: entry.amountCents, vencimento: entry.dueDate })),
      informacoesAdicionais: null,
    });
    const body = translateDz23ToOpenNotasV2(document, 'nfe').documento as Json;
    expect(body.ide).toMatchObject({ finNFe: '4', tpNF: '0', NFref: [{ refNFe: original.accessKey }] });
    expect(body.dest).toMatchObject({ CNPJ: '11222333000181', xNome: 'Cliente Contribuinte SINTETICO' });
    expect(body.pag.detPag).toEqual([expect.objectContaining({ tPag: '90', vPag_cents: 0 })]);
  });

  it('complementar: identificação da venda original; pagamento pela forma da venda, no valor da complementar', async () => {
    const { sale, document: original, items: [mesa] } = await h.invoicedSale();
    const input = { kind: 'valor' as const, itemId: mesa!, amountCents: 5000, reason: 'Reajuste SINTETICO de preço' };
    const preview = await h.complementary.preview(h.actor(), original.id, input);
    await h.complementary.issue(h.actor(), original.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'chave-t18-complementar-SINTETICO-1' });
    const document = lastSent();
    expect(document.identificacao).toMatchObject({ emitente: EMITENTE, destinatario: CLIENTE, itens: [{ itemId: mesa!, codigo: 'MESA', unidade: 'UN', gtin: null }] });
    const body = translateDz23ToOpenNotasV2(document, 'nfe').documento as Json;
    expect(body.ide).toMatchObject({ finNFe: '2', NFref: [{ refNFe: original.accessKey }] });
    const paid = (body.pag.detPag as Json[]).reduce((sum, entry) => sum + Number(entry.vPag_cents), 0);
    expect(paid).toBe(preview.preview.result.totals.documentCents);
    expect(new Set((body.pag.detPag as Json[]).map((entry) => entry.tPag))).toEqual(new Set(sale.installments.map((entry) => PAYMENT_TPAG[entry.method]!.tPag)));
    expect(body.infAdic.infCpl).toContain('Reajuste SINTETICO de preço');
  });

  it('devolução de nota recebida: o fornecedor do XML é o destinatário e os itens levam cProd/uCom do XML', async () => {
    const xml = receivedNfeXml();
    await setup({ received: staticReceivedSource(SCOPE, xml) });
    const ref = { source: 'recebida' as const, receivedId: xml.receivedId };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: '1', quantity: '4' }] });
    await h.returns.issue(h.actor(), ref, { lines: [{ itemId: '1', quantity: '4' }], previewHash: preview.previewHash, idempotencyKey: 'chave-t18-devolucao-compra-SINTETICO-1' });
    const document = lastSent();
    expect(document.identificacao).toMatchObject({
      emitente: EMITENTE,
      destinatario: {
        documento: { tipo: 'cnpj', valor: RECEIVED_SUPPLIER_CNPJ }, nome: 'Fornecedor SINTETICO Ltda', inscricaoEstadual: '110042490114',
        endereco: { logradouro: 'Rua do Fornecedor SINTETICA', numero: '200', bairro: 'Industrial', municipioIbge: '3550308', uf: 'SP', cep: '01002000', pais: 'BR' },
      },
      itens: [{ itemId: '1', codigo: 'PARAF', unidade: 'UN', gtin: null }, { itemId: '2', codigo: 'PORCA', unidade: 'UN', gtin: null }],
    });
    const body = translateDz23ToOpenNotasV2(document, 'nfe').documento as Json;
    expect(body.ide).toMatchObject({ finNFe: '4', tpNF: '1', NFref: [{ refNFe: xml.accessKey }] });
    expect(body.dest).toMatchObject({ CNPJ: RECEIVED_SUPPLIER_CNPJ, indIEDest: '1', IE: '110042490114' });
    expect(body.det[0].prod).toMatchObject({ cProd: 'PARAF', uCom: 'UN', cEAN: 'SEM GTIN' });
  });
});

describe('ONB-T18: identificação na emissão manual', () => {
  beforeEach(async () => { await setup(); });

  const draft = {
    operationRuleId: NFE_RULE,
    recipient: { kind: 'pj' as const, uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1' as const, finalConsumer: false },
    header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
    items: [{
      itemId: 'linha-1', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null,
      quantity: '1', unitCents: 100000, discountCents: 0, selectiveTaxTrigger: false,
    }],
  };

  async function issueManual(extra: Json, key: string, id: string) {
    const preview = await h.preview.preview(SCOPE, { establishmentId: MATRIZ, model: 'nfe', purpose: 'normal', factDate: '2026-12-20', draft });
    await h.issuance.issue(h.actor(), {
      origin: { kind: 'manual', id, manual: {
        factDate: '2026-12-20', recipientPartyId: h.cliente.id,
        items: [{ itemId: 'linha-1', description: 'Mesa SINTETICO', quantity: '1', unitPriceCents: 100000, productId: h.mesa.id }],
        fiscal: draft, ...extra,
      } },
      type: 'nfe', establishmentId: MATRIZ, previewHash: preview.previewHash, idempotencyKey: key,
    });
    return preview;
  }

  it('destinatário do cadastro, código e unidade do produto, pagamentos e observação informados pelo usuário', async () => {
    const preview = await issueManual({ notes: 'Observação SINTETICA', payments: [{ method: 'pix', amountCents: 100000, dueDate: '2026-12-20' }] },
      'chave-t18-manual-SINTETICO-1', '0c5a0000-0000-4000-8000-000000018001');
    const document = lastSent();
    expect(document.previewHash).toBe(preview.previewHash);
    expect(document.identificacao).toEqual({
      dhEmi: '2026-12-20T09:00:00-03:00', presenca: 'nao_presencial', emitente: EMITENTE, destinatario: CLIENTE,
      itens: [{ itemId: 'linha-1', codigo: 'MESA', unidade: 'UN', gtin: null }],
      pagamentos: [{ forma: 'pix', valorCents: 100000, vencimento: '2026-12-20' }],
      informacoesAdicionais: 'Observação SINTETICA',
    });
    const body = translateDz23ToOpenNotasV2(document, 'nfe').documento as Json;
    expect(body.pag.detPag).toEqual([expect.objectContaining({ tPag: '17', vPag_cents: 100000 })]);
  });

  it('sem pagamento informado: a tradução recusa com o campo (nada inventado)', async () => {
    await issueManual({}, 'chave-t18-manual-SINTETICO-2', '0c5a0000-0000-4000-8000-000000018002');
    expect(() => translateDz23ToOpenNotasV2(lastSent(), 'nfe')).toThrow(expect.objectContaining({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao.pagamentos' }));
  });
});
