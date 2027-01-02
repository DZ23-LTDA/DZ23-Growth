import { beforeEach, describe, expect, it } from 'vitest';

import { posMirrorSaleId } from '../api/src/pos/pos-mirror-id.js';
import { posConsumerPartyId } from '../api/src/pos/pos-sales.bridge.js';
import { originPayloadOf } from '../api/src/fiscal/origins/origin-composer.js';
import { originIdentificationParts } from '../api/src/fiscal/origins/origin-identification.js';
import { inMemoryFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { createPosOriginReader } from '../api/src/fiscal/origins/pos-origin.reader.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { fiscalReturnHarness, type FiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { caixa2027, venda2027, type Json } from './helpers/r27-nota-2027.js';
import { NFE_RULE, NFSE_RULE, matrizSintetica } from './helpers/sales-fiscal-harness.js';

import type { OriginFiscalPayload } from '../api/src/fiscal/origins/origin.types.js';

/*
 * R27-B6: o que foi cobrado é igual ao total da nota, em centavos (MOC 7.0, Anexo I, YA03-10; NT 2025.002 v1.61, com o vNFTot). O tradutor
 * não ajusta pagamento: diferença é recusa, com os dois valores. Quando a venda sai em duas notas, a parte de cada uma é calculada na
 * origem, com os valores da venda. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-b6p', companyId: 'company-SINTETICO-b6p' };
const parcelas = (...valores: number[]) => valores.map((valorCents, index) => ({ forma: 'boleto', valorCents, vencimento: `2027-0${index + 1}-10` }));
const pagos = (doc: Json) => (translateDz23ToOpenNotasV2(doc as never, doc.modelo, { semPisCofins: true }) as Json).documento.pag.detPag.map((entry: Json) => entry.vPag_cents) as number[];
const comPagamentos = (doc: Json, pagamentos: Json[]) => ({ ...doc, identificacao: { ...doc.identificacao, pagamentos } });

describe('o tradutor não ajusta pagamento', () => {
  const venda2026 = () => dz23Documento({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000 }] }) as Json;
  const recusa = (nota: RegExp, pago: RegExp) => expect.objectContaining({ reason: 'FISCAL_TRANSLATION_TOTALS_MISMATCH', field: 'identificacao.pagamentos',
    message: expect.stringMatching(new RegExp(`${nota.source}.*${pago.source}`, 'u')) as string });

  it('três parcelas que somam o total, com o centavo do arredondamento na primeira, vão como estão', () => {
    expect(pagos(comPagamentos(venda2026(), parcelas(33_334, 33_333, 33_333)))).toEqual([33_334, 33_333, 33_333]);
    expect(pagos(comPagamentos(venda2027('V01'), parcelas(36_204, 36_203, 36_203)))).toEqual([36_204, 36_203, 36_203]);
  });

  it.each([
    ['2026, um centavo a menos', venda2026, parcelas(33_333, 33_333, 33_333), /1\.000,00/u, /999,99/u],
    ['2026, um centavo a mais', venda2026, parcelas(100_001), /1\.000,00/u, /1\.000,01/u],
    ['2027, cobrança sem a CBS e o IBS', () => venda2027('V01'), parcelas(100_000), /1\.086,10/u, /1\.000,00/u],
  ] as const)('%s: recusa com os dois valores', (_nome, montar, pagamentos, nota, pago) => {
    expect(() => pagos(comPagamentos(montar(), [...pagamentos]))).toThrow(recusa(nota, pago));
  });

  it('ICMS-ST na nota e fora da cobrança: recusa também em 2026', () => {
    const doc = venda2026();
    doc.itens[0].impostos.push({ tipo: 'icms_st', cst: '10', baseCents: 140_000, aliquotaPpm: 180_000, valorCents: 7_200, informativo: false, retido: false, regra: 'st.SINTETICO@v1',
      detalhe: { mvaPpm: 400_000 } });
    doc.itens[0].impostos[0].cst = '10';
    doc.totais.documentoCents += 7_200;
    doc.totais.liquidoEsperadoCents += 7_200;
    expect(() => pagos(doc)).toThrow(recusa(/1\.072,00/u, /1\.000,00/u));
    expect(pagos(comPagamentos(doc, parcelas(107_200)))).toEqual([107_200]);
  });

  it('troco: recebido menos troco é o total; sem o troco informado, recusa', () => {
    const doc = caixa2027();
    const total = doc.totais.aPagarCents as number;
    const recebido = { ...doc.identificacao, pagamentos: [{ forma: 'dinheiro', valorCents: total + 1_000, vencimento: doc.dataFato }] };
    expect(pagos({ ...doc, identificacao: { ...recebido, trocoCents: 1_000 } })).toEqual([total + 1_000]);
    const { trocoCents: _troco, ...semTroco } = recebido;
    expect(() => pagos({ ...doc, identificacao: semTroco })).toThrow(expect.objectContaining({ field: 'identificacao.pagamentos' }));
  });
});

describe('a origem calcula a parte de cada nota', () => {
  let h: FiscalReturnHarness;
  beforeEach(async () => {
    h = await fiscalReturnHarness(SCOPE);
    h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  });
  const ultima = () => h.provider.issued.at(-1)!.document as Json;

  async function emitir(saleId: string, type: 'nfe' | 'nfse', key: string): Promise<Json> {
    const origin = { kind: 'venda' as const, id: saleId };
    const rule = type === 'nfe' ? NFE_RULE : NFSE_RULE;
    const preview = await h.service.preview(h.actor(), origin, { type, operationRuleId: rule } as never);
    await h.service.issue(h.actor(), origin, { type, operationRuleId: rule, previewHash: preview.previewHash, idempotencyKey: key } as never);
    return ultima();
  }

  it('venda mista em três parcelas: cada nota leva a sua parte, e as duas somam cada parcela', async () => {
    const venda = await h.sales.create(h.salesContext(), {
      kind: 'venda', idempotencyKey: 'b6-mista-SINTETICO', partyId: h.cliente.id, freightCents: 1_001,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }, { itemId: h.suporte.id, quantity: '1', unitPriceCents: 50_000 }],
      installments: [50_335, 50_333, 50_333].map((amountCents, index) => ({ number: index + 1, dueDate: `2027-0${index + 1}-10`, amountCents, method: 'boleto' as const })),
    });
    const produtos = await emitir(venda.id, 'nfe', 'b6-mista-nfe-SINTETICO-01');
    const servicos = await emitir(venda.id, 'nfse', 'b6-mista-nfse-SINTETICO-1');
    const valores = (doc: Json) => doc.identificacao.pagamentos.map((entry: Json) => entry.valorCents) as number[];
    expect(valores(produtos).reduce((a, b) => a + b, 0)).toBe(101_001);
    expect(valores(servicos).reduce((a, b) => a + b, 0)).toBe(50_000);
    expect(valores(produtos).map((valor, index) => valor + valores(servicos)[index]!)).toEqual([50_335, 50_333, 50_333]);
    expect(pagos(produtos)).toEqual(valores(produtos));
  });

  const linha = (itemId: string, group: 'produto' | 'servico', unitCents: number) => ({ itemId, catalogItemId: itemId, group, description: 'Item SINTETICO', ncm: null, cest: null, origin: null, nbs: null,
    lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents, discountCents: 0, gaps: [] });
  const operacao = (extra: Partial<OriginFiscalPayload>): OriginFiscalPayload => ({ label: 'Venda SINTETICO', salesDocumentId: 'v', contractId: null, contractBillingId: null, posSaleId: null,
    operationRuleId: null, operationNature: null, recipient: null, items: [linha('mesa', 'produto', 100_000)], freightCents: 0, otherCents: 0, totalCents: 100_000, installments: [], paymentMethods: [],
    serviceCompetenceDate: null, fiscalNotes: null, ...extra });
  const parcela = (number: number, amountCents: number) => ({ number, dueDate: '2027-01-10', amountCents });

  it('venda mista com imposto por fora: a parte de cada nota sai da composição gravada, não do preço', () => {
    const recorded = { compositionId: 'c', compositionHash: 'h', mode: 'sem', payableCents: 163_598, netCents: 150_000, cbsCents: 0, ibsCents: 0, lines: [
      { itemId: 'mesa', lineIndex: 0, netCents: 100_000, cbsCents: 8_528, ibsCents: 82, payableCents: 108_610 },
      { itemId: 'suporte', lineIndex: 1, netCents: 50_000, cbsCents: 4_940, ibsCents: 48, payableCents: 54_988 }] } as const;
    const payload = operacao({ items: [linha('mesa', 'produto', 100_000), linha('suporte', 'servico', 50_000)], totalCents: 163_598, price: { mode: 'sem', recorded: { ...recorded, lines: [...recorded.lines] } },
      installments: [parcela(1, 81_799), parcela(2, 81_799)], paymentMethods: ['boleto', 'boleto'] });
    const valores = (group: 'produto' | 'servico') => originIdentificationParts('venda', payload, group).pagamentos.map((entry) => entry.valorCents);
    expect(valores('produto')).toEqual([54_305, 54_305]);
    expect(valores('servico')).toEqual([27_494, 27_494]);
  });

  it('caixa com troco: a nota leva o dinheiro que a pessoa entregou e o troco que ela recebeu', async () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const venda = { id: posMirrorSaleId(SCOPE, id), origin: 'pdv', kind: 'venda', status: 'confirmada', partyId: posConsumerPartyId(SCOPE), issueDate: '2026-12-10', ownerId: 'caixa-1', items: [],
      freightCents: 0, otherCostsCents: 0, totals: { totalCents: 29_990 }, installments: [{ number: 1, dueDate: '2026-12-10', amountCents: 14_990, method: 'pix' }, { number: 2, dueDate: '2026-12-10', amountCents: 15_000, method: 'dinheiro' }] };
    const ler = async (troco: number) => {
      const sources = { ...inMemoryFiscalOriginSources({ sales: { get: async () => venda as never }, parties: { get: async () => null }, catalog: { get: async () => null }, posSales: new Map([[id, 'concluida']]), posChange: new Map([[id, troco]]) }) };
      const snapshot = await createPosOriginReader(sources).read(null, SCOPE, { kind: 'pdv', id } as never, { actorId: 'caixa-1' } as never);
      return originIdentificationParts('pdv', originPayloadOf(snapshot), 'produto');
    };
    const comTroco = await ler(5_000);
    expect(comTroco.pagamentos.map((entry) => [entry.forma, entry.valorCents])).toEqual([['pix', 14_990], ['dinheiro', 20_000]]);
    expect(comTroco.trocoCents).toBe(5_000);
    const semTroco = await ler(0);
    expect(semTroco.pagamentos.map((entry) => entry.valorCents)).toEqual([14_990, 15_000]);
    expect(semTroco).not.toHaveProperty('trocoCents');
  });

  it('complementar: a forma é a da venda e o valor é o da própria nota, já na origem', async () => {
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const input = { kind: 'valor' as const, itemId: mesa!, amountCents: 5_001, reason: 'Reajuste SINTETICO de preço' };
    const preview = await h.complementary.preview(h.actor(), original.id, input);
    await h.complementary.issue(h.actor(), original.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'b6-complementar-SINTETICO-1' });
    const valores = ultima().identificacao.pagamentos.map((entry: Json) => entry.valorCents) as number[];
    expect(valores.reduce((a, b) => a + b, 0)).toBe(preview.preview.result.totals.documentCents);
    expect(pagos(ultima())).toEqual(valores);
  });
});
