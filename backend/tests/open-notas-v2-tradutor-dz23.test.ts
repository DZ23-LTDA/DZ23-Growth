import { describe, expect, it } from 'vitest';

import { taxOf } from '../shared/src/fiscal-math.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/envelope.mapper.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { FiscalTranslationError, isDz23FiscalDocument } from '../api/src/fiscal/providers/translation/dz23-document.js';
import {
  CALCULO_ID_SINTETICO,
  CHAVE_ORIGINAL_SINTETICA,
  CNPJ_CLIENTE_SINTETICO,
  CNPJ_EMITENTE_SINTETICO,
  CPF_CLIENTE_SINTETICO,
  dz23Documento,
  dz23Referenciado,
} from './fixtures/dz23-documento-fiscal.js';

import type { DocumentKind } from '../api/src/fiscal/providers/index.js';

/*
 * Tradutor `dz23-documento-fiscal/1` → envelope v2 do open_notas_br (ONB-010 a 015, ONB-100 a 102, ONB-110, ONB-120 e
 * ONB-132) para NF-e, NFC-e, NFS-e municipal e NFS-e Nacional. Cada corpo traduzido passa nas MESMAS conferências que o
 * adaptador faz antes de enviar (`toOpenNotasV2`: unidades, obrigatórios, totais = soma dos itens, base × alíquota).
 * Dados SINTETICOS.
 */
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste
const REF = 'R'.repeat(31) + '1';

function translate(doc: Record<string, unknown>, model: DocumentKind): Json {
  return translateDz23ToOpenNotasV2(doc, model) as Json;
}

/** O corpo final que vai ao open_notas_br (com todas as conferências do contrato). */
function envelope(doc: Record<string, unknown>, model: DocumentKind, environment: 'simulacao' | 'homologacao' | 'producao' = 'simulacao'): Json {
  return toOpenNotasV2(translate(doc, model), model, { reference: REF, replaces: null, environment }) as unknown as Json;
}

function failure(run: () => unknown): FiscalTranslationError {
  try {
    run();
  } catch (error) {
    if (error instanceof FiscalTranslationError) return error;
    throw error;
  }
  throw new Error('esperava FiscalTranslationError');
}

describe('dz23-documento-fiscal/1 → open_notas_br v2: NF-e (55)', () => {
  it('reconhece o formato interno', () => {
    expect(isDz23FiscalDocument(dz23Documento())).toBe(true);
    expect(isDz23FiscalDocument({ calculo: { id: CALCULO_ID_SINTETICO }, dhEmi: 'x', emitente: {}, documento: {} })).toBe(false);
  });

  it('venda simples (regime normal): ide, emitente, destinatário PJ, itens, ICMS00, PIS/COFINS, frete, pagamento e totais', () => {
    const body = envelope(dz23Documento(), 'nfe', 'homologacao');
    expect(body).toMatchObject({ referencia: REF, ambiente: 'homologacao', calculo: { id: CALCULO_ID_SINTETICO }, dhEmi: '2026-12-10T09:00:00-03:00' });
    expect(body.emitente).toMatchObject({
      CNPJ: CNPJ_EMITENTE_SINTETICO, xNome: 'Matriz SINTETICO Ltda', IE: '110042490114', IM: '12345', CRT: '3',
      enderEmit: { xLgr: 'Rua SINTETICO', nro: '1', xBairro: 'Centro', cMun: '3550308', UF: 'SP', CEP: '01001000' },
    });
    const { ide, dest, det, total, transp, pag, infAdic } = body.documento;
    expect(ide).toEqual({
      cUF: '35', natOp: 'Venda de mercadoria SINTETICO', mod: '55', tpNF: '1', idDest: '1', cMunFG: '3550308', tpImp: '1', tpEmis: '1', finNFe: '1',
      indFinal: '0', indPres: '9', indIntermed: '0', procEmi: '0', verProc: 'DZ23-F4',
    });
    expect(dest).toEqual({
      CNPJ: CNPJ_CLIENTE_SINTETICO, xNome: 'Cliente Contribuinte SINTETICO', indIEDest: '1', IE: '110042490114', email: 'cliente@sintetico.invalid',
      enderDest: { xLgr: 'Rua A SINTETICO', nro: '10', xCpl: 'Sala 2', xBairro: 'Centro', cMun: '3550308', UF: 'SP', CEP: '01001000' },
    });
    expect(det).toHaveLength(2);
    expect(det[0]).toEqual({
      nItem: 1,
      prod: {
        cProd: 'SKU-1', cEAN: 'SEM GTIN', xProd: 'Produto SINTETICO 1', NCM: '94036000', CFOP: '5102', uCom: 'UN', qCom_dec: '2.0000', vUnCom_cents: 50_000,
        vProd_cents: 100_000, cEANTrib: 'SEM GTIN', uTrib: 'UN', qTrib_dec: '2.0000', vUnTrib_cents: 50_000, vFrete_cents: 1_000, vDesc_cents: 200, indTot: '1',
      },
      imposto: {
        ICMS: { ICMS00: { orig: '0', CST: '00', modBC: '3', vBC_cents: 100_800, pICMS_ppm: 180_000, vICMS_cents: taxOf(100_800, 180_000) } },
        PIS: { PISAliq: { CST: '01', vBC_cents: 100_800, pPIS_ppm: 16_500, vPIS_cents: taxOf(100_800, 16_500) } },
        COFINS: { COFINSAliq: { CST: '01', vBC_cents: 100_800, pCOFINS_ppm: 76_000, vCOFINS_cents: taxOf(100_800, 76_000) } },
      },
    });
    expect(det[1].prod).toMatchObject({ qCom_dec: '1.5000', vUnCom_cents: 10_000, vProd_cents: 15_000, vFrete_cents: 500, vDesc_cents: 100 });
    expect(total.ICMSTot).toMatchObject({ vProd_cents: 115_000, vFrete_cents: 1_500, vDesc_cents: 300, vSeg_cents: 0, vOutro_cents: 0, vNF_cents: 116_200,
      vBC_cents: 116_200, vICMS_cents: taxOf(100_800, 180_000) + taxOf(15_400, 180_000) });
    expect(transp).toEqual({ modFrete: '0' });
    expect(pag).toEqual({ detPag: [{ indPag: '0', tPag: '17', vPag_cents: 116_200, card: { tpIntegra: '2' } }] });
    expect(infAdic).toEqual({ infCpl: 'Pedido SINTETICO 42' });
  });

  it('é determinístico (a reemissão com a mesma referência manda o mesmo corpo)', () => {
    expect(translate(dz23Documento(), 'nfe')).toEqual(translate(dz23Documento(), 'nfe'));
  });

  it('Simples Nacional: CRT 1, CSOSN 102 sem linha de ICMS e CSOSN 101 com o crédito; PIS/COFINS CST 49 em PISOutr', () => {
    const body = envelope(dz23Documento({ simples: true, itens: [{ quantidade: '1', unitario: 10_000, pis: false }, { quantidade: '1', unitario: 20_000, creditoSnPpm: 12_500, pis: false }] }), 'nfe');
    expect(body.emitente.CRT).toBe('1');
    expect(body.documento.det[0].imposto.ICMS).toEqual({ ICMSSN102: { orig: '0', CSOSN: '102' } });
    expect(body.documento.det[1].imposto.ICMS).toEqual({ ICMSSN101: { orig: '0', CSOSN: '101', pCredSN_ppm: 12_500, vCredICMSSN_cents: taxOf(20_000, 12_500) } });
    expect(body.documento.det[0].imposto.PIS).toEqual({ PISOutr: { CST: '49', vBC_cents: 0, pPIS_ppm: 0, vPIS_cents: 0 } });
    expect(body.documento.det[0].imposto.COFINS).toEqual({ COFINSOutr: { CST: '49', vBC_cents: 0, pCOFINS_ppm: 0, vCOFINS_cents: 0 } });
    expect(body.documento.total.ICMSTot).toMatchObject({ vBC_cents: 0, vICMS_cents: 0, vNF_cents: 30_000 });
  });

  it('Reforma: IBSCBS por item (CST, cClassTrib, gIBSUF, gIBSMun, gCBS) e IBSCBSTot = soma dos itens', () => {
    const body = envelope(dz23Documento({ itens: [{ quantidade: '1', unitario: 100_000, icmsPpm: 180_000, reforma: true }] }), 'nfe');
    const ibs = body.documento.det[0].imposto.IBSCBS;
    const base = 100_000 - taxOf(100_000, 180_000) - taxOf(100_000, 16_500) - taxOf(100_000, 76_000);
    expect(ibs).toEqual({
      CST: '000', cClassTrib: '000001',
      gIBSCBS: {
        vBC_cents: base, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: taxOf(base, 1_000) }, gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 },
        vIBS_cents: taxOf(base, 1_000), gCBS: { pCBS_ppm: 9_000, vCBS_cents: taxOf(base, 9_000) },
      },
    });
    expect(body.documento.total.IBSCBSTot).toEqual({
      vBCIBSCBS_cents: base,
      gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: taxOf(base, 1_000) }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 },
        vIBS_cents: taxOf(base, 1_000) },
      gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: taxOf(base, 9_000) },
    });
  });

  it('Reforma sem destaque (CST sem valores, ex.: imunidade): IBSCBS só com CST e cClassTrib e IBSCBSTot zerado', () => {
    const doc = dz23Documento() as Json;
    doc.itens[0].reforma = { cst: '410', cClassTrib: '410001' };
    const body = envelope(doc, 'nfe');
    expect(body.documento.det[0].imposto.IBSCBS).toEqual({ CST: '410', cClassTrib: '410001' });
    expect(body.documento.total.IBSCBSTot).toMatchObject({ vBCIBSCBS_cents: 0, gCBS: { vCBS_cents: 0 } });
  });

  it('operação interestadual com consumidor final PF: idDest 2, indFinal 1, indIEDest 9 e CPF', () => {
    const body = envelope(dz23Documento({ destinatario: 'pf', ufDestino: 'GO' }), 'nfe');
    expect(body.documento.ide).toMatchObject({ idDest: '2', indFinal: '1' });
    expect(body.documento.dest).toMatchObject({ CPF: CPF_CLIENTE_SINTETICO, indIEDest: '9', enderDest: { cMun: '5208707', UF: 'GO' } });
    expect(body.documento.dest.IE).toBeUndefined();
  });

  it('devolução: finNFe 4, tpNF 0, NFref com a chave da original e pagamento 90 (sem pagamento)', () => {
    const body = envelope(dz23Referenciado('devolucao'), 'nfe');
    expect(body.documento.ide).toMatchObject({ finNFe: '4', tpNF: '0', NFref: [{ refNFe: CHAVE_ORIGINAL_SINTETICA }] });
    expect(body.documento.pag).toEqual({ detPag: [{ indPag: '0', tPag: '90', vPag_cents: 0 }] });
  });

  it('complementar: finNFe 2, NFref, indPres 0 e o motivo nas informações complementares', () => {
    const body = envelope(dz23Referenciado('complementar'), 'nfe');
    expect(body.documento.ide).toMatchObject({ finNFe: '2', tpNF: '1', indPres: '0', NFref: [{ refNFe: CHAVE_ORIGINAL_SINTETICA }] });
    expect(body.documento.ide.indIntermed).toBeUndefined();
    expect(body.documento.infAdic.infCpl).toContain('Diferenca de preco SINTETICA');
  });

  it('contingência: o DZ23 sempre pede emissão normal (tpEmis 1); bloco de contingência no documento é recusado (ONB-043)', () => {
    expect(translate(dz23Documento(), 'nfe').documento.ide.tpEmis).toBe('1');
    const error = failure(() => translate({ ...dz23Documento(), contingencia: { modalidade: 'svc', dhCont: '2026-12-10T09:00:00-03:00', xJust: 'SEFAZ fora SINTETICO' } }, 'nfe'));
    expect(error).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'contingencia', code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', mayHaveReachedProvider: false });
  });

  it('pagamento parcelado: as parcelas que somam a nota passam como vieram (quem rateia a venda mista é a origem), a prazo = indPag 1', () => {
    const doc = dz23Documento({ pagamentos: [
      { forma: 'boleto', valorCents: 58_099, vencimento: '2027-01-10' }, { forma: 'boleto', valorCents: 58_101, vencimento: '2027-02-10' },
    ] });
    const detPag = envelope(doc, 'nfe').documento.pag.detPag as Json[];
    expect(detPag.map((item) => item.tPag)).toEqual(['15', '15']);
    expect(detPag.map((item) => item.indPag)).toEqual(['1', '1']);
    expect(detPag.map((item) => item.vPag_cents)).toEqual([58_099, 58_101]);
  });

  it('dado obrigatório faltando: erro tipado com o campo e a próxima ação, nada é montado', () => {
    const noIdentification = failure(() => translate(dz23Documento({ semIdentificacao: true }), 'nfe'));
    expect(noIdentification).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao', code: 'FISCAL_PROVIDER_REJECTED', mayHaveReachedProvider: false });
    expect(noIdentification.message).toMatch(/FISCAL_TRANSLATION_DATA_MISSING/u);
    expect(noIdentification.message).toMatch(/Nada foi enviado/u);
    const noRecipient = failure(() => translate(dz23Documento({ destinatario: 'nao_identificado' }), 'nfe'));
    expect(noRecipient).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao.destinatario' });
    const doc = dz23Documento() as Json;
    doc.identificacao.emitente.inscricaoEstadual = null;
    expect(failure(() => translate(doc, 'nfe'))).toMatchObject({ field: 'identificacao.emitente.inscricaoEstadual' });
    const noNcm = dz23Documento() as Json;
    noNcm.itens[1].ncm = null;
    expect(failure(() => translate(noNcm, 'nfe'))).toMatchObject({ field: 'itens[1].ncm' });
    const noUnit = dz23Documento() as Json;
    noUnit.identificacao.itens = noUnit.identificacao.itens.slice(0, 1);
    expect(failure(() => translate(noUnit, 'nfe'))).toMatchObject({ field: 'identificacao.itens[linha-2]' });
  });

  it('casos que o documento ainda não leva: recusa clara (ST sem a linha, redução sem o percentual, IPI sem cEnq, IBS/CBS sem gRed, IS, exterior)', () => {
    // ST com a linha e a MVA do motor: `tradutor-dz23-lacunas-motor.test.ts`; CST 10 sem a linha de ST é documento fora do formato.
    const st = dz23Documento() as Json;
    st.itens[0].impostos[0].cst = '10';
    expect(failure(() => translate(st, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'itens[0].impostos.icms' });
    const reduced = dz23Documento() as Json;
    reduced.itens[0].impostos[0].cst = '20';
    expect(failure(() => translate(reduced, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED' });
    const ipi = dz23Documento() as Json;
    ipi.itens[0].impostos.push({ tipo: 'ipi', cst: '50', baseCents: 1, aliquotaPpm: 0, valorCents: 0, informativo: false, retido: false, regra: 'x@v1' });
    // ONB-T13: o IPI vai com o cEnq (fiscal-ipi-cenq.test.ts); sem ele, falta o dado na regra de operação.
    expect(failure(() => translate(ipi, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'itens[0].impostos.ipi' });
    const gRed = dz23Documento({ itens: [{ quantidade: '1', unitario: 10_000, icmsPpm: 180_000, reforma: true }] }) as Json;
    gRed.itens[0].reforma = { cst: '200', cClassTrib: '200001' };
    expect(failure(() => translate(gRed, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'itens[0].reforma' });
    const is = dz23Documento() as Json;
    is.itens[0].impostos.push({ tipo: 'is', cst: null, baseCents: 100, aliquotaPpm: 10_000, valorCents: 1, informativo: false, retido: false, regra: 'is@v1' });
    expect(failure(() => translate(is, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'itens[0].impostos.is' });
    expect(failure(() => translate(dz23Documento({ destinatario: 'exterior' }), 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING',
      field: 'identificacao.destinatario.endereco.paisBacen' }); // ONB-T16: com o país e o NIF, fiscal-exterior.test.ts
  });

  it('total do documento diferente da soma traduzida: recusa antes de enviar', () => {
    const doc = dz23Documento() as Json;
    doc.totais.documentoCents += 1;
    expect(failure(() => translate(doc, 'nfe'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_TOTALS_MISMATCH', field: 'totais.documentoCents' });
  });

  it('modelo do documento diferente do pedido: recusa', () => {
    expect(failure(() => translate(dz23Documento({ modelo: 'nfe' }), 'nfce'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_INVALID', field: 'modelo' });
  });
});

describe('dz23-documento-fiscal/1 → open_notas_br v2: NFC-e (65)', () => {
  it('consumidor não identificado: sem dest, presencial, consumidor final, DANFCE (tpImp 4) e cartão não integrado', () => {
    const doc = dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado', pagamentos: [{ forma: 'cartao_debito', valorCents: 116_200 }] });
    const body = envelope(doc, 'nfce');
    expect(body.documento.dest).toBeUndefined();
    expect(body.documento.ide).toMatchObject({ mod: '65', idDest: '1', indFinal: '1', indPres: '1', tpImp: '4' });
    expect(body.documento.ide.indIntermed).toBeUndefined();
    expect(body.documento.pag.detPag).toEqual([{ indPag: '0', tPag: '04', vPag_cents: 116_200, card: { tpIntegra: '2' } }]);
    expect(() => OPEN_NOTAS_V2_MODELS.nfce.assertTotals(translate(doc, 'nfce'))).not.toThrow();
  });

  it('consumidor identificado pelo CPF: dest só com CPF, nome e indIEDest 9 (sem endereço obrigatório)', () => {
    const doc = dz23Documento({ modelo: 'nfce', destinatario: 'pf' }) as Json;
    doc.identificacao.destinatario.endereco = null;
    const body = envelope(doc, 'nfce');
    expect(body.documento.dest).toEqual({ CPF: CPF_CLIENTE_SINTETICO, xNome: 'Cliente Pessoa SINTETICO', indIEDest: '9', email: 'cliente@sintetico.invalid' });
  });

  it('NFC-e sem forma de pagamento: recusa (o leiaute não aceita "sem pagamento" na NFC-e)', () => {
    expect(failure(() => translate(dz23Documento({ modelo: 'nfce', destinatario: 'nao_identificado', pagamentos: [] }), 'nfce')))
      .toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao.pagamentos' });
  });
});

describe('dz23-documento-fiscal/1 → open_notas_br v2: NFS-e Nacional e municipal (DPS)', () => {
  it('NFS-e Nacional: local de emissão, competência, código do serviço, tomador, ISS, PIS/COFINS e a conferência do que a SEFIN apura', () => {
    const body = envelope(dz23Documento({ modelo: 'nfse_nacional' }), 'nfse_nacional');
    expect(body.emitente).toEqual({
      CNPJ: CNPJ_EMITENTE_SINTETICO, IM: '12345', xNome: 'Matriz SINTETICO Ltda',
      end: { endNac: { cMun: '3550308', CEP: '01001000' }, xLgr: 'Rua SINTETICO', nro: '1', xBairro: 'Centro' },
      regTrib: { opSimpNac: '1', regEspTrib: '0' },
    });
    expect(body.documento).toEqual({
      cLocEmi: '3550308', dCompet: '2026-12-10', tpEmit: '1',
      serv: { locPrest: { cLocPrestacao: '3550308' }, cServ: { cTribNac: '010701', cTribMun: '0107', cNBS: '115021000', xDescServ: 'Servico SINTETICO 1' } },
      toma: {
        CNPJ: CNPJ_CLIENTE_SINTETICO, xNome: 'Cliente Contribuinte SINTETICO', email: 'cliente@sintetico.invalid',
        end: { endNac: { cMun: '3550308', CEP: '01001000' }, xLgr: 'Rua A SINTETICO', nro: '10', xCpl: 'Sala 2', xBairro: 'Centro' },
      },
      valores: {
        vServPrest: { vServ_cents: 150_000 },
        trib: {
          tribMun: { tribISSQN: '1', tpRetISSQN: '1', pAliq_ppm: 20_000 },
          tribFed: { piscofins: { CST: '01', vBCPisCofins_cents: 150_000, pAliqPis_ppm: 6_500, pAliqCofins_ppm: 30_000, vPis_cents: taxOf(150_000, 6_500),
            vCofins_cents: taxOf(150_000, 30_000), tpRetPisCofins: '0' } },
          // Sem tabela de tributos aproximados, o não optante não leva `totTrib` (E0713 recusa o indTotTrib).
        },
      },
    });
    expect(translate(dz23Documento({ modelo: 'nfse_nacional' }), 'nfse_nacional').conferencia_dz23).toEqual({ vBC_cents: 150_000, vISSQN_cents: 3_000 });
  });

  it('NFS-e municipal: o mesmo pedido + o município (cMun) que escolhe o driver', () => {
    const body = envelope(dz23Documento({ modelo: 'nfse' }), 'nfse');
    expect(body.documento.cMun).toBe('3550308');
    expect(body.documento.cLocEmi).toBe('3550308');
  });

  it('ISS retido pelo tomador, desconto incondicionado e Reforma (IBSCBS da DPS com indFinal e cIndOp)', () => {
    const doc = dz23Documento({ modelo: 'nfse_nacional', itens: [{ quantidade: '1', unitario: 150_000, desconto: 10_000, reforma: true,
      servico: { lc116: '0107', nbs: '115021000', issPpm: 50_000, retido: true } }] });
    const body = envelope(doc, 'nfse_nacional');
    expect(body.documento.valores).toMatchObject({ vServPrest: { vServ_cents: 150_000 }, vDescCondIncond: { vDescIncond_cents: 10_000 },
      trib: { tribMun: { tribISSQN: '1', tpRetISSQN: '2', pAliq_ppm: 50_000 } } });
    expect(body.documento.IBSCBS).toEqual({ indFinal: '0', cIndOp: '100301', valores: { trib: { CST: '000', cClassTrib: '000001' } } });
  });

  it('retenções do tomador (PIS, COFINS e CSLL retidos, IRRF e INSS): tpRetPisCofins 3, vRetCSLL, vRetIRRF e vRetCP', () => {
    const doc = dz23Documento({ modelo: 'nfse_nacional' }) as Json;
    const line = (tipo: string, valorCents: number) => ({ tipo, cst: null, baseCents: 150_000, aliquotaPpm: 1, valorCents, informativo: false, retido: true, regra: `${tipo}@v1` });
    doc.itens[0].impostos.push(line('pis_retido', 975), line('cofins_retido', 4_500), line('csll', 1_500), line('irrf', 2_250), line('inss', 16_500));
    const tribFed = envelope(doc, 'nfse_nacional').documento.valores.trib.tribFed;
    expect(tribFed).toMatchObject({ piscofins: { tpRetPisCofins: '3' }, vRetCSLL_cents: 6_975, vRetIRRF_cents: 2_250, vRetCP_cents: 16_500 });
  });

  it('Simples Nacional: opSimpNac 3 e regime de apuração 1; ISS só destacado (sem retenção) vai sem alíquota', () => {
    const doc = dz23Documento({ modelo: 'nfse_nacional', simples: true, itens: [{ quantidade: '1', unitario: 150_000, pis: false,
      servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000, informativo: true } }] });
    const body = envelope(doc, 'nfse_nacional');
    expect(body.emitente.regTrib).toEqual({ opSimpNac: '3', regApTribSN: '1', regEspTrib: '0' });
    expect(body.documento.valores.trib.tribMun).toEqual({ tribISSQN: '1', tpRetISSQN: '1' });
    expect(body.documento.valores.trib.tribFed).toBeUndefined();
  });

  it('dado obrigatório faltando: código de tributação nacional (sem a lista nacional no DZ23), NBS e tomador', () => {
    const noCode = dz23Documento({ modelo: 'nfse_nacional' }) as Json;
    delete noCode.itens[0].codigoTributacaoNacional;
    expect(failure(() => translate(noCode, 'nfse_nacional'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'itens[0].codigoTributacaoNacional' });
    const noNbs = dz23Documento({ modelo: 'nfse' }) as Json;
    noNbs.itens[0].nbs = null;
    expect(failure(() => translate(noNbs, 'nfse'))).toMatchObject({ field: 'itens[0].nbs' });
    expect(failure(() => translate(dz23Documento({ modelo: 'nfse_nacional', destinatario: 'nao_identificado' }), 'nfse_nacional')))
      .toMatchObject({ field: 'identificacao.destinatario' });
    // ONB-T16: tomador no exterior sem o NIF nem o motivo de não ter (com eles: fiscal-exterior.test.ts).
    expect(failure(() => translate(dz23Documento({ modelo: 'nfse_nacional', destinatario: 'exterior' }), 'nfse_nacional')))
      .toMatchObject({ reason: 'FISCAL_TRANSLATION_DATA_MISSING', field: 'identificacao.destinatario.nif' });
  });

  it('vários serviços com códigos diferentes na mesma DPS: recusa (a DPS tem um serviço só)', () => {
    const doc = dz23Documento({ modelo: 'nfse_nacional', itens: [
      { quantidade: '1', unitario: 1_000, servico: { lc116: '0107', nbs: '115021000', issPpm: 20_000 } },
      { quantidade: '1', unitario: 1_000, servico: { lc116: '0108', nbs: '115022000', issPpm: 20_000 } },
    ] });
    expect(failure(() => translate(doc, 'nfse_nacional'))).toMatchObject({ reason: 'FISCAL_TRANSLATION_UNSUPPORTED', field: 'itens' });
  });
});

describe('dinheiro: totais do corpo = soma dos itens (fechamento com rateio de desconto e frete)', () => {
  /** Gerador determinístico (LCG) para os casos de propriedade. */
  function random(seed: number) {
    let state = seed;
    return (max: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state % max;
    };
  }

  it.each(Array.from({ length: 40 }, (_, index) => index + 1))('caso %i: vNF = documentoCents e o contrato confere soma e base × alíquota', (seed) => {
    const next = random(seed);
    const itens = Array.from({ length: 1 + next(6) }, () => ({
      quantidade: `${1 + next(9)}.${String(next(10_000)).padStart(4, '0')}`, unitario: 1 + next(500_000), frete: next(5_000),
      seguro: next(800), outras: next(700), descontoRateado: next(300), desconto: next(200), icmsPpm: [70_000, 120_000, 170_000, 180_000][next(4)]!,
      reforma: next(2) === 0,
    }));
    const doc = dz23Documento({ itens, ufDestino: next(2) === 0 ? 'SP' : 'GO' });
    const body = envelope(doc, 'nfe');
    const icmsTot = body.documento.total.ICMSTot;
    expect(icmsTot.vNF_cents).toBe((doc as Json).totais.documentoCents);
    expect(icmsTot.vProd_cents - icmsTot.vDesc_cents + icmsTot.vFrete_cents + icmsTot.vSeg_cents + icmsTot.vOutro_cents).toBe(icmsTot.vNF_cents);
    const detPag = body.documento.pag.detPag as Json[];
    expect(detPag.reduce((sum, item) => sum + item.vPag_cents, 0)).toBe(icmsTot.vNF_cents);
  });
});
