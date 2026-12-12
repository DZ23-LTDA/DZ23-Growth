/**
 * F4-D3b: NF-e (55) no simulador v2. Totais W02–W16 e regra W16-10 do MOC 7.0 Anexo I; IBS/CBS pela NT 2025.002 v1.61.
 * Endurecido (tradutor do DZ23): recusa o pedido sem os campos que o leiaute exige (MOC 7.0 Anexo I) no `ide`, no emitente,
 * em CADA item (`prod` e os grupos ICMS, PIS e COFINS), no transporte e no pagamento; destinatário obrigatório na NF-e
 * (55) e opcional na NFC-e (65, consumidor não identificado); `ide.mod` igual ao modelo da rota.
 */
import type { Conferencias, Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

const T = 'total.ICMSTot';

/**
 * IPI (MOC 7.0 Anexo I, grupo O): cEnq (O06) obrigatório com 3 dígitos; regra O06-10 (rejeição 388) — CST 02/52 → 301-399,
 * 04/54 → 001-099, 05/55 → 101-199.
 */
const FAIXA_CENQ: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  '02': ['301', '399'], '52': ['301', '399'], '04': ['001', '099'], '54': ['001', '099'], '05': ['101', '199'], '55': ['101', '199'],
});

function regraCEnq(item: Record<string, unknown>, indice: number): Detalhe[] {
  const ipi = (item.imposto as Record<string, unknown> | undefined)?.IPI as Record<string, unknown> | undefined;
  if (!ipi) return [];
  const campo = `det[${indice}].imposto.IPI.cEnq`;
  const cEnq = ipi.cEnq;
  if (typeof cEnq !== 'string' || !/^\d{3}$/u.test(cEnq)) return [{ campo, problema: 'cEnq obrigatório com 3 dígitos (O06)' }];
  const grupo = (ipi.IPITrib ?? ipi.IPINT) as Record<string, unknown> | undefined;
  const faixa = typeof grupo?.CST === 'string' ? FAIXA_CENQ[grupo.CST] : undefined;
  if (faixa && (cEnq < faixa[0] || cEnq > faixa[1])) return [{ campo, problema: `rejeição 388: CST ${String(grupo!.CST)} pede cEnq de ${faixa[0]} a ${faixa[1]}` }];
  return [];
}

/**
 * Destinatário no exterior (idDest 3; MOC 7.0 Anexo I): idEstrangeiro (E03a, vazio ou 5 a 20 de [0-9a-zA-Z.:-/ ]) e enderDest com
 * cMun 9999999, UF EX, cPais (4 dígitos, diferente de 1058) e xPais.
 */
function regraExterior(documento: Record<string, unknown>): Detalhe[] {
  const ide = documento.ide as Record<string, unknown> | undefined;
  if (ide?.idDest !== '3') return [];
  const dest = documento.dest as Record<string, unknown> | undefined;
  const ender = dest?.enderDest as Record<string, unknown> | undefined;
  const problemas: Detalhe[] = [];
  const id = dest?.idEstrangeiro;
  if (typeof id !== 'string' || !(id === '' || /^[0-9A-Za-z.:/ -]{5,20}$/u.test(id))) problemas.push({ campo: 'dest.idEstrangeiro', problema: 'obrigatório no exterior (E03a)' });
  if (typeof ender?.cPais !== 'string' || !/^\d{4}$/u.test(ender.cPais) || ender.cPais === '1058') problemas.push({ campo: 'dest.enderDest.cPais', problema: 'país do BACEN do exterior' });
  if (typeof ender?.xPais !== 'string' || ender.xPais.trim() === '') problemas.push({ campo: 'dest.enderDest.xPais', problema: 'obrigatório no exterior' });
  if (ender?.UF !== 'EX' || ender?.cMun !== '9999999') problemas.push({ campo: 'dest.enderDest', problema: 'exterior usa UF EX e cMun 9999999' });
  return problemas;
}

export function conferenciasNfe(model: 'nfe' | 'nfce' = 'nfe'): Conferencias {
  const ibs = (sub: string, aliquota: string, valor: string) => ({
    grupo: 'imposto.IBSCBS.gIBSCBS', base: 'vBC_cents', aliquota: `${sub}.${aliquota}`, valor: `${sub}.${valor}`,
    pularSe: [`${sub}.gDif`, `${sub}.gRed`, `${sub}.pDif_ppm`, 'gRed'],
  });
  return {
    obrigatorios: [
      'ide', 'ide.natOp', 'ide.mod', 'ide.tpNF', 'ide.idDest', 'ide.cMunFG', 'ide.tpEmis', 'ide.finNFe', 'ide.indFinal', 'ide.indPres', 'det', `${T}.vNF_cents`,
      'transp.modFrete', 'pag.detPag.tPag', 'pag.detPag.vPag_cents', ...(model === 'nfe' ? ['dest', 'dest.xNome', 'dest.indIEDest'] : []),
    ],
    obrigatoriosPorItem: [
      'prod.cProd', 'prod.xProd', 'prod.NCM', 'prod.CFOP', 'prod.uCom', 'prod.qCom_dec', 'prod.vProd_cents', 'prod.uTrib', 'prod.qTrib_dec', 'imposto.ICMS',
      'imposto.PIS', 'imposto.COFINS',
    ],
    obrigatoriosEmitente: ['xNome', 'IE', 'CRT', 'enderEmit.cMun', 'enderEmit.UF'],
    itens: 'det',
    somas: [
      [`${T}.vProd_cents`, 'prod.vProd_cents'], [`${T}.vDesc_cents`, 'prod.vDesc_cents'], [`${T}.vFrete_cents`, 'prod.vFrete_cents'],
      [`${T}.vSeg_cents`, 'prod.vSeg_cents'], [`${T}.vOutro_cents`, 'prod.vOutro_cents'],
      [`${T}.vBC_cents`, 'imposto.ICMS.*.vBC_cents'], [`${T}.vICMS_cents`, 'imposto.ICMS.*.vICMS_cents'],
      [`${T}.vPIS_cents`, 'imposto.PIS.*.vPIS_cents'], [`${T}.vCOFINS_cents`, 'imposto.COFINS.*.vCOFINS_cents'],
      [`${T}.vIPI_cents`, 'imposto.IPI.IPITrib.vIPI_cents'],
      ['total.IBSCBSTot.vBCIBSCBS_cents', 'imposto.IBSCBS.gIBSCBS.vBC_cents'],
      ['total.IBSCBSTot.gCBS.vCBS_cents', 'imposto.IBSCBS.gIBSCBS.gCBS.vCBS_cents'],
    ],
    formulas: [{
      total: `${T}.vNF_cents`,
      mais: [`${T}.vProd_cents`, `${T}.vST_cents`, `${T}.vFCPST_cents`, `${T}.vFrete_cents`, `${T}.vSeg_cents`, `${T}.vOutro_cents`, `${T}.vII_cents`, `${T}.vIPI_cents`, `${T}.vIPIDevol_cents`, 'total.ISSQNtot.vServ_cents'],
      menos: [`${T}.vDesc_cents`, `${T}.vICMSDeson_cents`],
    }],
    aritmetica: [
      { grupo: 'imposto.ICMS.*', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents', pularSe: ['pDif_ppm'] },
      { grupo: 'imposto.PIS.*', base: 'vBC_cents', aliquota: 'pPIS_ppm', valor: 'vPIS_cents' },
      { grupo: 'imposto.COFINS.*', base: 'vBC_cents', aliquota: 'pCOFINS_ppm', valor: 'vCOFINS_cents' },
      ibs('gIBSUF', 'pIBSUF_ppm', 'vIBSUF_cents'), ibs('gIBSMun', 'pIBSMun_ppm', 'vIBSMun_cents'), ibs('gCBS', 'pCBS_ppm', 'vCBS_cents'),
    ],
    iguais: [['ide.mod', model === 'nfe' ? '55' : '65']],
    regrasPorItem: [regraCEnq],
    regrasDocumento: [regraExterior],
  };
}

export const nfe: ModeloSimulado = {
  tipo: 'nfe', rota: 'nfe', mod: '55', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFE', inutilizacao: true, recebidos: true, contingencia: ['svc', 'epec'],
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfe'),
  // F4-E4: complementar (finNFe 2) e devolução (finNFe 4) com NFref (contrato ONB-102).
  finalidades: ['devolucao', 'complementar'],
};
