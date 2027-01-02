/**
 * NF-e (55) e NFC-e (65) → `documento` do envelope v2 do open_notas_br (ONB-100 a 102, ONB-110): tag do leiaute (MOC 7.0
 * Anexo I; NT 2025.002 v1.61 para IBS/CBS) + sufixo de unidade (`_cents`, `_ppm`, `_dec`, ONB-011/012). As DECISÕES de
 * cada campo estão em `translation/nfe-view.ts`; aqui só a tabela "visão → tag", explícita. Os inteiros vão como vieram
 * (o decimal é do open_notas_br). Função pura.
 *
 *   emitente: CNPJ, xNome, IE, IM, CRT, enderEmit{xLgr, nro, xCpl, xBairro, cMun, UF, CEP}
 *   ide: cUF, natOp, mod, tpNF, idDest, cMunFG, tpImp, tpEmis, finNFe, indFinal, indPres, indIntermed, procEmi, verProc,
 *        NFref[{refNFe}]  (dhEmi vai no envelope; série e número são do emissor, ONB-023)
 *   dest: CNPJ|CPF|idEstrangeiro, xNome, indIEDest, IE, IM, email, enderDest{xLgr, nro, xCpl, xBairro, cMun, xMun (exterior), UF, CEP, cPais, xPais}
 *   det[]: nItem, prod{cProd, cEAN, xProd, NCM, CEST, cBenef, CFOP, uCom, qCom_dec, vUnCom_cents, vProd_cents, cEANTrib,
 *        uTrib, qTrib_dec, vUnTrib_cents, vFrete_cents, vSeg_cents, vDesc_cents, vOutro_cents, indTot},
 *        imposto{ICMS{ICMSxx|ICMSSNxxx}, IPI{cEnq, IPITrib|IPINT}, ICMSUFDest, PIS{PISAliq|PISNT|PISOutr}, COFINS{...}, IBSCBS{CST, cClassTrib, gIBSCBS}}
 *   total: ICMSTot{vBC, vICMS, vICMSDeson, vFCPUFDest, vICMSUFDest, vICMSUFRemet, vFCP, vBCST, vST, vFCPST, vFCPSTRet,
 *        vProd, vFrete, vSeg, vDesc, vII, vIPI, vIPIDevol, vPIS, vCOFINS, vOutro, vNF}, IBSCBSTot{vBCIBSCBS, gIBS, gCBS}
 *   R27: det[].vItem_cents, total.vNFTot_cents, pag.vTroco_cents; vUnCom_dec no lugar de vUnCom_cents; sem PIS e COFINS quando extintos
 *   transp: modFrete · pag: detPag[{indPag, tPag, xPag, vPag_cents, card{tpIntegra, CNPJ, cAut}}] · infAdic: infCpl
 */
import { NFE_FOREIGN_CITY } from '../../../translation/nfe-view.js';
import type { NfeAddressView, NfeIbsCbsRateView, NfeItemView, NfeView } from '../../../translation/nfe-view.js';

type Json = Record<string, unknown>;

/** Copia só o que tem valor (o leiaute não aceita tag vazia). */
function compact(value: Json): Json {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined && item !== ''));
}

export const DZ23_PROCESS_VERSION = 'DZ23-F4';
const NO_GTIN = 'SEM GTIN';

function address(view: NfeAddressView): Json {
  // ONB-T16: no exterior, xMun EXTERIOR e o país do Banco Central (cPais/xPais); no Brasil o emissor completa (ONB-T05).
  return compact({ xLgr: view.street, nro: view.number, xCpl: view.complement, xBairro: view.district, cMun: view.cityIbge,
    xMun: view.country ? NFE_FOREIGN_CITY.cityName : undefined, UF: view.uf, CEP: view.zip, cPais: view.country?.code, xPais: view.country?.name });
}

const DEST_DOCUMENT_TAG = { cnpj: 'CNPJ', cpf: 'CPF', estrangeiro: 'idEstrangeiro' } as const;

function icmsGroup(item: NfeItemView): Json {
  const icms = item.icms;
  const fcp = icms.fcp
    ? (icms.group === 'ICMS10' || icms.group === 'ICMS20' || icms.group === 'ICMS70'
      ? { vBCFCP_cents: icms.fcp.baseCents, pFCP_ppm: icms.fcp.ratePpm, vFCP_cents: icms.fcp.valueCents }
      : { pFCP_ppm: icms.fcp.ratePpm, vFCP_cents: icms.fcp.valueCents })
    : {};
  switch (icms.group) {
    case 'ICMS00':
      return { ICMS00: { orig: icms.orig, CST: icms.code, modBC: '3', vBC_cents: icms.baseCents, pICMS_ppm: icms.ratePpm, vICMS_cents: icms.valueCents, ...fcp } };
    case 'ICMS20':
      return { ICMS20: { orig: icms.orig, CST: icms.code, modBC: '3', pRedBC_ppm: icms.baseReductionPpm, vBC_cents: icms.baseCents, pICMS_ppm: icms.ratePpm,
        vICMS_cents: icms.valueCents, ...fcp } };
    case 'ICMS40':
      return { ICMS40: { orig: icms.orig, CST: icms.code } };
    // ICMS60/ICMSSN500 só com consumidor final: o grupo do ST retido é opcional ali (MOC 7.0 Anexo I, N08/N10g, NT 2011/004); com
    // contribuinte a visão recusa antes (RV 938, NT 2018.005) — ver `retainedStGuard` em translation/nfe-view.ts.
    case 'ICMS60':
      return { ICMS60: { orig: icms.orig, CST: icms.code } };
    case 'ICMSSN101':
      return { ICMSSN101: { orig: icms.orig, CSOSN: icms.code, pCredSN_ppm: icms.creditRatePpm, vCredICMSSN_cents: icms.creditCents } };
    case 'ICMSSN102':
      return { ICMSSN102: { orig: icms.orig, CSOSN: icms.code } };
    case 'ICMSSN500':
      return { ICMSSN500: { orig: icms.orig, CSOSN: icms.code } };
    case 'ICMSSN900':
      return { ICMSSN900: { orig: icms.orig, CSOSN: icms.code } };
    case 'ICMS10':
      return { ICMS10: { orig: icms.orig, CST: icms.code, modBC: '3', vBC_cents: icms.baseCents, pICMS_ppm: icms.ratePpm, vICMS_cents: icms.valueCents, ...fcp,
        ...stGroup(icms) } };
    case 'ICMS70':
      return { ICMS70: { orig: icms.orig, CST: icms.code, modBC: '3', pRedBC_ppm: icms.baseReductionPpm, vBC_cents: icms.baseCents, pICMS_ppm: icms.ratePpm,
        vICMS_cents: icms.valueCents, ...fcp, ...stGroup(icms) } };
    case 'ICMSSN201':
      return { ICMSSN201: { orig: icms.orig, CSOSN: icms.code, ...stGroup(icms), pCredSN_ppm: icms.creditRatePpm, vCredICMSSN_cents: icms.creditCents } };
    case 'ICMSSN202':
      return { ICMSSN202: { orig: icms.orig, CSOSN: icms.code, ...stGroup(icms) } };
  }
}

/** Campos da ST (modBCST 4 = margem de valor agregado; pRedBCST só quando há redução). */
function stGroup(icms: NfeItemView['icms']): Json {
  const st = icms.st!;
  return compact({ modBCST: st.modBCST, pMVAST_ppm: st.mvaPpm, pRedBCST_ppm: st.baseReductionPpm ?? undefined, vBCST_cents: st.baseCents, pICMSST_ppm: st.ratePpm,
    vICMSST_cents: st.valueCents });
}

function pisCofins(view: NonNullable<NfeItemView['pis']>, tax: 'PIS' | 'COFINS'): Json {
  const rate = tax === 'PIS' ? 'pPIS_ppm' : 'pCOFINS_ppm';
  const value = tax === 'PIS' ? 'vPIS_cents' : 'vCOFINS_cents';
  if (view.group === 'NT') return { [`${tax}NT`]: { CST: view.cst } };
  return { [`${tax}${view.group}`]: { CST: view.cst, vBC_cents: view.baseCents, [rate]: view.ratePpm, [value]: view.valueCents } };
}

/** gRed (NT 2025.002): pRedAliq e pAliqEfet, só quando a cClassTrib reduz a alíquota. */
function gRed(rate: NfeIbsCbsRateView): Json {
  return rate.reduction ? { gRed: { pRedAliq_ppm: rate.reduction.reductionPpm, pAliqEfet_ppm: rate.reduction.effectiveRatePpm } } : {};
}

function ibsCbs(view: NonNullable<NfeItemView['ibsCbs']>): Json {
  if (!view.values) return { CST: view.cst, cClassTrib: view.cClassTrib };
  const values = view.values;
  return {
    CST: view.cst, cClassTrib: view.cClassTrib,
    gIBSCBS: {
      vBC_cents: values.baseCents,
      gIBSUF: { pIBSUF_ppm: values.ibsUf.ratePpm, ...gRed(values.ibsUf), vIBSUF_cents: values.ibsUf.valueCents },
      gIBSMun: { pIBSMun_ppm: values.ibsMun.ratePpm, ...gRed(values.ibsMun), vIBSMun_cents: values.ibsMun.valueCents },
      vIBS_cents: values.ibsUf.valueCents + values.ibsMun.valueCents,
      gCBS: { pCBS_ppm: values.cbs.ratePpm, ...gRed(values.cbs), vCBS_cents: values.cbs.valueCents },
    },
  };
}

function detOf(item: NfeItemView): Json {
  const imposto: Json = { ...(item.approximateTaxCents !== null ? { vTotTrib_cents: item.approximateTaxCents } : {}), ICMS: icmsGroup(item) };
  // ONB-T13: IPI{cEnq, IPITrib{CST, vBC, pIPI, vIPI} | IPINT{CST}} (MOC 7.0 Anexo I, grupo O).
  if (item.ipi) {
    const ipi = item.ipi;
    imposto.IPI = ipi.group === 'IPITrib'
      ? { cEnq: ipi.cEnq, IPITrib: { CST: ipi.cst, vBC_cents: ipi.baseCents, pIPI_ppm: ipi.ratePpm, vIPI_cents: ipi.valueCents } }
      : { cEnq: ipi.cEnq, IPINT: { CST: ipi.cst } };
  }
  if (item.ufDest) {
    const dest = item.ufDest;
    imposto.ICMSUFDest = compact({
      vBCUFDest_cents: dest.baseCents, vBCFCPUFDest_cents: dest.fcp?.baseCents, pFCPUFDest_ppm: dest.fcp?.ratePpm, pICMSUFDest_ppm: dest.internalRatePpm,
      pICMSInter_ppm: dest.interstateRatePpm, pICMSInterPart_ppm: dest.sharePpm, vFCPUFDest_cents: dest.fcp?.valueCents, vICMSUFDest_cents: dest.icmsCents,
      vICMSUFRemet_cents: 0,
    });
  }
  if (item.pis) imposto.PIS = pisCofins(item.pis, 'PIS');
  if (item.cofins) imposto.COFINS = pisCofins(item.cofins, 'COFINS');
  if (item.ibsCbs) imposto.IBSCBS = ibsCbs(item.ibsCbs);
  return {
    nItem: item.number,
    prod: compact({
      cProd: item.code, cEAN: item.gtin ?? NO_GTIN, xProd: item.description, NCM: item.ncm, CEST: item.cest, cBenef: item.cBenef, CFOP: item.cfop, cAtivSN: item.simplesActivity,
      uCom: item.unit, qCom_dec: item.quantityDec, ...unitPrice(item, 'vUnCom'), vProd_cents: item.grossCents, cEANTrib: item.gtin ?? NO_GTIN,
      uTrib: item.unit, qTrib_dec: item.quantityDec, ...unitPrice(item, 'vUnTrib'),
      vFrete_cents: item.freightCents || undefined, vSeg_cents: item.insuranceCents || undefined, vDesc_cents: item.discountCents || undefined,
      vOutro_cents: item.otherCents || undefined, indTot: '1',
    }),
    imposto,
    ...(item.totalCents !== null ? { vItem_cents: item.totalCents } : {}),
  };
}

/** Centavo ou decimal, nunca os dois (o contrato aceita exatamente um). */
function unitPrice(item: NfeItemView, tag: 'vUnCom' | 'vUnTrib'): Json {
  return item.unitDec === null ? { [`${tag}_cents`]: item.unitCents } : { [`${tag}_dec`]: item.unitDec };
}

/** Visão da NF-e/NFC-e → `{ emitente, documento }` do envelope v2. */
export function renderNfeForOpenNotas(view: NfeView): { emitente: Json; documento: Json } {
  const emitente = compact({
    CNPJ: view.emitter.cnpj, xNome: view.emitter.name, IE: view.emitter.stateRegistration, IM: view.emitter.municipalRegistration, CRT: view.emitter.crt, tpRegimeIBSCBS: view.emitter.tpRegimeIbsCbs,
    enderEmit: address(view.emitter.address),
  });
  const ide = compact({
    cUF: view.cUF, natOp: view.natOp, mod: view.model === 'nfce' ? '65' : '55', tpNF: view.tpNF, idDest: view.idDest, cMunFG: view.cMunFG, tpImp: view.tpImp,
    tpEmis: '1', finNFe: view.finNFe, indFinal: view.indFinal, indPres: view.indPres, indIntermed: view.indIntermed, procEmi: '0', verProc: DZ23_PROCESS_VERSION,
    NFref: view.references.length > 0 ? view.references.map((refNFe) => ({ refNFe })) : undefined,
  });
  const documento: Json = { ide };
  if (view.recipient) {
    const recipient = view.recipient;
    const dest = compact({
      [DEST_DOCUMENT_TAG[recipient.documentKind]]: recipient.document, xNome: recipient.name, indIEDest: recipient.indIEDest,
      IE: recipient.stateRegistration, IM: recipient.municipalRegistration, email: recipient.email,
      enderDest: recipient.address ? address(recipient.address) : undefined,
    });
    // ONB-T16: idEstrangeiro vazio é do leiaute (E03a, comprador sem identificação, com o motivo no cadastro): não some no compact.
    documento.dest = recipient.documentKind === 'estrangeiro' ? { idEstrangeiro: recipient.document, ...dest } : dest;
  }
  documento.det = view.items.map(detOf);
  const totals = view.totals;
  documento.total = compact({
    ICMSTot: {
      vBC_cents: totals.icmsBaseCents, vICMS_cents: totals.icmsCents, vICMSDeson_cents: 0, vFCPUFDest_cents: totals.fcpUfDestCents,
      vICMSUFDest_cents: totals.icmsUfDestCents, vICMSUFRemet_cents: 0, vFCP_cents: totals.fcpCents, vBCST_cents: totals.stBaseCents, vST_cents: totals.stCents, vFCPST_cents: 0,
      vFCPSTRet_cents: 0, vProd_cents: totals.productsCents, vFrete_cents: totals.freightCents, vSeg_cents: totals.insuranceCents, vDesc_cents: totals.discountCents,
      vII_cents: 0, vIPI_cents: totals.ipiCents, vIPIDevol_cents: 0, vPIS_cents: totals.pisCents, vCOFINS_cents: totals.cofinsCents, vOutro_cents: totals.otherCents,
      vNF_cents: totals.documentCents,
    },
    IBSCBSTot: totals.ibsCbs ? {
      vBCIBSCBS_cents: totals.ibsCbs.baseCents,
      gIBS: {
        gIBSUF: { vDif_cents: 0, vDevTrib_cents: 0, vIBSUF_cents: totals.ibsCbs.ibsUfCents },
        gIBSMun: { vDif_cents: 0, vDevTrib_cents: 0, vIBSMun_cents: totals.ibsCbs.ibsMunCents },
        vIBS_cents: totals.ibsCbs.ibsUfCents + totals.ibsCbs.ibsMunCents,
      },
      gCBS: { vDif_cents: 0, vDevTrib_cents: 0, vCBS_cents: totals.ibsCbs.cbsCents },
    } : undefined,
    vNFTot_cents: totals.payableCents ?? undefined,
  });
  documento.transp = { modFrete: view.modFrete };
  documento.pag = {
    detPag: view.payments.map((payment) => compact({
      indPag: payment.indPag, tPag: payment.tPag, xPag: payment.xPag, vPag_cents: payment.valorCents,
      card: payment.integration ? { tpIntegra: '1', CNPJ: payment.integration.cnpj, cAut: payment.integration.autorizacao } : payment.card ? { tpIntegra: '2' } : undefined,
    })),
    ...(view.changeCents !== null ? { vTroco_cents: view.changeCents } : {}),
  };
  if (view.additionalInfo) documento.infAdic = { infCpl: view.additionalInfo };
  return { emitente, documento };
}
