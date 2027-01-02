import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createTaxFiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { paraContrato } from '../api/src/fiscal/providers/open-notas/v2/contrato/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FiscalTranslationError } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { catalogRepository, COMPANY, fakePreviewContext, MATRIZ, officialCodeLookup, OPERATION_ID, operationFor, profileFor, recordScenarioRules, resolverOf, TENANT } from './helpers/fiscal-cenarios.js';
import { dz23Documento, dz23Referenciado } from './fixtures/dz23-documento-fiscal.js';
import { simuladorConfere } from './helpers/open-notas-contrato.js';
import { caixa2027, comData, guiaUnica, K1, venda2027, VIRADA, type Json } from './helpers/r27-nota-2027.js';

/*
 * R27-B2 (REQ-R27-018 e 019): a NF-e e a NFC-e de 2027 no corpo que vai ao emissor. CBS e IBS por fora: `vItem`, `vNFTot`, pagamento
 * e troco fecham no que o cliente paga; `vProd` e `vNF` ficam sem eles. Fontes: NT 2025.002 v1.61 (VB01-10, W60-10, 1041, 1052, 1069),
 * NT 2026.008 v1.02, NT 2026.005 v1.01 (item 2.3), MOC 7.0 Anexo I (I11, YA03, YA09). Valores: tabela da K1. Dados SINTETICOS.
 */
const sha = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const FOCUS = { cityName: async () => 'Sao Paulo', rntrc: null };

/** O corpo público que sai para o emissor. `semPisCofins`: o emissor declara que aceita a nota sem esses grupos. */
function corpo(doc: Json, semPisCofins = true): Json {
  const envelope = toOpenNotasV2(translateDz23ToOpenNotasV2(doc, doc.modelo, { semPisCofins }) as never, doc.modelo, { reference: 'R'.repeat(32), replaces: null, environment: 'simulacao' });
  return paraContrato(envelope, doc.modelo).corpo as Json;
}

function recusa(run: () => unknown): { reason: string; field: string; message: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return { reason: error.reason, field: error.field, message: error.message };
    throw error;
  }
  throw new Error('a tradução devia recusar');
}

const pagos = (body: Json) => body.pag.detPag.map((entry: Json) => entry.vPag_cents);
const tributos = (item: Json) => [item.IBSCBS.gIBSCBS.vBC_cents, item.IBSCBS.gIBSCBS.gCBS.vCBS_cents, item.IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents, item.IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents];

describe('NF-e de 2027 do regime normal: a tabela da K1 no corpo enviado', () => {
  it.each(['V02', 'V03', 'V04', 'V05', 'V12'])('%s: vItem por item, vNFTot, vNF sem CBS e IBS e pagamento no total que o cliente paga', (caso) => {
    const { linhas } = K1[caso]!;
    const body = corpo(venda2027(caso));
    const aPagar = linhas.reduce((total, linha) => total + linha.pagaCents, 0);
    const semImposto = linhas.reduce((total, linha) => total + linha.semImpostoCents, 0);
    expect(body.itens.map((item: Json) => item.vItem_cents)).toEqual(linhas.map((linha) => linha.pagaCents));
    expect(body.itens.map(tributos)).toEqual(linhas.map((linha) => [linha.baseCents, linha.tributoCents.cbs, linha.tributoCents.ibs_uf, linha.tributoCents.ibs_mun]));
    expect(body.total).toMatchObject({ vNF_cents: semImposto, vNFTot_cents: aPagar, vPIS_cents: 0, vCOFINS_cents: 0 });
    expect(pagos(body)).toEqual([aPagar]);
    expect(body.pag).not.toHaveProperty('vTroco_cents');
    for (const item of body.itens) expect([item.PIS, item.COFINS]).toEqual([undefined, undefined]);
    expect(body.calculo.motor).toBe('fiscal-engine:v2');
  });

  it('V05: produto, desconto e frete da nota são os da composição', () => {
    const { vProdCents, vDescCents, vFreteCents } = K1['V05']!.nota![0]!;
    const body = corpo(venda2027('V05', { unidades: [{ quantidade: '2' }] }));
    expect(body.itens[0]).toMatchObject({ qCom_dec: '2.0000', vUnCom_cents: vProdCents / 2, vProd_cents: vProdCents, vDesc_cents: vDescCents, vFrete_cents: vFreteCents, vItem_cents: 88_500 });
  });

  it('V12: a redução vai no gRed, com a alíquota efetiva; a de 100 % também leva o vItem', () => {
    const [, sessenta, cem] = corpo(venda2027('V12')).itens;
    expect(sessenta.IBSCBS.gIBSCBS.gCBS).toEqual({ pCBS_ppm: 104_000, gRed: { pRedAliq_ppm: 600_000, pAliqEfet_ppm: 41_600 }, vCBS_cents: 900 });
    expect(cem.IBSCBS.gIBSCBS.gCBS).toEqual({ pCBS_ppm: 104_000, gRed: { pRedAliq_ppm: 1_000_000, pAliqEfet_ppm: 0 }, vCBS_cents: 0 });
    expect(cem.vItem_cents).toBe(18_200);
  });

  it('nota só com itens de alíquota zero: não há o que somar, e o vItem e o vNFTot vão iguais ao vNF', () => {
    const doc = venda2027('V12');
    doc.itens = [doc.itens[2]];
    doc.totais = { ...doc.totais, produtosCents: 20_000, documentoCents: 18_200, liquidoEsperadoCents: 18_200 };
    delete doc.totais.aPagarCents;
    doc.identificacao.pagamentos[0].valorCents = 18_200;
    const body = corpo(doc);
    expect([body.itens[0].vItem_cents, body.total.vNF_cents, body.total.vNFTot_cents, ...pagos(body)]).toEqual([18_200, 18_200, 18_200, 18_200]);
  });
});

describe('valor unitário com casas decimais (MOC 7.0, I11)', () => {
  it('920,72 em 3 unidades: vUnCom com 10 casas, no lugar do centavo', () => {
    const item = corpo(venda2027('V02', { unidades: [{ quantidade: '3', unitarioDec: '306.9066666667' }] })).itens[0];
    expect(item).toMatchObject({ qCom_dec: '3.0000', vUnCom_dec: '306.9066666667', vProd_cents: 92_072 });
    expect(item).not.toHaveProperty('vUnCom_cents');
  });

  it.each([['306.90', 'não reproduz o total do produto'], ['306.90666666667', 'mais de 10 casas'], ['306,9066666667', 'vírgula']])('%s: recusa (%s)', (unitarioDec) => {
    expect(recusa(() => corpo(venda2027('V02', { unidades: [{ quantidade: '3', unitarioDec }] })))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'itens[0].valorUnitarioDec' });
  });
});

describe('o centavo de ajuste (NT 2025.002 v1.61, 1041, 1052 e 1069)', () => {
  it('V03: o centavo declarado na CBS passa; sem a declaração, recusa', () => {
    expect(tributos(corpo(venda2027('V03')).itens[0])[1]).toBe(393);
    const doc = venda2027('V03');
    delete doc.itens[0].ajusteCentavo;
    expect(recusa(() => corpo(doc))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'itens[0].impostos.cbs' });
  });

  it.each([[2], [-2]])('%i centavos: recusa, mesmo declarado', (desvio) => {
    const doc = venda2027('V02');
    doc.itens[0].ajusteCentavo = ['cbs'];
    doc.itens[0].impostos[1].valorCents += desvio;
    doc.itens[0].totalItemCents += desvio;
    doc.totais.aPagarCents += desvio;
    expect(recusa(() => corpo(doc))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'itens[0].impostos.cbs' });
  });

  it('com redução, a conta usa a alíquota efetiva', () => {
    const doc = venda2027('V12');
    doc.itens[1].impostos[1].valorCents += 1;
    doc.itens[1].totalItemCents += 1;
    doc.totais.aPagarCents += 1;
    expect(recusa(() => corpo(doc)).field).toBe('itens[1].impostos.cbs');
    doc.itens[1].ajusteCentavo = ['cbs'];
    doc.identificacao.pagamentos[0].valorCents += 1;
    expect(corpo(doc).total.vNFTot_cents).toBe(91_001);
  });
});

describe('os totais têm de ser os do motor', () => {
  it.each<[string, (doc: Json) => void, string]>([
    ['CBS e IBS cobrados sem o total a pagar', (doc) => { delete doc.totais.aPagarCents; }, 'totais.aPagarCents'],
    ['total a pagar diferente da soma', (doc) => { doc.totais.aPagarCents -= 1; }, 'totais.aPagarCents'],
    ['total do item diferente da soma', (doc) => { doc.itens[0].totalItemCents -= 1; }, 'itens[0].totalItemCents'],
  ])('%s: recusa', (_nome, mudar, field) => {
    const doc = venda2027('V02');
    mudar(doc);
    expect(recusa(() => corpo(doc))).toMatchObject({ reason: 'FISCAL_TRANSLATION_TOTALS_MISMATCH', field });
  });

  it('total a pagar em nota que não cobra CBS nem IBS: recusa', () => {
    const doc = guiaUnica('1', VIRADA.primeiro);
    doc.totais.aPagarCents = 100_001;
    expect(recusa(() => corpo(doc)).field).toBe('totais.aPagarCents');
  });
});

describe('V27, NFC-e: pagamento e troco sobre o vNFTot', () => {
  it('89,95 + 199,90, 150,00 em dinheiro e 150,00 no Pix: troco de 10,15', () => {
    const { vNFCents, vNFTotCents, trocoCents } = K1['V27']!;
    const body = corpo(caixa2027(), false);
    expect(body.total).toMatchObject({ vNF_cents: vNFCents, vNFTot_cents: vNFTotCents });
    expect(pagos(body)).toEqual([15_000, 15_000]);
    expect(body.pag.vTroco_cents).toBe(trocoCents);
    // O PIS e a COFINS só são obrigatórios no modelo 55 (Q01-20 e S01-20): a NFC-e sai sem eles mesmo sem o emissor declarar.
    expect(body.itens[0]).not.toHaveProperty('PIS');
  });

  it.each([1_014, 1_016])('troco de %i centavos não fecha: recusa', (troco) => {
    const doc = caixa2027();
    doc.identificacao.trocoCents = troco;
    expect(recusa(() => corpo(doc))).toMatchObject({ field: 'identificacao.trocoCents' });
  });
});

describe('PIS e COFINS extintos (LC 214, art. 542)', () => {
  it('o emissor ainda não declara que aceita a NF-e sem os grupos: o regime normal recusa e diz por quê', () => {
    expect(recusa(() => corpo(venda2027('V02'), false))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'tributosExtintos', message: expect.stringMatching(/PIS.*COFINS.*emissor/u) as string });
  });

  it('Simples e MEI: CST 49 zerado enquanto o emissor não declara; depois, sem os grupos', () => {
    for (const crt of ['1', '4'] as const) {
      const doc = { ...guiaUnica(crt, VIRADA.primeiro), tributosExtintos: ['pis', 'cofins'] };
      expect(corpo(doc, false).itens[0]).toMatchObject({ PIS: { CST: '49', vPIS_cents: 0 }, COFINS: { CST: '49', vCOFINS_cents: 0 } });
      expect(corpo(doc, true).itens[0]).not.toHaveProperty('PIS');
    }
  });

  it('PIS calculado em nota que diz que ele acabou: recusa; só um dos dois extinto também', () => {
    const doc = venda2027('V02');
    doc.itens[0].impostos.push({ tipo: 'pis', cst: '01', baseCents: 100, aliquotaPpm: 16_500, valorCents: 2, informativo: false, retido: false, regra: 'pis.SINTETICO@v1' });
    expect(recusa(() => corpo(doc)).field).toBe('itens[0].impostos.pis');
    expect(recusa(() => corpo({ ...venda2027('V02'), tributosExtintos: ['pis'] })).field).toBe('tributosExtintos');
  });
});

describe('V32: Simples na guia única e MEI, dos dois lados da virada', () => {
  it.each([VIRADA.ultimo, VIRADA.primeiro])('CRT 1 em %s: só CST e cClassTrib, sem valores, sem vItem e sem vNFTot; paga 1.000,00', (data) => {
    const body = corpo(guiaUnica('1', data), false);
    expect(body.itens[0].IBSCBS).toEqual({ CST: '000', cClassTrib: '000001' });
    expect(body.itens[0]).not.toHaveProperty('vItem_cents');
    expect(body.total).not.toHaveProperty('vNFTot_cents');
    expect([body.total.vNF_cents, ...pagos(body)]).toEqual([100_000, 100_000]);
  });

  it('MEI em 31/12/2026: a nota segue como sempre foi, com CST e cClassTrib', () => {
    const body = corpo(guiaUnica('4', VIRADA.ultimo), false);
    expect(body.itens[0].IBSCBS).toEqual({ CST: '000', cClassTrib: '000001' });
    expect(body.itens[0]).not.toHaveProperty('vItem_cents');
    expect(body.total).not.toHaveProperty('vNFTot_cents');
  });

  it('MEI em 01/03/2027: sem o grupo IBSCBS e sem o total dele (NT 2026.005, 2.3)', () => {
    const body = corpo(guiaUnica('4', VIRADA.primeiro), false);
    expect(body.itens[0]).not.toHaveProperty('IBSCBS');
    expect(body.itens[0]).not.toHaveProperty('vItem_cents');
    expect(body.total).not.toHaveProperty('IBSCBSTot');
    expect(body.total).not.toHaveProperty('vNFTot_cents');
  });
});

describe('Simples que paga CBS e IBS por fora (NT 2026.005, 2.1 a 2.3)', () => {
  const porFora = (csosn: string): Json => {
    const doc = guiaUnica('1', VIRADA.primeiro);
    const tributo = (tipo: string, aliquotaPpm: number, valorCents: number) => ({ tipo, cst: '000', baseCents: 100_000, aliquotaPpm, valorCents, informativo: false, retido: false, regra: `${tipo}.SINTETICO@v1` });
    doc.estabelecimento.tpRegimeIbsCbs = '1';
    doc.operacao.impostos.icms.csosn = csosn;
    doc.itens[0].impostos = [tributo('cbs', 104_000, 10_400), tributo('ibs_uf', 500, 50), tributo('ibs_mun', 500, 50)];
    doc.itens[0].totalItemCents = 110_500;
    Object.assign(doc.totais, { aPagarCents: 110_500, liquidoEsperadoCents: 110_500 });
    doc.identificacao.pagamentos[0].valorCents = 110_500;
    return doc;
  };

  it('o emitente declara a opção, o item leva o código da atividade e os valores cheios, e o contrato do emissor aceita', () => {
    const body = corpo(porFora('103'));
    expect(body.emitente).toMatchObject({ crt: '1', tpRegimeIBSCBS: '1' });
    expect(body.itens[0]).toMatchObject({ cAtivSN: '01', vItem_cents: 110_500 });
    expect(tributos(body.itens[0])).toEqual([100_000, 10_400, 50, 50]);
    expect(JSON.stringify(body)).not.toContain('gTribSN');
    expect(body.total).toMatchObject({ vNF_cents: 100_000, vNFTot_cents: 110_500 });
    expect(pagos(body)).toEqual([110_500]);
    expect(() => simuladorConfere(body, 'nfe')).not.toThrow();
    expect(() => simuladorConfere({ ...body, emitente: { ...body.emitente, tpRegimeIBSCBS: undefined } }, 'nfe'), 'valores sem a opção declarada').toThrow();
  });

  it('a guia única e o regime normal não declaram opção nenhuma', () => {
    for (const doc of [guiaUnica('1', VIRADA.primeiro), venda2027('V02')]) expect(corpo(doc).emitente).not.toHaveProperty('tpRegimeIBSCBS');
    expect(corpo(venda2027('V02')).itens[0]).not.toHaveProperty('cAtivSN');
  });

  it('opção declarada em nota de quem não é do Simples: recusa', () => {
    const doc = venda2027('V02');
    doc.estabelecimento.tpRegimeIbsCbs = '1';
    expect(recusa(() => corpo(doc))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'estabelecimento.tpRegimeIbsCbs' });
  });

  it.each(['devolucao', 'complementar'] as const)('%s de quem paga por fora: recusa com o motivo; a mesma nota sem a opção não para aqui', (finalidade) => {
    const { referencias, tipoOperacao, origem } = dz23Referenciado(finalidade) as Json;
    const doc: Json = { ...porFora('103'), finalidade, referencias, tipoOperacao, origem };
    expect(recusa(() => corpo(doc, false))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'estabelecimento.tpRegimeIbsCbs', message: expect.stringMatching(/devolução nem complementar.*Fale com o contador/su) });
    delete doc.estabelecimento.tpRegimeIbsCbs;
    let campo: unknown;
    try { corpo(doc, false); } catch (error) { campo = (error as Json).field; }
    expect(campo).not.toBe('estabelecimento.tpRegimeIbsCbs');
  });
});

describe('total do item e da nota sem imposto cobrado (NT 2025.002 v1.62, VB01-05, VB01-10 e W60-05: homologação 29/03/2027, produção 26/04/2027)', () => {
  const VESPERA = '2027-03-28';
  const DESDE = '2027-03-29';
  const totais = (body: Json) => [body.itens.map((item: Json) => item.vItem_cents), body.total.vNF_cents, body.total.vNFTot_cents];
  const devolucaoDe2026 = (data: string) => {
    const doc = comData(dz23Referenciado('devolucao', { cfop: '1202', itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000, pis: false, reforma: true }] }) as Json, data);
    doc.operacao.impostos.pisCofins.cst = '98';
    return doc;
  };

  it('Simples na guia única: os dois totais iguais ao preço, e o pagamento também', () => {
    const montar = (data: string) => corpo(guiaUnica('1', data), false);
    expect(totais(montar(VESPERA))).toEqual([[undefined], 100_000, undefined]);
    for (const data of [DESDE, '2027-04-27']) {
      const body = montar(data);
      expect(totais(body), data).toEqual([[100_000], 100_000, 100_000]);
      expect(pagos(body), data).toEqual([100_000]);
      expect(() => simuladorConfere(body, 'nfe'), data).not.toThrow();
    }
  });

  it('MEI não leva o grupo nem os totais dele', () => {
    expect(totais(corpo(guiaUnica('4', '2027-04-27'), false))).toEqual([[undefined], 100_000, undefined]);
  });

  it('devolução de nota de 2026: o total da nota soma o CBS e o IBS destacados na original, e o vNF continua o valor devolvido', () => {
    expect(totais(corpo(devolucaoDe2026(VESPERA), false))).toEqual([[undefined], 100_000, undefined]);
    const body = corpo(devolucaoDe2026(DESDE), false);
    const { gCBS, vIBS_cents: ibs } = body.itens[0].IBSCBS.gIBSCBS;
    expect(totais(body)).toEqual([[100_000 + gCBS.vCBS_cents + ibs], 100_000, 100_000 + gCBS.vCBS_cents + ibs]);
    expect(body.pag.detPag).toEqual([{ indPag: '0', tPag: '90', vPag_cents: 0 }]);
    expect(() => simuladorConfere(body, 'nfe')).not.toThrow();
  });
});

describe('código da atividade do Simples na guia única (NT 2026.005 v1.01, 2.2 e 2.3, cAtivSN)', () => {
  const SEM_CODIGO = undefined;
  const venda = (mudar: (doc: Json) => void = () => undefined, data = '2027-01-02', crt: '1' | '4' = '1'): Json => {
    const doc = guiaUnica(crt, data);
    mudar(doc);
    return doc;
  };
  const codigo = (doc: Json) => corpo(doc).itens[0].cAtivSN;

  it('CRT 1: CST, cClassTrib e o código 01 da revenda; sem valores de CBS e IBS e sem gTribSN; o contrato do emissor aceita', () => {
    for (const data of ['2027-01-01', VIRADA.ultimo, VIRADA.primeiro]) {
      const body = corpo(venda(undefined, data));
      expect(body.itens[0], data).toMatchObject({ cAtivSN: '01', IBSCBS: { CST: '000', cClassTrib: '000001' } });
      expect(JSON.stringify(body), data).not.toMatch(/gIBSCBS|gTribSN|tpRegimeIBSCBS/u);
      expect(() => simuladorConfere(body, 'nfe'), data).not.toThrow();
    }
  });

  it('a nota do caixa também leva, e o excesso de sublimite (CRT 2) também', () => {
    expect(codigo(guiaUnica('1', '2027-01-02', { modelo: 'nfce', destinatario: 'nao_identificado' }))).toBe('01');
    const excesso = comData(dz23Documento({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000 }] }) as Json, '2027-01-02');
    excesso.estabelecimento = { ...excesso.estabelecimento, crt: '2', regime: 'simples_excesso_sublimite' };
    expect(codigo(excesso)).toBe('01');
  });

  it.each(['5101', '5102', '5103', '5104', '5105', '5106', '5401', '5402', '5403', '5405', '6101', '6102', '6404'])('CFOP %s, venda de mercadoria: 01', (cfop) => {
    expect(codigo(venda((doc) => { doc.itens[0].cfop = cfop; }))).toBe('01');
  });

  it.each(['5152', '5910', '5915', '5949', '5929', '7102'])('CFOP %s não diz qual é a atividade: a nota vai sem o código', (cfop) => {
    expect(codigo(venda((doc) => { doc.itens[0].cfop = cfop; }))).toBe(SEM_CODIGO);
  });

  it('no Amazonas, produção própria pode ser do Anexo II e vai sem o código; a revenda é 01', () => {
    const doAmazonas = (cfop: string) => venda((doc) => { doc.estabelecimento.uf = 'AM'; doc.destinatario.uf = 'AM'; doc.itens[0].cfop = cfop; });
    expect([codigo(doAmazonas('5101')), codigo(doAmazonas('5401')), codigo(doAmazonas('5102'))]).toEqual([SEM_CODIGO, SEM_CODIGO, '01']);
  });

  it('operação sem incidência (CST 410) e devolução: sem o código', () => {
    expect(codigo(venda((doc) => { doc.itens[0].reforma = { cst: '410', cClassTrib: '410001' }; }))).toBe(SEM_CODIGO);
    const { finalidade, referencias, tipoOperacao, origem } = dz23Referenciado('devolucao') as Json;
    expect(codigo(venda((doc) => Object.assign(doc, { finalidade, referencias, tipoOperacao, origem })))).toBe(SEM_CODIGO);
  });

  it('MEI não informa, e a nota de 2026 sai como sempre saiu', () => {
    expect(codigo(venda(undefined, '2027-01-02', '4'))).toBe(SEM_CODIGO);
    expect(codigo(venda(undefined, '2026-12-31'))).toBe(SEM_CODIGO);
  });
});

describe('devolução', () => {
  const referenciar = (doc: Json): Json => {
    const { finalidade, referencias, tipoOperacao, origem } = dz23Referenciado('devolucao') as Json;
    return { ...doc, finalidade, referencias, tipoOperacao, origem };
  };

  it('de nota de 2027: vItem e vNFTot com CBS e IBS, PIS e COFINS zerados com CST 98, sem pagamento', () => {
    const doc = referenciar(venda2027('V02'));
    delete doc.tributosExtintos;
    doc.operacao.impostos.pisCofins.cst = '98';
    const body = corpo(doc, false);
    expect(body.total).toMatchObject({ vNF_cents: 92_072, vNFTot_cents: 100_000 });
    expect(body.pag.detPag).toEqual([{ indPag: '0', tPag: '90', vPag_cents: 0 }]);
    expect(body.itens[0].PIS).toMatchObject({ CST: '98', vPIS_cents: 0 });
  });

  it('parcial que acerta a soma com a original: 1 centavo passa sem declarar; 2 não', () => {
    const doc = referenciar(venda2027('V02'));
    const mais1 = () => {
      doc.itens[0].impostos[1].valorCents += 1;
      doc.itens[0].totalItemCents += 1;
      doc.totais.aPagarCents += 1;
    };
    mais1();
    expect(corpo(doc).total.vNFTot_cents).toBe(100_001);
    mais1();
    expect(recusa(() => corpo(doc)).field).toBe('itens[0].impostos.cbs');
  });

  it('em 2027, de nota de 2026: CBS e IBS só destacados, sem vItem e sem vNFTot', () => {
    const doc = comData(dz23Referenciado('devolucao', { itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000, pis: false, reforma: true }] }) as Json, VIRADA.primeiro);
    doc.operacao.impostos.pisCofins.cst = '98';
    const body = corpo(doc, false);
    expect(body.itens[0].IBSCBS.gIBSCBS.gCBS.pCBS_ppm).toBe(9_000);
    expect(body.itens[0]).not.toHaveProperty('vItem_cents');
    expect(body.total).not.toHaveProperty('vNFTot_cents');
  });
});

describe('Focus: a nota de 2027 é recusada antes de enviar', () => {
  it.each<[string, () => Json]>([['regime normal', () => venda2027('V02')], ['caixa', caixa2027], ['Simples', () => guiaUnica('1', VIRADA.primeiro)]])('%s', async (_nome, doc) => {
    const nota = doc();
    await expect(translateDz23ToFocus(nota, nota.modelo, FOCUS)).rejects.toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', message: expect.stringMatching(/Focus.*emissor fiscal|IBS\/CBS/u) as string });
  });
});

describe('2026 sai igual, byte a byte (retrato tirado antes da B2)', () => {
  const REFORMA = { quantidade: '1', unitario: 100_000, icmsPpm: 180_000, reforma: true };
  // R27-B6: a parte da NF-e em cada parcela já vem da origem; o corpo enviado é o mesmo do retrato.
  const MISTA = [{ forma: 'dinheiro', valorCents: 58_100, vencimento: '2026-12-10' }, { forma: 'boleto', valorCents: 58_100, vencimento: '2027-03-10' }];
  it.each<[string, () => Record<string, unknown>, string, string]>([
    ['NF-e padrão', () => dz23Documento(), '7c0341389bb408d9bbda857090b6a97bc1acae794ab84b96dfd9a886ad4fe116', '21663bbb626789519ee34414f326dc966ea7c4e742d2a4029c3b21d51d55a4ff'],
    ['NF-e com CBS e IBS destacados', () => dz23Documento({ itens: [REFORMA] }), '0dc5f31da0fe8466012de95f1c955219eba1b5ad7af7d6b27db3f743e9dcdae4', '6f65f76fdd7609ea3f563a970f192434313a2c991cc7790cda8e360e362a7107'],
    ['NF-e do Simples', () => dz23Documento({ simples: true, itens: [{ quantidade: '1', unitario: 10_000, pis: false }] }), 'ac0b2b69be3b3e4bdc94d529c0266108e5bf7fb72c09dfff89234e04562185a8', '2affacb93b1ef08d901a8bd2e136ac58e3f9ad0e073c1ab37dda3d4815c2e19b'],
    ['NFC-e', () => dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado', itens: [REFORMA] }), '8cf29263e2c7b14def0fefe07aabaff989312efb2d209d6cc54328a318050a4d', 'f509afe99c82c6ad4d826fb70b7c2019d5d7408a0453536919008aaafb99e4b8'],
    ['venda mista', () => dz23Documento({ pagamentos: MISTA }), 'c99c9f5ea8ac393a75ae2b2443b59ede2b117a5a9b2eea8a2c043f6ef3eda82e', 'fd49993ba9c658c5a9ede9a686f4761f16882ea70a5f8d56d472c4e896b8de9f'],
    ['devolução', () => dz23Referenciado('devolucao', { itens: [REFORMA] }), '414876e6c4517d8f7fdcf6608b4eaac1e12467b6931cf79a06bd62b226fa5040', '35588f6a8af26d0755bd69de90b45e45bce9c42db304db18cb4c4140bdd8608c'],
    ['complementar', () => dz23Referenciado('complementar', { itens: [REFORMA] }), '5a3882b1a5b9c57f4b33ba8824b91a8efb20e6b5cc191c8f904348cd0c2cf4db', 'f1c4bb3445a3656bc306d3e1eb41734e5c9c1ee61ef25e83141e12a9d8322d97'],
  ])('%s', async (_nome, criar, openNotas, focus) => {
    const doc = criar() as Json;
    expect(sha(corpo(doc, false))).toBe(openNotas);
    expect(sha(await translateDz23ToFocus(doc, doc.modelo, FOCUS))).toBe(focus);
  });
});

describe('do motor ao documento interno (compositor)', () => {
  const SCOPE = { tenantId: TENANT, companyId: COMPANY };
  async function compor(factDate: string, options: { crt?: '1' | '4'; porFora?: true; soDestaque?: true } = {}): Promise<{ documento: Json; totals: Json }> {
    const repository = catalogRepository();
    recordScenarioRules(repository, [
      { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
      { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null, etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'],
        motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
    ]);
    const context = fakePreviewContext();
    const { crt, porFora } = options;
    context.state.operations.set(OPERATION_ID, operationFor({ pisCofins: { cst: crt ? '49' : '01' }, ibsCbs: { cstIbsCbs: '000', cclasstrib: '000001' }, icms: crt ? { cst: null, csosn: porFora ? '500' : '102' } : { cst: '00' } }));
    if (crt) context.state.profiles.set(MATRIZ, profileFor(MATRIZ, { regime: crt === '4' ? 'mei' : 'simples_nacional', crt, pisCofinsRegime: 'simples', ibsCbsRegime: porFora ? 'simples_hibrido' : 'simples' }));
    const service = new FiscalPreviewService({ context, resolver: resolverOf(repository, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock: { now: () => new Date('2027-03-20T12:00:00.000Z') } });
    const fiscal = { operationRuleId: OPERATION_ID, recipient: { kind: 'pj', uf: 'SP', cityIbge: '3550308', icmsTaxpayer: '1', finalConsumer: false },
      header: { freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 0 },
      items: [{ itemId: 'mesa', description: 'Mesa SINTETICO', ncm: '94036000', cest: null, origin: 0, nbs: null, lc116: null, cclasstrib: null, indOp: null, quantity: '1', unitCents: 92_072, discountCents: 0, selectiveTaxTrigger: false }] };
    if (options.soDestaque) {
      const preview = service.preview.bind(service);
      service.preview = async (...args) => {
        const pronta = structuredClone(await preview(...args));
        for (const item of pronta.result.items) for (const line of item.taxes) line.informative = true;
        return pronta;
      };
    }
    const { document, totals } = await createTaxFiscalDocumentComposer(service).compose(null, { scope: SCOPE, actorId: 'financeiro-1', type: 'nfe', purpose: 'normal', establishmentId: MATRIZ,
      knownAt: new Date('2027-03-20T12:00:00.000Z'), origin: { kind: 'manual', id: '22222222-2222-4222-8222-222222222222', ownerUserId: 'financeiro-1', factDate, recipientPartyId: null, referencedDocumentId: null, payload: { fiscal } } });
    return { documento: document as Json, totals: totals as unknown as Json };
  }
  const NOVOS = (documento: Json) => [documento.tributosExtintos, documento.motorCalculo, documento.totais.aPagarCents, documento.itens[0].totalItemCents];

  it('V02 em 01/03/2027: total a pagar, total do item, tributos extintos e a versão do motor', async () => {
    const { documento, totals } = await compor(VIRADA.primeiro);
    expect(NOVOS(documento)).toEqual([['pis', 'cofins'], 'fiscal-engine:v2', 100_000, 100_000]);
    expect(totals).toEqual({ documentCents: 92_072, payableCents: 100_000, withheldCents: 0, expectedNetCents: 100_000 });
  });

  it('28/02/2027: nenhum campo novo', async () => {
    const { documento, totals } = await compor(VIRADA.ultimo);
    for (const [onde, campo] of [[documento, 'tributosExtintos'], [documento, 'motorCalculo'], [documento.totais, 'aPagarCents'], [documento.itens[0], 'totalItemCents'], [totals, 'payableCents']] as Array<[Json, string]>) {
      expect(onde).not.toHaveProperty(campo);
    }
  });

  it('Simples por fora: em 01/03/2027 a nota declara a opção e cobra; em 28/02/2027 não tem nada disso', async () => {
    const { documento, totals } = await compor(VIRADA.primeiro, { crt: '1', porFora: true });
    expect(documento.estabelecimento.tpRegimeIbsCbs).toBe('1');
    expect(NOVOS(documento)).toEqual([undefined, 'fiscal-engine:v2', 101_739, 101_739]);
    expect(totals).toMatchObject({ documentCents: 92_072, payableCents: 101_739 });
    for (const { documento: outro } of [await compor(VIRADA.ultimo, { crt: '1', porFora: true }), await compor(VIRADA.primeiro, { crt: '1' }), await compor(VIRADA.primeiro)]) {
      expect(outro.estabelecimento).not.toHaveProperty('tpRegimeIbsCbs');
    }
  });

  it('Simples por fora com CBS e IBS só em destaque, sem cobrar: a nota não declara a opção', async () => {
    const { documento } = await compor(VIRADA.primeiro, { crt: '1', porFora: true, soDestaque: true });
    expect((documento.itens[0].impostos as Json[]).filter((linha) => linha.tipo === 'cbs')).toEqual([expect.objectContaining({ informativo: true })]);
    expect(documento.estabelecimento).not.toHaveProperty('tpRegimeIbsCbs');
  });

  it.each(['1', '4'] as const)('CRT %s em 01/03/2027: sem total a pagar, e a nota fecha no preço', async (crt) => {
    const { documento, totals } = await compor(VIRADA.primeiro, { crt });
    expect(documento.motorCalculo).toBe('fiscal-engine:v2');
    expect((await compor(VIRADA.ultimo, { crt })).documento).not.toHaveProperty('motorCalculo');
    expect(documento.totais).not.toHaveProperty('aPagarCents');
    expect(documento.itens[0]).not.toHaveProperty('totalItemCents');
    expect(totals).toEqual({ documentCents: 92_072, withheldCents: 0, expectedNetCents: 92_072 });
  });
});
