/**
 * F4-D3b, refeito na R27-B0: NF-e (55) no simulador v2, nos caminhos do corpo público (`itens[]`, `total` achatado). Regras do
 * MOC 7.0 Anexo I que o emissor confere (`app/contrato_v2/regras.py` do commit do contrato): W16-10 (vNF), E01-20, E04 e E05
 * (destinatário), Q01 e S01 (PIS e COFINS), O09-10 (cEnq), B25/BA02 (nota referenciada), E03a (exterior).
 */
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { ehObjeto, pegar, type Conferencias, type Detalhe } from '../envelope.js';
import type { ModeloSimulado } from './index.js';

const MOC = 'MOC 7.0, Anexo I';
const regra = (tag: string, texto: string, recebido: Detalhe[string] = null, extra: Detalhe = {}): Detalhe => ({ ...extra, tag, regra: `${MOC}, ${texto}`, recebido });

const FAIXA_CENQ: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  '02': ['301', '399'], '52': ['301', '399'], '04': ['001', '099'], '54': ['001', '099'], '05': ['101', '199'], '55': ['101', '199'],
});

function regraCEnq(item: Record<string, unknown>, indice: number): Detalhe[] {
  const ipi = item.IPI;
  if (!ehObjeto(ipi)) return [];
  const faixa = FAIXA_CENQ[String(ipi.CST)];
  const cEnq = String(ipi.cEnq);
  return faixa && (cEnq < faixa[0] || cEnq > faixa[1]) ? [regra('IPI/cEnq', `O09-10 (388): CST ${String(ipi.CST)} pede cEnq de ${faixa[0]} a ${faixa[1]}`, cEnq, { item: indice + 1 })] : [];
}

/** Destinatário no exterior (idDest 3): idEstrangeiro (E03a), UF EX, município 9999999 e o país do Banco Central. */
function regraExterior(corpo: Record<string, unknown>): Detalhe[] {
  if (corpo.idDest !== '3') return [];
  const dest = ehObjeto(corpo.destinatario) ? corpo.destinatario : {};
  const problemas: Detalhe[] = [];
  if (typeof dest.idEstrangeiro !== 'string' || !(dest.idEstrangeiro === '' || /^[0-9A-Za-z.:/ -]{5,20}$/u.test(dest.idEstrangeiro))) problemas.push(regra('dest/idEstrangeiro', 'E03a (720): operação com exterior deve informar idEstrangeiro'));
  if (typeof dest.cPais !== 'string' || dest.cPais === '1058' || typeof dest.xPais !== 'string') problemas.push(regra('dest/enderDest/cPais', 'E14: país do exterior'));
  if (dest.uf !== 'EX' || dest.codigo_municipio !== '9999999') problemas.push(regra('dest/enderDest', 'E10/E12: exterior usa UF EX e cMun 9999999'));
  return problemas;
}

/** Complementar (finNFe 2) e devolução (finNFe 4) referenciam a nota original; chave com DV (BA02-10). */
function regraReferencias(corpo: Record<string, unknown>): Detalhe[] {
  const chaves = pegar(corpo, 'NFref.refNFe').filter((item) => item !== null);
  if (chaves.some((chave) => typeof chave !== 'string' || !isValidAccessKey(chave))) return [regra('NFref/refNFe', 'BA02-10 (547): chave de acesso referenciada com DV inválido')];
  if (corpo.finNFe === '2' && chaves.length !== 1) return [regra('NFref', 'B25 (254): NF-e complementar não possui NF referenciada', chaves.length)];
  if (corpo.finNFe === '4' && chaves.length === 0) return [regra('NFref', 'B25 (321): NF-e de devolução de mercadoria não possui documento referenciado')];
  return [];
}

export function conferenciasNfe(model: 'nfe' | 'nfce' = 'nfe'): Conferencias {
  const ibs = (sub: string, aliquota: string, valor: string) => ({
    grupo: 'IBSCBS.gIBSCBS', base: 'vBC_cents', aliquota: `${sub}.${aliquota}`, valor: `${sub}.${valor}`, pularSe: [`${sub}.gDif`, `${sub}.gRed`],
  });
  const somado = ['vProd', 'vDesc', 'vFrete', 'vSeg', 'vOutro'].map((tag) => [`total.${tag}_cents`, `${tag}_cents`] as const);
  return {
    exigidos: model === 'nfe' ? [
      ['destinatario', `${MOC}, E01-20 (719): NF-e sem a identificação do destinatário`], ['destinatario.nome', `${MOC}, E04 (724): NF-e sem o nome do destinatário`],
      ['destinatario.logradouro', `${MOC}, E05 (726): NF-e sem endereço do destinatário`],
    ] : [],
    exigidosPorItem: [['ICMS', `${MOC}, N01: item sem ICMS`], ...(model === 'nfe' ? [['PIS', `${MOC}, Q01 (745): NF-e sem grupo do PIS`], ['COFINS', `${MOC}, S01 (748): NF-e sem grupo da COFINS`]] as const : [])],
    itens: 'itens',
    somas: [
      ...somado, ['total.vBC_cents', 'ICMS.vBC_cents'], ['total.vICMS_cents', 'ICMS.vICMS_cents'], ['total.vPIS_cents', 'PIS.vPIS_cents'],
      ['total.vCOFINS_cents', 'COFINS.vCOFINS_cents'], ['total.vIPI_cents', 'IPI.vIPI_cents'], ['total.IBSCBSTot.vBCIBSCBS_cents', 'IBSCBS.gIBSCBS.vBC_cents'],
      ['total.IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents', 'IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents'], ['total.IBSCBSTot.gIBS.vIBS_cents', 'IBSCBS.gIBSCBS.vIBS_cents'],
      ['total.IBSCBSTot.gCBS.vCBS_cents', 'IBSCBS.gIBSCBS.gCBS.vCBS_cents'],
    ],
    soComItem: [
      ['total.vFCPUFDest_cents', 'ICMSUFDest'], ['total.vICMSUFDest_cents', 'ICMSUFDest'], ['total.vICMSUFRemet_cents', 'ICMSUFDest'],
      ['total.IBSCBSTot.gIBS', 'IBSCBS.gIBSCBS'], ['total.IBSCBSTot.gCBS', 'IBSCBS.gIBSCBS'],
    ],
    formulas: [{
      total: 'total.vNF_cents',
      mais: ['vProd', 'vST', 'vFCPST', 'vFrete', 'vSeg', 'vOutro', 'vII', 'vIPI', 'vIPIDevol'].map((tag) => `total.${tag}_cents`).concat('total.ISSQNtot.vServ_cents'),
      menos: ['total.vDesc_cents', 'total.vICMSDeson_cents'],
    }],
    aritmetica: [
      { grupo: 'ICMS', base: 'vBC_cents', aliquota: 'pICMS_ppm', valor: 'vICMS_cents', pularSe: ['pDif_ppm'] },
      { grupo: 'PIS', base: 'vBC_cents', aliquota: 'pPIS_ppm', valor: 'vPIS_cents' },
      { grupo: 'COFINS', base: 'vBC_cents', aliquota: 'pCOFINS_ppm', valor: 'vCOFINS_cents' },
      { grupo: 'IPI', base: 'vBC_cents', aliquota: 'pIPI_ppm', valor: 'vIPI_cents' },
      ibs('gIBSUF', 'pIBSUF_ppm', 'vIBSUF_cents'), ibs('gIBSMun', 'pIBSMun_ppm', 'vIBSMun_cents'), ibs('gCBS', 'pCBS_ppm', 'vCBS_cents'),
    ],
    regrasPorItem: [regraCEnq],
    regrasDocumento: model === 'nfe' ? [regraExterior, regraReferencias] : [],
  };
}

export const nfe: ModeloSimulado = {
  tipo: 'nfe', rota: 'nfe', mod: '55', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chNFe',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFE', servicosDeNumero: true, contingencia: true, municipioEmitente: 'emitente.codigo_municipio',
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfe'),
};