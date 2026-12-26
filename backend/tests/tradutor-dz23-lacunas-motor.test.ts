import { describe, expect, it } from 'vitest';

import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { dz23Documento } from './fixtures/dz23-documento-fiscal.js';
import { corpoPublico, simuladorConfere } from './helpers/open-notas-contrato.js';

import type { ProviderDocument } from '../api/src/fiscal/providers/fiscal-provider.port.js';

/*
 * Item 4 (F4, tradutor): notas comuns que o tradutor recusava por falta de dado no documento, agora com o que o motor sabe
 * (linha `detalhe`): CST 20 com a redução da regra do ICMS (ONB-T12), DIFAL do Simples (ONB-T17), ICMS-ST com MVA e
 * modalidade 4 — margem de valor agregado (ONB-T11) e IBS/CBS com redução de alíquota, grupo gRed (ONB-T15). O envelope do
 * open_notas_br passa no modelo do cliente e no simulador; o corpo da Focus usa os campos da tabela oficial. SINTETICO.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do documento no teste
const CITIES: Readonly<Record<string, string>> = { 5208707: 'Goiânia', 2927408: 'Salvador', 3550308: 'São Paulo' };
const ctx = { cityName: async (ibge: string) => CITIES[ibge] ?? null, rntrc: null };
const tax = (tipo: string, cst: string | null, baseCents: number, aliquotaPpm: number, valorCents: number, extra: Json = {}) => ({
  tipo, cst, baseCents, aliquotaPpm, valorCents, informativo: false, retido: false, regra: `${tipo}.SINTETICO@v1`, ...extra,
});

/** Envelope v2 conferido como o open_notas_br confere (modelo do cliente do DZ23 e simulador). */
function openNotas(doc: Json): Json {
  const envelope = translateDz23ToOpenNotasV2(doc, 'nfe');
  const documento = envelope.documento as Json;
  const provider = { documento } as unknown as ProviderDocument;
  OPEN_NOTAS_V2_MODELS.nfe.build(provider);
  OPEN_NOTAS_V2_MODELS.nfe.assertTotals(provider);
  // R27-B0: o simulador confere o corpo PUBLICADO pelo emissor, que sai deste envelope.
  simuladorConfere(corpoPublico(toOpenNotasV2(envelope, 'nfe', { reference: 'L'.repeat(32), replaces: null, environment: 'simulacao' }), 'nfe'), 'nfe');
  return documento;
}

/** Um item de R$ 100,00 com ICMS 18 % (linha 0) e PIS/COFINS. */
const single = (spec: Parameters<typeof dz23Documento>[0] = {}) => dz23Documento({ itens: [{ quantidade: '1', unitario: 10_000, icmsPpm: 180_000 }], ...spec }) as Json;

describe('CST 20 com a redução da regra do ICMS (ONB-T12)', () => {
  it('o pRedBC vem da linha do motor quando a regra de operação não traz', async () => {
    const doc = single();
    doc.operacao.impostos.icms.reducaoBasePpm = 0;
    Object.assign(doc.itens[0].impostos[0], { cst: '20', baseCents: 6_667, valorCents: 1_200, detalhe: { reducaoBasePpm: 333_300 } });
    doc.totais.impostos.icms = { baseCents: 6_667, valorCents: 1_200 };
    expect(openNotas(doc).det[0].imposto.ICMS.ICMS20).toMatchObject({ CST: '20', pRedBC_ppm: 333_300, vBC_cents: 6_667, pICMS_ppm: 180_000, vICMS_cents: 1_200 });
    const focus = await translateDz23ToFocus(doc, 'nfe', ctx) as Json;
    expect(focus.items[0]).toMatchObject({ icms_situacao_tributaria: '20', icms_reducao_base_calculo: '33.3300' });
  });
});

describe('DIFAL do Simples (ONB-T17)', () => {
  it('CSOSN 102 com DIFAL: ICMSUFDest com a alíquota interestadual da linha da DIFAL', async () => {
    const doc = dz23Documento({ simples: true, destinatario: 'pf', ufDestino: 'BA', cfop: '6108', itens: [{ quantidade: '1', unitario: 10_000, pis: false }] }) as Json;
    doc.itens[0].impostos.push(tax('icms_difal', null, 10_000, 135_000, 1_350, { detalhe: { aliquotaInterestadualPpm: 70_000 } }));
    const body = openNotas(doc);
    expect(body.ide.idDest).toBe('2');
    expect(body.det[0].imposto.ICMSUFDest).toMatchObject({ vBCUFDest_cents: 10_000, pICMSUFDest_ppm: 205_000, pICMSInter_ppm: 70_000, vICMSUFDest_cents: 1_350 });
    expect(body.total.ICMSTot.vICMSUFDest_cents).toBe(1_350);
    const focus = await translateDz23ToFocus(doc, 'nfe', ctx) as Json;
    expect(focus.items[0]).toMatchObject({ icms_aliquota_interestadual: '7.0000', icms_valor_uf_destino: '13.50' });
  });
});

describe('ICMS-ST com MVA (ONB-T11)', () => {
  const withSt = (cst: string, own: Json | null) => {
    const doc = single(cst.length === 3 ? { simples: true } : {});
    doc.itens[0].impostos = doc.itens[0].impostos.filter((entry: Json) => entry.tipo !== 'icms');
    if (own) doc.itens[0].impostos.unshift(own);
    doc.itens[0].impostos.push(tax('icms_st', cst, 14_000, 180_000, 720, { detalhe: { mvaPpm: 400_000 } }));
    doc.totais.documentoCents += 720;
    doc.totais.liquidoEsperadoCents += 720;
    doc.identificacao.pagamentos[0].valorCents += 720;
    return doc;
  };

  it('CST 10: ICMS10 com modBCST 4 (margem), pMVAST, base e valor da ST; vST soma no vNF', async () => {
    const doc = withSt('10', tax('icms', '10', 10_000, 180_000, 1_800));
    const body = openNotas(doc);
    expect(body.det[0].imposto.ICMS.ICMS10).toMatchObject({ CST: '10', modBC: '3', vBC_cents: 10_000, pICMS_ppm: 180_000, vICMS_cents: 1_800, modBCST: '4',
      pMVAST_ppm: 400_000, vBCST_cents: 14_000, pICMSST_ppm: 180_000, vICMSST_cents: 720 });
    expect(body.total.ICMSTot).toMatchObject({ vBCST_cents: 14_000, vST_cents: 720, vNF_cents: doc.totais.documentoCents });
    const focus = await translateDz23ToFocus(doc, 'nfe', ctx) as Json;
    expect(focus.items[0]).toMatchObject({ icms_modalidade_base_calculo_st: '4', icms_margem_valor_adicionado_st: '40.0000', icms_base_calculo_st: '140.00',
      icms_aliquota_st: '18.0000', icms_valor_st: '7.20' });
    expect(focus).toMatchObject({ icms_base_calculo_st: '140.00', icms_valor_total_st: '7.20' });
  });

  it('CSOSN 201 (crédito + ST) e 202 (só ST) nos grupos do Simples', () => {
    const sn201 = openNotas(withSt('201', tax('icms', '201', 10_000, 25_600, 256, { informativo: true })));
    expect(sn201.det[0].imposto.ICMS.ICMSSN201).toMatchObject({ CSOSN: '201', modBCST: '4', pMVAST_ppm: 400_000, vBCST_cents: 14_000, vICMSST_cents: 720,
      pCredSN_ppm: 25_600, vCredICMSSN_cents: 256 });
    const sn202 = openNotas(withSt('202', null));
    expect(sn202.det[0].imposto.ICMS.ICMSSN202).toMatchObject({ CSOSN: '202', modBCST: '4', vBCST_cents: 14_000, vICMSST_cents: 720 });
  });

  it('ST sem a MVA no documento continua recusando (nada inventado)', () => {
    const doc = withSt('10', tax('icms', '10', 10_000, 180_000, 1_800));
    delete doc.itens[0].impostos.at(-1).detalhe;
    expect(() => translateDz23ToOpenNotasV2(doc, 'nfe')).toThrow(expect.objectContaining({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'itens[0].impostos.icms_st' }));
  });
});

describe('IBS/CBS com redução de alíquota — gRed (ONB-T15)', () => {
  it('CST 200: alíquota cheia, gRed com pRedAliq e pAliqEfet; valor pela efetiva', async () => {
    const doc = dz23Documento({ itens: [{ quantidade: '1', unitario: 10_000, icmsPpm: 180_000, reforma: true }] }) as Json;
    doc.itens[0].reforma = { cst: '200', cClassTrib: '200003' };
    for (const entry of doc.itens[0].impostos as Json[]) {
      if (entry.tipo === 'cbs') Object.assign(entry, { aliquotaPpm: 3_600, valorCents: Math.round(entry.baseCents * 3_600 / 1_000_000), detalhe: { aliquotaCheiaPpm: 9_000, reducaoAliquotaPpm: 600_000 } });
      if (entry.tipo === 'ibs_uf') Object.assign(entry, { aliquotaPpm: 400, valorCents: Math.round(entry.baseCents * 400 / 1_000_000), detalhe: { aliquotaCheiaPpm: 1_000, reducaoAliquotaPpm: 600_000 } });
    }
    const body = openNotas(doc);
    const group = body.det[0].imposto.IBSCBS;
    expect(group).toMatchObject({ CST: '200', cClassTrib: '200003' });
    expect(group.gIBSCBS.gCBS).toMatchObject({ pCBS_ppm: 9_000, gRed: { pRedAliq_ppm: 600_000, pAliqEfet_ppm: 3_600 } });
    expect(group.gIBSCBS.gIBSUF).toMatchObject({ pIBSUF_ppm: 1_000, gRed: { pRedAliq_ppm: 600_000, pAliqEfet_ppm: 400 } });
    const focus = await translateDz23ToFocus(doc, 'nfe', ctx) as Json;
    expect(focus.items[0]).toMatchObject({ cbs_aliquota: '0.9000', cbs_percentual_reducao_aliquota: '60.0000', cbs_aliquota_efetiva: '0.3600',
      ibs_uf_percentual_reducao_aliquota: '60.0000', ibs_uf_aliquota_efetiva: '0.0400' });
  });

  it('CST diferente de 000 sem o detalhe da redução continua recusando', () => {
    const doc = dz23Documento({ itens: [{ quantidade: '1', unitario: 10_000, icmsPpm: 180_000, reforma: true }] }) as Json;
    doc.itens[0].reforma = { cst: '200', cClassTrib: '200003' };
    expect(() => translateDz23ToOpenNotasV2(doc, 'nfe')).toThrow(expect.objectContaining({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'itens[0].reforma' }));
  });
});
