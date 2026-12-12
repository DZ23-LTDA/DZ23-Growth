/**
 * F4-D3b + F4-M5: NFCom (modelo 62) no contrato v2 (ONB-190). A D3b deu o envelope; a M5 completou com os grupos
 * obrigatórios do leiaute que o DZ23 monta (`fiscal/telecom/nfcom-document.builder.ts`). Fonte: MOC NFCom 1.00a Anexo I
 * (`evidencias/F04/K2/fontes/nfcom-moc-nfcom-anexo-i-leiaute-e-regras-de-validacao-v1-00a`):
 *  - obrigatórios 1-1 que o cliente informa: ide (B: mod 62, cMunFG, finNFCom, tpFat), dest (xNome, indIEDest, enderDest),
 *    assinante (iCodAssinante, tpAssinante, tpServUtil) e, fora do cofaturamento, nContrato e dContratoIni (regra G34a,
 *    rej. 537); por item prod (cProd, xProd, cClass, uMed, qFaturada, vItem, vProd) e o grupo de ICMS; total (201–219);
 *  - G136 (rej. 459) total dos produtos = soma dos itens; G107–G134 (rej. 447/448/452/455/457/458/256/257/462): totais de BC,
 *    ICMS, ICMS desonerado, FCP, PIS, COFINS, FUST, FUNTTEL e descontos = soma dos itens;
 *  - G137 (rej. 460): vNF = vProd − vRetPIS − vRetCofins − vRetCSLL − vIRRF;
 *  - G99–G104: valor = base × alíquota (ICMS, PIS, COFINS, FUST, FUNTTEL; o Anexo tolera R$ 0,10, o contrato exige exato) e
 *    o IBS/CBS do grupo gIBSCBS (NT NFCom 2025.001 RTC v1.14a).
 * FUST/FUNTTEL ficam `pendente_fonte` no cálculo do DZ23 (PEND-55): aqui só a aritmética, se vierem.
 */
import { defineModel, ibsCbsArithmetic } from './spec.js';

const LEIAUTE = 'MOC NFCom 1.00a Anexo I';
const IDE_SOURCE = `${LEIAUTE}, grupo B (ide)`;

export const nfcomModel = defineModel({
  model: 'nfcom',
  items: 'det',
  source: 'MOC NFCom 1.00a Anexo I (G34a, G99–G104, G107–G137) e NT NFCom 2025.001 RTC v1.14a (gIBSCBS)',
  // Campos do `ide` que o cliente informa (grupo B; série, número, cNF, cDV, nSiteAutoriz e ambiente são do emissor, ONB-023).
  required: [
    { path: 'ide' }, { path: 'ide.mod', equals: '62', source: IDE_SOURCE }, ...['cMunFG', 'finNFCom', 'tpFat'].map((field) => ({ path: `ide.${field}`, source: IDE_SOURCE })),
    ...['xNome', 'indIEDest', 'enderDest.xLgr', 'enderDest.nro', 'enderDest.xBairro', 'enderDest.cMun', 'enderDest.UF']
      .map((field) => ({ path: `dest.${field}`, source: `${LEIAUTE}, grupo dest (campos 42–60)` })),
    ...['iCodAssinante', 'tpAssinante', 'tpServUtil'].map((field) => ({ path: `assinante.${field}`, source: `${LEIAUTE}, grupo assinante (campos 61–64)` })),
    { path: 'det' },
    ...['cProd', 'xProd', 'cClass', 'uMed', 'qFaturada_dec', 'vItem_cents', 'vProd_cents'].map((field) => ({ path: `det.prod.${field}`, source: `${LEIAUTE}, det/prod (campos 91–102)` })),
    { path: 'det.imposto', source: `${LEIAUTE}, det/imposto (campo 105)` },
    ...['vProd_cents', 'ICMSTot.vBC_cents', 'ICMSTot.vICMS_cents', 'vCOFINS_cents', 'vPIS_cents', 'vNF_cents']
      .map((field) => ({ path: `total.${field}`, source: `${LEIAUTE}, total (campos 201–219)` })),
  ],
  sums: [
    { total: 'total.vProd_cents', item: 'prod.vProd_cents' },
    { total: 'total.vDesc_cents', item: 'prod.vDesc_cents' },
    { total: 'total.ICMSTot.vBC_cents', item: 'imposto.ICMS*.vBC_cents' },
    { total: 'total.ICMSTot.vICMS_cents', item: 'imposto.ICMS*.vICMS_cents' },
    { total: 'total.ICMSTot.vICMSDeson_cents', item: 'imposto.ICMS*.vICMSDeson_cents' },
    { total: 'total.ICMSTot.vFCP_cents', item: 'imposto.ICMS*.vFCP_cents' },
    { total: 'total.vPIS_cents', item: 'imposto.PIS.vPIS_cents' },
    { total: 'total.vCOFINS_cents', item: 'imposto.COFINS.vCOFINS_cents' },
    { total: 'total.vFUST_cents', item: 'imposto.FUST.vFUST_cents' },
    { total: 'total.vFUNTTEL_cents', item: 'imposto.FUNTTEL.vFUNTTEL_cents' },
  ],
  formulas: [{
    total: 'total.vNF_cents',
    plus: ['total.vProd_cents'],
    minus: ['total.vRetTribTot.vRetPIS_cents', 'total.vRetTribTot.vRetCofins_cents', 'total.vRetTribTot.vRetCSLL_cents', 'total.vRetTribTot.vIRRF_cents'],
    source: 'MOC NFCom 1.00a Anexo I, regra G137 (rejeição 460)',
  }],
  counts: [],
  arithmetic: [
    { group: 'imposto.ICMS*', base: ['vBC_cents'], rate: 'pICMS_ppm', value: 'vICMS_cents' },
    { group: 'imposto.PIS', base: ['vBC_cents'], rate: 'pPIS_ppm', value: 'vPIS_cents' },
    { group: 'imposto.COFINS', base: ['vBC_cents'], rate: 'pCOFINS_ppm', value: 'vCOFINS_cents' },
    { group: 'imposto.FUST', base: ['vBC_cents'], rate: 'pFUST_ppm', value: 'vFUST_cents' },
    { group: 'imposto.FUNTTEL', base: ['vBC_cents'], rate: 'pFUNTTEL_ppm', value: 'vFUNTTEL_cents' },
    ...ibsCbsArithmetic('imposto.IBSCBS.gIBSCBS'),
  ],
  // G34a (rej. 537): fora do cofaturamento (tpFat 2), nContrato e dContratoIni são obrigatórios.
  conditional: (documento) => {
    const ide = documento.ide as Record<string, unknown> | undefined;
    const assinante = documento.assinante as Record<string, unknown> | undefined;
    if (ide?.tpFat === '2' || !assinante) return [];
    return ['nContrato', 'dContratoIni'].filter((field) => !assinante[field])
      .map((field) => ({ campo: `assinante.${field}`, problema: 'obrigatório fora do cofaturamento', fonte: `${LEIAUTE}, regra G34a (rejeição 537)` }));
  },
});
