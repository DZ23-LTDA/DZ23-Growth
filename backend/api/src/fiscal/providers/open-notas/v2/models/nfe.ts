/**
 * F4-D3b: NF-e (modelo 55) no contrato v2 (ONB-100). Itens em `det`, tributos por item em `imposto` com o nome do grupo
 * do leiaute (ICMS/ICMSxx, IPI/IPITrib, PIS/PISxxx, COFINS/COFINSxxx, IBSCBS/gIBSCBS) e totais em `total.ICMSTot` e
 * `total.IBSCBSTot`.
 *
 * Fontes: MOC 7.0 Anexo I (`evidencias/F04/K1/fontes/nfe-moc-7.0-anexo1-leiaute`) — totais W02 a W16 = soma dos itens e a
 * regra W16-10 (rejeição 610: vNF = vProd − vDesc − vICMSDeson + vST + vFCPST + vFrete + vSeg + vOutro + vII + vIPI +
 * vIPIDevol (+ vServ); exceção: faturamento direto de veículo novo, que não é conferida aqui); NT 2025.002 v1.61
 * (`nfe-nt-2025-002-v1.61`) — grupo gIBSCBS e totais IBSCBSTot.
 */
import { isValidAccessKey } from '../../../../../../../shared/src/fiscal-keys.js';
import type { DocumentKind } from '../../../fiscal-provider.port.js';
import type { OpenNotasV2ErrorDetail } from '../errors-v2.js';
import { collect, defineModel, ibsCbsArithmetic, isRecord, type ModelSpec } from './spec.js';

const T = 'total.ICMSTot';

/** Campos do `ide` que o cliente informa (MOC 7.0 Anexo I, grupo B; série, número, cNF e cDV são do emissor, ONB-023). */
const IDE_FIELDS = ['natOp', 'tpNF', 'idDest', 'cMunFG', 'tpEmis', 'finNFe', 'indFinal', 'indPres'] as const;
const IDE_SOURCE = 'MOC 7.0 Anexo I, grupo B (ide)';

/**
 * F4-E4: NF-e complementar (finNFe 2) e de devolução (finNFe 4) referenciam o documento original (grupo BA, NFref/refNFe —
 * MOC 7.0 Anexo I; contrato ONB-102): sem chave de 44 posições com DV válido, nada sai.
 */
export function referencedDocumentProblems(documento: Record<string, unknown>): OpenNotasV2ErrorDetail[] {
  const ide = isRecord(documento.ide) ? documento.ide : {};
  const finality = String(ide.finNFe ?? '1');
  if (finality !== '2' && finality !== '4') return [];
  const keys = collect(documento, 'ide.NFref.refNFe');
  if (keys.length === 0) return [{ campo: 'ide.NFref.refNFe', problema: 'devolução e complementar referenciam a chave da nota original', fonte: 'MOC 7.0 Anexo I, grupo BA (NFref)' }];
  return keys.filter((key) => typeof key !== 'string' || !isValidAccessKey(key)).map(() => ({ campo: 'ide.NFref.refNFe', problema: 'chave de acesso com 44 posições e DV válido' }));
}

export function nfeSpec(model: Extract<DocumentKind, 'nfe' | 'nfce'>): ModelSpec {
  return {
    model,
    items: 'det',
    source: 'MOC 7.0 Anexo I (W02–W16, regra W16-10; grupo BA NFref) e NT 2025.002 v1.61 (IBSCBSTot)',
    conditional: referencedDocumentProblems,
    required: [
      { path: 'ide' },
      ...IDE_FIELDS.map((field) => ({ path: `ide.${field}`, source: IDE_SOURCE })),
      { path: 'ide.mod', equals: model === 'nfe' ? '55' : '65', source: IDE_SOURCE },
      { path: 'det.prod.vProd_cents' },
      { path: `${T}.vNF_cents` },
    ],
    sums: [
      { total: `${T}.vProd_cents`, item: 'prod.vProd_cents' },
      { total: `${T}.vDesc_cents`, item: 'prod.vDesc_cents' },
      { total: `${T}.vFrete_cents`, item: 'prod.vFrete_cents' },
      { total: `${T}.vSeg_cents`, item: 'prod.vSeg_cents' },
      { total: `${T}.vOutro_cents`, item: 'prod.vOutro_cents' },
      { total: `${T}.vBC_cents`, item: 'imposto.ICMS.*.vBC_cents' },
      { total: `${T}.vICMS_cents`, item: 'imposto.ICMS.*.vICMS_cents' },
      { total: `${T}.vICMSDeson_cents`, item: 'imposto.ICMS.*.vICMSDeson_cents' },
      { total: `${T}.vFCP_cents`, item: 'imposto.ICMS.*.vFCP_cents' },
      { total: `${T}.vBCST_cents`, item: 'imposto.ICMS.*.vBCST_cents' },
      { total: `${T}.vST_cents`, item: 'imposto.ICMS.*.vICMSST_cents' },
      { total: `${T}.vFCPST_cents`, item: 'imposto.ICMS.*.vFCPST_cents' },
      { total: `${T}.vII_cents`, item: 'imposto.II.vII_cents' },
      { total: `${T}.vIPI_cents`, item: 'imposto.IPI.IPITrib.vIPI_cents' },
      { total: `${T}.vPIS_cents`, item: 'imposto.PIS.*.vPIS_cents' },
      { total: `${T}.vCOFINS_cents`, item: 'imposto.COFINS.*.vCOFINS_cents' },
      { total: 'total.vNFTot_cents', item: 'vItem_cents' },
      { total: 'total.IBSCBSTot.vBCIBSCBS_cents', item: 'imposto.IBSCBS.gIBSCBS.vBC_cents' },
      { total: 'total.IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents', item: 'imposto.IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents' },
      { total: 'total.IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents', item: 'imposto.IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents' },
      { total: 'total.IBSCBSTot.gCBS.vCBS_cents', item: 'imposto.IBSCBS.gIBSCBS.gCBS.vCBS_cents' },
    ],
    formulas: [{
      total: `${T}.vNF_cents`,
      plus: [`${T}.vProd_cents`, `${T}.vST_cents`, `${T}.vFCPST_cents`, `${T}.vFrete_cents`, `${T}.vSeg_cents`, `${T}.vOutro_cents`, `${T}.vII_cents`, `${T}.vIPI_cents`, `${T}.vIPIDevol_cents`, 'total.ISSQNtot.vServ_cents'],
      minus: [`${T}.vDesc_cents`, `${T}.vICMSDeson_cents`],
      source: 'MOC 7.0 Anexo I, regra W16-10 (rejeição 610)',
      skipIfItemHas: 'prod.veicProd',
    }],
    counts: [],
    arithmetic: [
      { group: 'imposto.ICMS.*', base: ['vBC_cents'], rate: 'pICMS_ppm', value: 'vICMS_cents', skipIf: ['pDif_ppm', 'vICMSDif_cents'] },
      { group: 'imposto.ICMS.*', base: ['vBCFCP_cents', 'vBC_cents'], rate: 'pFCP_ppm', value: 'vFCP_cents' },
      { group: 'imposto.IPI.IPITrib', base: ['vBC_cents'], rate: 'pIPI_ppm', value: 'vIPI_cents', returnToleranceCents: 5 },
      { group: 'imposto.PIS.*', base: ['vBC_cents'], rate: 'pPIS_ppm', value: 'vPIS_cents' },
      { group: 'imposto.COFINS.*', base: ['vBC_cents'], rate: 'pCOFINS_ppm', value: 'vCOFINS_cents' },
      // A parcial que acerta a soma com a original (R27-JAN) e o centavo do preço combinado (R27-B2, conferido na visão) ficam a R$ 0,01 da
      // conta; a NT 2025.002 v1.61 aceita (1041, 1052 e 1069, obs. 1).
      ...ibsCbsArithmetic('imposto.IBSCBS.gIBSCBS').map((rule) => ({ ...rule, reformToleranceCents: 1 })),
    ],
  };
}

export const nfeModel = defineModel(nfeSpec('nfe'));
