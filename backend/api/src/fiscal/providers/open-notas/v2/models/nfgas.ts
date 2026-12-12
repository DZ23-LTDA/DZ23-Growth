/**
 * F4-D3b + F4-M6: NFGas (modelo 76) no contrato v2 (ONB-200). A D3b deu o envelope; a M6 completou com os grupos
 * obrigatórios do leiaute que o DZ23 monta (`fiscal/gas/nfgas-document.builder.ts`). Fonte: MOC NFGas 1.00g Anexo I
 * (`evidencias/F04/K2/fontes/nfgas-moc-nfgas-anexo-i-leiaute-e-regras-de-valida-o-v1-00g`):
 *  - obrigatórios que o cliente informa: ide (B: mod 76, cMunFG, finNFGas, tpFat), dest (xNome, enderDest), por item prod
 *    (indOrigemQtd, cProd, xProd, cClass, uMed, qFaturada, vItem, vProd) e imposto (orig, ICMS, IBSCBS — 1-1 com a NT
 *    NFGas 2026.004), total (vProd, ICMSTot, vRetTribTot, vCOFINS, vPIS, vNF, IBSCBSTot, vTotDFe) e gFat no faturamento
 *    normal (CompetFat, dVencFat, dProxLeitura, codBarras — campo 383, "obrigatório para tpFat 1 e 3");
 *  - regras G126 (BC ICMS), G128 (ICMS), G135 (PIS) e G137 (COFINS): total = soma dos itens;
 *  - G180 (rej. 520) medidor exige tpMedidor; G181 (rej. 521) conversor não informa; rej. 522 classe 99 exige xClasse.
 * A composição do vNF (regra G150) não é conferida aqui: o leiaute soma e deduz por natureza do cClass (tabela sem download, PEND-59).
 */
import { defineModel, ibsCbsArithmetic, isRecord } from './spec.js';

import type { OpenNotasV2ErrorDetail } from '../errors-v2.js';

const LEIAUTE = 'MOC NFGas 1.00g Anexo I';
const IDE_SOURCE = `${LEIAUTE}, grupo B (ide)`;

function meterProblems(documento: Record<string, unknown>): OpenNotasV2ErrorDetail[] {
  const out: OpenNotasV2ErrorDetail[] = [];
  const meters = Array.isArray(documento.gMed) ? documento.gMed : [];
  meters.forEach((meter, index) => {
    if (!isRecord(meter)) return;
    if (meter.tpEqp === '1' && !meter.tpMedidor) out.push({ campo: `gMed[${index}].tpMedidor`, problema: 'obrigatório para equipamento medidor', fonte: `${LEIAUTE}, regra G180 (rejeição 520)` });
    if (meter.tpEqp === '2' && meter.tpMedidor !== undefined) out.push({ campo: `gMed[${index}].tpMedidor`, problema: 'não se informa para conversor', fonte: `${LEIAUTE}, regra G181 (rejeição 521)` });
  });
  const instalacao = documento.instalacao;
  if (isRecord(instalacao) && instalacao.tpClasse === '99' && !instalacao.xClasse) {
    out.push({ campo: 'instalacao.xClasse', problema: 'obrigatório na classe 99 (outros)', fonte: `${LEIAUTE}, rejeição 522` });
  }
  return out;
}

export const nfgasModel = defineModel({
  model: 'nfgas',
  items: 'det',
  source: 'MOC NFGas 1.00g Anexo I (G126, G128, G135, G137, G180, G181, rej. 522) e NT NFGas 2026.004 v1.02 (IBSCBS)',
  // Campos do `ide` que o cliente informa (grupo B; série, número, cNF, cDV, nSiteAutoriz e ambiente são do emissor, ONB-023).
  required: [
    { path: 'ide' }, { path: 'ide.mod', equals: '76', source: IDE_SOURCE }, ...['cMunFG', 'finNFGas', 'tpFat'].map((field) => ({ path: `ide.${field}`, source: IDE_SOURCE })),
    ...['xNome', 'enderDest.xLgr', 'enderDest.nro', 'enderDest.xBairro', 'enderDest.cMun', 'enderDest.UF']
      .map((field) => ({ path: `dest.${field}`, source: `${LEIAUTE}, grupo dest (campos 42–62)` })),
    { path: 'det' },
    ...['indOrigemQtd', 'cProd', 'xProd', 'cClass', 'uMed', 'qFaturada_dec', 'vItem_cents', 'vProd_cents']
      .map((field) => ({ path: `det.prod.${field}`, source: `${LEIAUTE}, det/prod (campos 109–127)` })),
    { path: 'det.imposto.orig', source: `${LEIAUTE}, det/imposto (campo 130)` },
    { path: 'det.imposto.IBSCBS', source: `${LEIAUTE}, campo 227, e NT NFGas 2026.004 v1.02` },
    ...['vProd_cents', 'ICMSTot.vBC_cents', 'ICMSTot.vICMS_cents', 'vRetTribTot', 'vCOFINS_cents', 'vPIS_cents', 'vNF_cents', 'IBSCBSTot', 'vTotDFe_cents']
      .map((field) => ({ path: `total.${field}`, source: `${LEIAUTE}, total (campos 344–382)` })),
  ],
  sums: [
    { total: 'total.vProd_cents', item: 'prod.vProd_cents' },
    { total: 'total.ICMSTot.vBC_cents', item: 'imposto.ICMS*.vBC_cents' },
    { total: 'total.ICMSTot.vICMS_cents', item: 'imposto.ICMS*.vICMS_cents' },
    { total: 'total.vPIS_cents', item: 'imposto.PIS.vPIS_cents' },
    { total: 'total.vCOFINS_cents', item: 'imposto.COFINS.vCOFINS_cents' },
  ],
  formulas: [],
  counts: [],
  arithmetic: [
    { group: 'imposto.ICMS*', base: ['vBC_cents'], rate: 'pICMS_ppm', value: 'vICMS_cents' },
    { group: 'imposto.PIS', base: ['vBC_cents'], rate: 'pPIS_ppm', value: 'vPIS_cents' },
    { group: 'imposto.COFINS', base: ['vBC_cents'], rate: 'pCOFINS_ppm', value: 'vCOFINS_cents' },
    ...ibsCbsArithmetic('imposto.IBSCBS.gIBSCBS'),
  ],
  conditional: (documento) => {
    const out = meterProblems(documento);
    // gFat é obrigatório no faturamento normal e no agregador (campo 383: tpFat 1 e 3).
    if (documento.ide && isRecord(documento.ide) && (documento.ide.tpFat === '1' || documento.ide.tpFat === '3')) {
      const gFat = isRecord(documento.gFat) ? documento.gFat : {};
      for (const field of ['CompetFat', 'dVencFat', 'dProxLeitura', 'codBarras']) {
        if (!gFat[field]) out.push({ campo: `gFat.${field}`, problema: 'obrigatório no faturamento normal e agregador', fonte: `${LEIAUTE}, campos 383–389` });
      }
    }
    return out;
  },
});
