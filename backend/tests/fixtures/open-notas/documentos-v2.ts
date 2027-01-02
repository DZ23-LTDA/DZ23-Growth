/**
 * F4-D3b: documentos SINTÉTICOS no formato que a D4 entrega ao adaptador v2 do `open_notas_br` (ONB-010 a 015):
 * tags do leiaute oficial + sufixo de unidade (`_cents`, `_ppm`, `_dec`), tributos já calculados pelo DZ23 e totais =
 * soma exata dos itens. Os números foram conferidos à mão pela NBR 5891 (empate para o par), por exemplo
 * 150075 × 20000 ppm = 3001,5 → 3002 e 9990 × 250000 ppm = 2497,5 → 2498.
 *
 * Nenhum dado real: CNPJ, chaves, nomes e códigos são SINTETICOS. R27-B0: os municípios são reais (Goiânia e Brasília), porque o contrato
 * publicado do emissor exige o NOME do município e o DZ23 o tira da tabela do IBGE; e cada documento traz o que o contrato exige.
 */
import { accessKeyCheckDigit } from '../../../shared/src/fiscal-keys.js';
import type { DocumentKind } from '../../../api/src/fiscal/providers/index.js';

export const CNPJ_SINTETICO = '11222333000181';
export const CNPJ_SINTETICO_B = '12ABC34501DE35';
export const CALCULO_ID_SINTETICO = '3f2a9c1e-5b7d-4e8f-9a0b-1c2d3e4f5a6b';
/** Goiânia (o endereço é SINTÉTICO; o município tem de existir na tabela do IBGE). */
export const MUNICIPIO_SINTETICO = '5208707';
/** Brasília: destino das viagens. */
export const MUNICIPIO_DESTINO = '5300108';

/** Porto Alegre: a NFCom só tem autorizador na fonte oficial em MG, MS, MT e RS (medido no emissor de verdade, JUNCAO-R27-W1). */
export const MUNICIPIO_NFCOM = '4314902';

type Doc = Record<string, unknown>;

/** Chave de 44 posições SINTÉTICA com DV válido (para documentos referenciados: NF-e transportada, CT-e do MDF-e). */
export function chave44Sintetica(model: string, numero: number, cnpj = CNPJ_SINTETICO): string {
  const base = `522612${cnpj}${model}001${String(numero).padStart(9, '0')}112345678`;
  return `${base}${accessKeyCheckDigit(base)}`;
}

const ENDERECO: Doc = { xLgr: 'Rua SINTETICA', nro: '10', xBairro: 'Centro', cMun: MUNICIPIO_SINTETICO, CEP: '74000000', UF: 'GO' };

function emitente(cnpj: string, model: DocumentKind): Doc {
  if (model === 'dce') return { CNPJ: cnpj, xNome: 'Empresa SINTETICO Ltda' };
  const base: Doc = { CNPJ: cnpj, xNome: 'Empresa SINTETICO Ltda', IE: '100000000', ...(model === 'mdfe' || model === 'nfgas' ? {} : { CRT: '3' }), enderEmit: { ...ENDERECO, ...(model === 'nfcom' ? { cMun: MUNICIPIO_NFCOM, UF: 'RS', CEP: '90010000' } : {}) } };
  // DPS v1.02 (TCRegTrib): situação no Simples e regime especial do prestador.
  return model === 'nfse' || model === 'nfse_nacional' ? { ...base, regTrib: { opSimpNac: '1', regEspTrib: '0' } } : base;
}

function nfeItem(nItem: number, vProd: number, pICMS: number, vICMS: number, vPIS: number, vCOFINS: number, vIBSUF: number, vCBS: number): Doc {
  return {
    nItem,
    prod: {
      cProd: `P${nItem}`, xProd: `Produto SINTETICO ${nItem}`, NCM: '84713012', CFOP: '5102', uCom: 'UN', qCom_dec: '1.0000',
      vUnCom_cents: vProd, vProd_cents: vProd, uTrib: 'UN', qTrib_dec: '1.0000', vUnTrib_cents: vProd, indTot: '1',
    },
    imposto: {
      ICMS: { ICMS00: { orig: '0', CST: '00', modBC: '3', vBC_cents: vProd, pICMS_ppm: pICMS, vICMS_cents: vICMS } },
      PIS: { PISAliq: { CST: '01', vBC_cents: vProd, pPIS_ppm: 16_500, vPIS_cents: vPIS } },
      COFINS: { COFINSAliq: { CST: '01', vBC_cents: vProd, pCOFINS_ppm: 76_000, vCOFINS_cents: vCOFINS } },
      IBSCBS: {
        CST: '000', cClassTrib: '000001',
        gIBSCBS: {
          vBC_cents: vProd,
          gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: vIBSUF },
          gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 },
          vIBS_cents: vIBSUF,
          gCBS: { pCBS_ppm: 9_000, vCBS_cents: vCBS },
        },
      },
    },
  };
}

/** NF-e/NFC-e: item 1 R$ 100,00 a 17 %; item 2 R$ 50,50 a 12 % (PIS 83,325 → 83; COFINS 383,8 → 384). */
function nfeDocumento(model: 'nfe' | 'nfce'): Doc {
  return {
    ide: { natOp: 'Venda SINTETICA', mod: model === 'nfe' ? '55' : '65', serie: '1', tpNF: '1', idDest: '1', cMunFG: MUNICIPIO_SINTETICO, tpEmis: '1', finNFe: '1',
      indFinal: '1', indPres: '1', cUF: '52' },
    ...(model === 'nfe' ? { dest: { CNPJ: CNPJ_SINTETICO_B, xNome: 'Cliente SINTETICO', indIEDest: '9', enderDest: { ...ENDERECO } } } : {}),
    det: [nfeItem(1, 10_000, 170_000, 1_700, 165, 760, 10, 90), nfeItem(2, 5_050, 120_000, 606, 83, 384, 5, 45)],
    total: {
      ICMSTot: {
        vBC_cents: 15_050, vICMS_cents: 2_306, vICMSDeson_cents: 0, vFCP_cents: 0, vBCST_cents: 0, vST_cents: 0, vFCPST_cents: 0,
        vProd_cents: 15_050, vFrete_cents: 0, vSeg_cents: 0, vDesc_cents: 0, vII_cents: 0, vIPI_cents: 0, vIPIDevol_cents: 0,
        vPIS_cents: 248, vCOFINS_cents: 1_144, vOutro_cents: 0, vNF_cents: 15_050,
      },
      IBSCBSTot: {
        vBCIBSCBS_cents: 15_050,
        gIBS: { gIBSUF: { vIBSUF_cents: 15 }, gIBSMun: { vIBSMun_cents: 0 }, vIBS_cents: 15 },
        gCBS: { vCBS_cents: 135 },
      },
    },
    transp: { modFrete: '9' },
    pag: { detPag: [{ tPag: '01', vPag_cents: 15_050 }] },
  };
}

function nfseDocumento(municipal: boolean): Doc {
  return {
    ...(municipal ? { cMun: MUNICIPIO_SINTETICO } : {}),
    cLocEmi: MUNICIPIO_SINTETICO, dCompet: '2026-12-10', tpEmit: '1',
    serv: {
      locPrest: { cLocPrestacao: MUNICIPIO_SINTETICO },
      cServ: { cTribNac: '010701', cNBS: '115021000', ...(municipal ? { cTribMun: '0107' } : {}), xDescServ: 'Consultoria SINTETICA' },
    },
    toma: { CNPJ: CNPJ_SINTETICO_B, xNome: 'Tomador SINTETICO' },
    valores: {
      vServPrest: { vServ_cents: 150_075 },
      trib: { tribMun: { tribISSQN: '1', tpRetISSQN: '1', pAliq_ppm: 20_000 }, totTrib: { indTotTrib: '0' } },
    },
  };
}

/**
 * CT-e, CT-e OS e CT-e Simplificado no leiaute da F4-M1 (MOC CT-e 4.00 Anexo I e PL CT-e 4.00: TCTe com o tomador em
 * `ide/toma3`; TCTeOS com `toma`; TCTeSimp com `toma`, `det` e `total`, sem `vPrest` no documento).
 */
function cteDocumento(model: 'cte' | 'cteos' | 'cte_simplificado'): Doc {
  const ide = {
    CFOP: '5353', natOp: 'Prestacao SINTETICA', serie: '1', tpCTe: model === 'cte_simplificado' ? '5' : '0',
    tpServ: model === 'cteos' ? '6' : '0', modal: '01', cMunIni: MUNICIPIO_SINTETICO, UFIni: 'GO', cMunFim: MUNICIPIO_DESTINO, UFFim: 'DF', cUF: '52',
    ...(model === 'cte_simplificado' ? {} : { indIEToma: '1' }), ...(model === 'cteos' ? {} : { retira: '1' }),
  };
  const icms = { ICMS00: { CST: '00', vBC_cents: 120_000, pICMS_ppm: 120_000, vICMS_cents: 14_400 } };
  const ibsCbs = { CST: '000', cClassTrib: '000001', gIBSCBS: { vBC_cents: 120_000, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: 120 }, gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 }, gCBS: { pCBS_ppm: 9_000, vCBS_cents: 1_080 } } };
  const vPrest = { vTPrest_cents: 120_000, vRec_cents: 120_000, Comp: [{ xNome: 'FRETE VALOR', vComp_cents: 120_000 }] };
  const toma = { CNPJ: CNPJ_SINTETICO_B, xNome: 'Tomador SINTETICO', enderToma: { ...ENDERECO } };
  if (model === 'cteos') {
    return { ide, toma, vPrest, imp: { ICMS: icms, IBSCBS: ibsCbs }, infCTeNorm: { infServico: { xDescServ: 'Transporte SINTETICO' }, infModal: { rodoOS: { TAF: '123456789012', infFretamento: { tpFretamento: '2' } } } } };
  }
  const carga = { vCarga_cents: 500_000, proPred: 'Produtos SINTETICOS', infQ: [{ cUnid: '01', tpMed: 'PESO BRUTO', qCarga_dec: '100.0000' }] };
  if (model === 'cte_simplificado') {
    return {
      ide, toma: { toma: '4', indIEToma: '1', ...toma }, infCarga: carga, imp: { ICMS: icms },
      det: [{ cMunIni: MUNICIPIO_SINTETICO, cMunFim: MUNICIPIO_DESTINO, vPrest_cents: 120_000, vRec_cents: 120_000, IBSCBS: ibsCbs, infNFe: [{ chNFe: chave44Sintetica('55', 7) }] }],
      infModal: { rodo: { RNTRC: '12345678' } }, total: { vTPrest_cents: 120_000, vTRec_cents: 120_000 },
    };
  }
  return {
    ide: { ...ide, toma3: { toma: '0' } }, rem: { CNPJ: CNPJ_SINTETICO_B, xNome: 'Remetente SINTETICO', enderReme: { ...ENDERECO } }, vPrest, imp: { ICMS: icms, IBSCBS: ibsCbs },
    infCTeNorm: { infCarga: carga, infDoc: { infNFe: [{ chave: chave44Sintetica('55', 7) }] }, infModal: { rodo: { RNTRC: '12345678' } } },
  };
}

function mdfeDocumento(): Doc {
  return {
    ide: { tpEmit: '2', modal: '1', serie: '1', UFIni: 'GO', UFFim: 'DF', cUF: '52', infMunCarrega: [{ cMunCarrega: MUNICIPIO_SINTETICO, xMunCarrega: 'Municipio SINTETICO' }] },
    infModal: { rodo: { veicTracao: { placa: 'SIM0A00', tara: 10_000, capKG: 20_000, tpRod: '02', tpCar: '02', UF: 'GO', condutor: [{ xNome: 'Condutor SINTETICO', CPF: '52998224725' }] } } },
    infDoc: {
      infMunDescarga: [{ cMunDescarga: MUNICIPIO_DESTINO, xMunDescarga: 'Destino SINTETICO', infCTe: [{ chCTe: chave44Sintetica('57', 11) }], infNFe: [{ chNFe: chave44Sintetica('55', 12) }] }],
    },
    tot: { qCTe: 1, qNFe: 1, vCarga_cents: 500_000, cUnid: '01', qCarga_dec: '100.0000' },
  };
}

function dceDocumento(): Doc {
  return {
    ide: { serie: '1', cUF: '52', tpEmit: '0' },
    emit: {
      CPF: '11144477735', xNome: 'Remetente SINTETICO',
      enderEmit: { xLgr: 'Rua SINTETICO', nro: '1', xBairro: 'Bairro SINTETICO', cMun: MUNICIPIO_SINTETICO, xMun: 'Municipio SINTETICO', UF: 'GO', CEP: '74000000' },
    },
    dest: { CPF: '52998224725', xNome: 'Destinatario SINTETICO', enderDest: { ...ENDERECO } },
    EmpEmisProp: { CNPJ: CNPJ_SINTETICO, xNome: 'Empresa SINTETICO Ltda' },
    det: [{ prod: { xProd: 'Livro SINTETICO', NCM: '49', qCom_dec: '2.0000', vUnCom_cents: 3_000, vProd_cents: 6_000 } }],
    total: { vDC_cents: 6_000 },
    transp: { modTrans: '0' },
  };
}

/** F4-M5: NFCom com os grupos 1-1 do leiaute que o DZ23 monta (MOC NFCom 1.00a Anexo I). */
function nfcomDocumento(): Doc {
  return {
    ide: { serie: '1', mod: '62', cMunFG: MUNICIPIO_NFCOM, finNFCom: '0', tpFat: '0', cUF: '43' },
    dest: { xNome: 'Assinante SINTETICO', CPF: '52998224725', indIEDest: '9',
      enderDest: { ...ENDERECO } },
    assinante: { iCodAssinante: 'ASS-SINT-1', tpAssinante: '3', tpServUtil: '4', nContrato: 'CT-SINT-1', dContratoIni: '2026-01-01' },
    gFat: { CompetFat: '202612', dVencFat: '2027-01-10', codBarras: '83600000002000000000000000000000000000000000' },
    det: [{
      nItem: 1,
      prod: { cProd: 'PLANO-SINT', xProd: 'Internet SINTETICA', cClass: '0100101', uMed: '4', qFaturada_dec: '1.0000', vItem_cents: 9_990, vProd_cents: 9_990 },
      imposto: {
        ICMS00: { CST: '00', vBC_cents: 9_990, pICMS_ppm: 250_000, vICMS_cents: 2_498 },
        PIS: { CST: '01', vBC_cents: 9_990, pPIS_ppm: 6_500, vPIS_cents: 65 },
        COFINS: { CST: '01', vBC_cents: 9_990, pCOFINS_ppm: 30_000, vCOFINS_cents: 300 },
      },
    }],
    total: {
      vProd_cents: 9_990,
      ICMSTot: { vBC_cents: 9_990, vICMS_cents: 2_498, vICMSDeson_cents: 0, vFCP_cents: 0 },
      vCOFINS_cents: 300, vPIS_cents: 65, vFUNTTEL_cents: 0, vFUST_cents: 0,
      vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 },
      vDesc_cents: 0, vOutro_cents: 0, vNF_cents: 9_990,
    },
  };
}

/** F4-M6: NFGas com os grupos 1-1 do leiaute que o DZ23 monta (MOC NFGas 1.00g Anexo I; IBSCBS da NT 2026.004). */
function nfgasDocumento(): Doc {
  const ibsCbs = { CST: '000', cClassTrib: '000001', gIBSCBS: { vBC_cents: 15_000, gIBSUF: { pIBSUF_ppm: 1_000, vIBSUF_cents: 15 }, gIBSMun: { pIBSMun_ppm: 0, vIBSMun_cents: 0 },
    vIBS_cents: 15, gCBS: { pCBS_ppm: 9_000, vCBS_cents: 135 } } };
  return {
    ide: { serie: '1', mod: '76', cMunFG: MUNICIPIO_SINTETICO, finNFGas: '0', tpFat: '1', cUF: '52' },
    dest: { xNome: 'Condominio SINTETICO', CNPJ: CNPJ_SINTETICO_B, enderDest: { ...ENDERECO } },
    instalacao: { idInstalacao: 'INST-SINT-1', tpInstalacao: '1', nContrato: 'CT-SINT-2', tpClasse: '03', latGPS: '-16.686891', longGPS: '-49.264794' },
    gMed: [{ nMed: '01', idEqp: 'MED-SINT-1', dMedAnt: '2026-11-10', vMedAnt_dec: '100.0000', dMedAtu: '2026-12-10', vMedAtu_dec: '140.0000', tpEqp: '1', tpMedidor: '3' }],
    det: [{
      nItem: 1,
      prod: { indOrigemQtd: '2', gMedicao: { nMed: '01', gMedida: { uMed: '1', vMed_dec: '40.0000' } }, cProd: 'GAS-SINT', xProd: 'Gas canalizado SINTETICO',
        cClass: '0100101', uMed: '1', qFaturada_dec: '40.0000', vItem_cents: 500, vProd_cents: 20_000 },
      imposto: {
        orig: '0',
        ICMS00: { CST: '00', vBC_cents: 20_000, pICMS_ppm: 170_000, vICMS_cents: 3_400 },
        IBSCBS: ibsCbs,
        PIS: { CST: '01', vBC_cents: 20_000, pPIS_ppm: 16_500, vPIS_cents: 330 },
        COFINS: { CST: '01', vBC_cents: 20_000, pCOFINS_ppm: 76_000, vCOFINS_cents: 1_520 },
      },
    }],
    total: {
      vProd_cents: 20_000, ICMSTot: { vBC_cents: 20_000, vICMS_cents: 3_400, vICMSDeson_cents: 0, vFCP_cents: 0, vBCST_cents: 0, vST_cents: 0, vFCPST_cents: 0 },
      vRetTribTot: { vRetPIS_cents: 0, vRetCofins_cents: 0, vRetCSLL_cents: 0, vIRRF_cents: 0 }, vPIS_cents: 330, vCOFINS_cents: 1_520, vTxReg_cents: 0, vNF_cents: 20_000,
      IBSCBSTot: { vBCIBSCBS_cents: 15_000, gIBS: { gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: 15 }, gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: 0 },
        vIBS_cents: 15 }, gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: 135 } },
      vTotDFe_cents: 20_000,
    },
    gFat: { CompetFat: '202612', dVencFat: '2027-01-10', dProxLeitura: '2027-01-10', codBarras: '83600000002000000000000000000000000000000000', codBanco: '001', codAgencia: '1234' },
    gAgencia: { nomeAgenciaAtend: 'Agencia SINTETICA', gHistCons: [{ xHistorico: 'Consumo em m3', gCons: [{ CompetFat: '202611', uMed: '1', qtdDias: '30', consumo_dec: '48.0000', vFat_cents: 24_960 }], medMensal_dec: '48.0000' }] },
  };
}
const BODIES: Readonly<Record<DocumentKind, () => Doc>> = {
  nfe: () => nfeDocumento('nfe'),
  nfce: () => nfeDocumento('nfce'),
  nfse: () => nfseDocumento(true),
  nfse_nacional: () => nfseDocumento(false),
  cte: () => cteDocumento('cte'),
  cteos: () => cteDocumento('cteos'),
  cte_simplificado: () => cteDocumento('cte_simplificado'),
  mdfe: mdfeDocumento,
  dce: dceDocumento,
  nfcom: nfcomDocumento,
  nfgas: nfgasDocumento,
};

/** Documento pronto para `issue()` do adaptador v2 (o que a D4 monta no servidor). */
export function documentoV2(model: DocumentKind, options: { cnpj?: string; substitui?: string | null; conferencia?: Record<string, number> } = {}): Doc {
  const cnpj = options.cnpj ?? CNPJ_SINTETICO;
  const doc: Doc = {
    calculo: { id: CALCULO_ID_SINTETICO },
    dhEmi: '2026-12-10T14:30:00-03:00',
    emitente: emitente(cnpj, model),
    documento: BODIES[model](),
  };
  // Na DC-e, quem assina é o próprio emitente do envelope (emissão própria).
  if (model === 'dce') (doc.documento as { EmpEmisProp: Doc }).EmpEmisProp.CNPJ = cnpj;
  if (options.substitui !== undefined) doc.substitui_referencia = options.substitui;
  if (model === 'nfse_nacional' || model === 'nfse') {
    doc.conferencia_dz23 = options.conferencia ?? { vBC_cents: 150_075, vISSQN_cents: 3_002 };
  }
  return doc;
}

/** Cópia profunda para alterar um campo num teste sem mexer no documento base. */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
