/**
 * F4-D3b, refeito na R27-B0: NF-e (55) no simulador v2, nos caminhos do corpo público (`itens[]`, `total` achatado). Regras do
 * MOC 7.0 Anexo I que o emissor confere (`app/contrato_v2/regras.py` do commit do contrato): W16-10 (vNF), E01-20, E04 e E05
 * (destinatário), Q01 e S01 (PIS e COFINS), O09-10 (cEnq), B25/BA02 (nota referenciada), E03a (exterior).
 *
 * R27-B2: CBS e IBS por fora (NT 2025.002 v1.61: vItem VB01, vNFTot W60, tolerância de R$ 0,01 nas regras 1041, 1052 e 1069),
 * quantidade × unitário (I11), pagamento e troco (YA02, YA03 e YA09) e o que Simples e MEI não informam (NT 2026.005 v1.01, 2.3).
 */
import { isValidAccessKey } from '../../../../shared/src/fiscal-keys.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';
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

const NT_RTC = 'NT 2025.002-RTC v1.61';
const NT_SIMPLES = 'NT 2026.005 v1.01, 2.3';
/** LC 214, art. 542: PIS e COFINS acabam; desde a mesma data o `vItem` soma CBS e IBS (NT 2026.008 v1.02). */
export const PIS_COFINS_EXTINTOS = '2027-01-01';
/** Etapa 3 da NT 2025.002 v1.61: `vItem` e `vNFTot` passam a ser obrigatórios com o grupo IBSCBS. */
const VITEM_OBRIGATORIO = '2027-04-26';

const itensDe = (corpo: Record<string, unknown>) => pegar(corpo, 'itens').filter(ehObjeto);
const emissao = (corpo: Record<string, unknown>) => String(corpo.dhEmi ?? corpo.data_emissao ?? '').slice(0, 10);
const cents = (raiz: unknown, caminho: string): number => pegar(raiz, caminho).reduce<number>((total, item) => total + (typeof item === 'number' ? item : 0), 0);
const informado = (raiz: unknown, caminho: string) => pegar(raiz, caminho).some((item) => item !== null && item !== undefined);

/** I11: quantidade × unitário, em NBR 5891, dá o vProd; o unitário vem em centavos ou em decimal, nunca nos dois. */
function regraUnitario(item: Record<string, unknown>, indice: number): Detalhe[] {
  const { vUnCom_cents: centavos, vUnCom_dec: decimal, qCom_dec: quantidade, vProd_cents: vProd } = item;
  if ((typeof centavos === 'number') === (typeof decimal === 'string')) return [regra('prod/vUnCom', 'I10a: informe vUnCom_cents ou vUnCom_dec, só um', null, { item: indice + 1 })];
  // Quantidade com 4 casas × unitário em reais com 10 casas → centavos.
  const escalado = (texto: string, casas: number) => { const [inteiro, fracao = ''] = texto.split('.'); return BigInt(inteiro + fracao.padEnd(casas, '0')); };
  const unitario = typeof decimal === 'string' ? escalado(decimal, 10) : BigInt(centavos as number) * 10n ** 8n;
  const esperado = Number(divideRoundHalfEven(escalado(String(quantidade), 4) * unitario, 10n ** 12n));
  return esperado === vProd ? [] : [regra('prod/vProd', 'I11: vProd difere de qCom × vUnCom', vProd as number, { item: indice + 1, esperado })];
}

const vItemDevido = (item: Record<string, unknown>, corpo: Record<string, unknown>): number => cents(item, 'vProd_cents') - cents(item, 'vDesc_cents') + cents(item, 'vFrete_cents')
  + cents(item, 'vSeg_cents') + cents(item, 'vOutro_cents') + cents(item, 'ICMS.vICMSST_cents') + cents(item, 'ICMS.vFCPST_cents') + cents(item, 'IPI.vIPI_cents')
  + (emissao(corpo) >= PIS_COFINS_EXTINTOS ? cents(item, 'IBSCBS.gIBSCBS.gCBS.vCBS_cents') + cents(item, 'IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents') + cents(item, 'IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents') : 0);

/** VB01-10 (vItem = soma dos valores do item) e W60-10 (vNFTot = soma dos vItem). */
function regraTotalDoItem(corpo: Record<string, unknown>): Detalhe[] {
  const problemas: Detalhe[] = [];
  let esperado = 0;
  itensDe(corpo).forEach((item, indice) => {
    if (!informado(item, 'vItem_cents')) return;
    const devido = vItemDevido(item, corpo);
    esperado += devido;
    if (item.vItem_cents !== devido) problemas.push({ item: indice + 1, tag: 'vItem', regra: `${NT_RTC}, VB01-10 (1105): vItem difere da soma dos valores do item`, esperado: devido, recebido: cents(item, 'vItem_cents') });
  });
  const vNFTot = informado(corpo, 'total.vNFTot_cents') ? cents(corpo, 'total.vNFTot_cents') : null;
  const temVItem = itensDe(corpo).some((item) => informado(item, 'vItem_cents'));
  if (vNFTot === null ? temVItem : !temVItem || vNFTot !== esperado) {
    problemas.push({ tag: 'total/vNFTot', regra: `${NT_RTC}, W60-10 (1094): vNFTot difere da soma dos vItem`, esperado: temVItem ? esperado : null, recebido: vNFTot });
  }
  return problemas;
}

/** VB01-05 e W60-05, desde a etapa 3. */
function regraTotalObrigatorio(corpo: Record<string, unknown>): Detalhe[] {
  if (emissao(corpo) < VITEM_OBRIGATORIO) return [];
  const itens = itensDe(corpo);
  const problemas: Detalhe[] = itens.flatMap((item, indice) => (informado(item, 'IBSCBS.gIBSCBS') && !informado(item, 'vItem_cents')
    ? [{ item: indice + 1, tag: 'vItem', regra: `${NT_RTC}, VB01-05 (1137): item com gIBSCBS sem vItem`, recebido: null }] : []));
  if (itens.some((item) => informado(item, 'IBSCBS')) && !informado(corpo, 'total.vNFTot_cents')) problemas.push({ tag: 'total/vNFTot', regra: `${NT_RTC}, W60-05 (1004): IBSCBSTot sem vNFTot`, recebido: null });
  return problemas;
}

/** YA02, YA03 e YA09: o pagamento fecha no vNFTot quando ele existe; senão, no vNF. */
function regraPagamento(corpo: Record<string, unknown>): Detalhe[] {
  // Total que não fecha: a recusa é a dele, o pagamento não tem com que fechar.
  if (regraTotalDoItem(corpo).length > 0) return [];
  const pagamentos = pegar(corpo, 'pag.detPag').filter(ehObjeto);
  const sem = pagamentos.some((item) => item.tPag === '90');
  if (corpo.finNFe === '3' || corpo.finNFe === '4') {
    if (pagamentos.length === 0 || pagamentos.some((item) => item.tPag !== '90')) return [regra('pag/detPag/tPag', 'YA02 (871): NF-e de ajuste ou devolução deve usar tPag 90')];
  }
  if (pagamentos.some((item) => item.tPag === '90' && item.vPag_cents !== 0)) return [regra('pag/detPag/vPag', 'YA03 (904): tPag 90 (sem pagamento) com vPag diferente de zero')];
  const total = cents(corpo, informado(corpo, 'total.vNFTot_cents') ? 'total.vNFTot_cents' : 'total.vNF_cents');
  const pago = cents(corpo, 'pag.detPag.vPag_cents');
  const troco = informado(corpo, 'pag.vTroco_cents') ? cents(corpo, 'pag.vTroco_cents') : null;
  const dispensado = sem || corpo.finNFe === '3' || corpo.finNFe === '4' || pagamentos.some((item) => item.tPag === '91');
  if (!dispensado && pago < total) return [regra('pag/detPag/vPag', 'YA03-10 (865): total dos pagamentos menor que o total da nota', pago, { esperado: total })];
  if (pago > total && troco === null) return [regra('pag/vTroco', 'YA03-20 (866): pagamentos maiores que o total da nota sem vTroco', null, { esperado: pago - total })];
  return troco !== null && troco !== pago - total ? [regra('pag/vTroco', 'YA09-10 (869): valor do troco difere de vPag - total da nota', troco, { esperado: pago - total })] : [];
}

/** O MEI não informa IBSCBS; o Simples na guia única informa só CST e cClassTrib. O emissor confere na emissão de 2027 em diante. */
function regraSimples(corpo: Record<string, unknown>): Detalhe[] {
  if (emissao(corpo) < PIS_COFINS_EXTINTOS) return [];
  const crt = String(pegar(corpo, 'emitente.crt')[0] ?? '');
  return itensDe(corpo).flatMap((item, indice): Detalhe[] => {
    if (crt === '4' && informado(item, 'IBSCBS')) return [{ item: indice + 1, tag: 'IBSCBS', regra: `${NT_SIMPLES}: CRT 4 não informa o grupo IBSCBS`, recebido: 'informado' }];
    if (crt === '1' && informado(item, 'IBSCBS.gIBSCBS')) return [{ item: indice + 1, tag: 'IBSCBS/gIBSCBS', regra: `${NT_SIMPLES}: CRT 1 sem opção pelo regime regular informa só CST e cClassTrib`, recebido: 'informado' }];
    return [];
  });
}

/** Q01-20 e S01-20, exceção 2: depois da extinção a NF-e sai sem os grupos. O emissor publicado ainda não declara (ONB-R27-12). */
const semPisCofins = (corpo: Record<string, unknown>, pedidos: ReadonlySet<string>) => pedidos.has('pis_cofins_opcional') && emissao(corpo) >= PIS_COFINS_EXTINTOS;

export function conferenciasNfe(model: 'nfe' | 'nfce' = 'nfe'): Conferencias {
  const ibs = (sub: string, aliquota: string, valor: string) => ({
    grupo: 'IBSCBS.gIBSCBS', base: 'vBC_cents', aliquota: `${sub}.${aliquota}`, valor: `${sub}.${valor}`, pularSe: [`${sub}.gDif`],
    efetiva: `${sub}.gRed.pAliqEfet_ppm`, tolerancia: 1,
  });
  const somado = ['vProd', 'vDesc', 'vFrete', 'vSeg', 'vOutro'].map((tag) => [`total.${tag}_cents`, `${tag}_cents`] as const);
  return {
    exigidos: model === 'nfe' ? [
      ['destinatario', `${MOC}, E01-20 (719): NF-e sem a identificação do destinatário`], ['destinatario.nome', `${MOC}, E04 (724): NF-e sem o nome do destinatário`],
      ['destinatario.logradouro', `${MOC}, E05 (726): NF-e sem endereço do destinatário`],
    ] : [],
    exigidosPorItem: [['ICMS', `${MOC}, N01: item sem ICMS`], ...(model === 'nfe' ? [['PIS', `${MOC}, Q01 (745): NF-e sem grupo do PIS`, semPisCofins], ['COFINS', `${MOC}, S01 (748): NF-e sem grupo da COFINS`, semPisCofins]] as const : [])],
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
    regrasPorItem: [regraCEnq, regraUnitario],
    regrasDocumento: [...(model === 'nfe' ? [regraExterior, regraReferencias] : []), regraSimples, regraTotalObrigatorio, regraPagamento],
    regrasTotais: [regraTotalDoItem],
  };
}

export const nfe: ModeloSimulado = {
  tipo: 'nfe', rota: 'nfe', mod: '55', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chNFe',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFE', servicosDeNumero: true, contingencia: true, municipioEmitente: 'emitente.codigo_municipio',
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfe'),
};