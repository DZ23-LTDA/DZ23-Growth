/**
 * F4-D3b, refeito na R27-B0: NF-e (55) no simulador v2, nos caminhos do corpo público (`itens[]`, `total` achatado). Regras do
 * MOC 7.0 Anexo I que o emissor confere (`app/contrato_v2/regras.py` do commit do contrato): W16-10 (vNF), E01-20, E04 e E05
 * (destinatário), Q01 e S01 (PIS e COFINS), O09-10 (cEnq), B25/BA02 (nota referenciada), E03a (exterior).
 *
 * R27-B2: CBS e IBS por fora (NT 2025.002 v1.61: vItem VB01, vNFTot W60, tolerância de R$ 0,01 nas regras 1041, 1052 e 1069),
 * quantidade × unitário (I11), pagamento e troco (YA02, YA03 e YA09) e o que Simples e MEI não informam (NT 2026.005 v1.01, 2.3).
 * R27-B6: CFOP × operação (I08), destinatário (E12, E16a, E17), regras da NFC-e, origem (N11-10), alíquotas do ano e par CST/cClassTrib.
 */
import { reformCharges } from '../../../../api/src/fiscal/tax-rules/reform-calendar.js';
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
/** Desde quando a NF-e pode sair sem os grupos de PIS e COFINS (NT 2025.002-RTC v1.62, Q01-20 e S01-20, exceção 2). O `vItem` soma CBS e IBS desde
 * o início da cobrança (obs. 2 da mesma nota), que vem do catálogo de regras. */
export const PIS_COFINS_EXTINTOS = '2027-01-01';
/** Etapa 3 da NT 2025.002 v1.61: `vItem` e `vNFTot` passam a ser obrigatórios com o grupo IBSCBS. */
const VITEM_OBRIGATORIO = '2027-04-26';

const itensDe = (corpo: Record<string, unknown>) => pegar(corpo, 'itens').filter(ehObjeto);
const emissao = (corpo: Record<string, unknown>) => String(corpo.dhEmi ?? corpo.data_emissao ?? '').slice(0, 10);
const cents = (raiz: unknown, caminho: string): number => pegar(raiz, caminho).reduce<number>((total, item) => total + (typeof item === 'number' ? item : 0), 0);
const informado = (raiz: unknown, caminho: string) => pegar(raiz, caminho).some((item) => item !== null && item !== undefined);

const vazio = (valor: unknown) => valor === null || valor === undefined || valor === '';

/** I08-20 a I08-60 (CFOP × operação), E12, E16a e E17 (destinatário × operação) da NF-e. */
function regraOperacao(corpo: Record<string, unknown>): Detalhe[] {
  const { tpNF, idDest } = corpo;
  const problemas: Detalhe[] = [];
  itensDe(corpo).forEach((item, indice) => {
    const cfop = String(item.CFOP);
    const inicio = cfop.charAt(0);
    const falha = (errado: boolean, texto: string) => { if (errado) problemas.push(regra('CFOP', texto, cfop, { item: indice + 1 })); };
    falha(tpNF === '1' && '123'.includes(inicio), 'I08-20 (518): CFOP de entrada para NF-e de saída');
    falha(tpNF === '0' && '567'.includes(inicio), 'I08-30 (519): CFOP de saída para NF-e de entrada');
    falha('37'.includes(inicio) && idDest !== '3', 'I08-30 (731): CFOP de operação com exterior e idDest diferente de 3');
    falha('26'.includes(inicio) && idDest !== '2', 'I08-40 (732): CFOP de operação interestadual e idDest diferente de 2');
    falha('15'.includes(inicio) && idDest !== '1', 'I08-60 (733): CFOP de operação interna e idDest diferente de 1');
  });
  const dest = corpo.destinatario;
  if (!ehObjeto(dest)) return problemas;
  const emitente = ehObjeto(corpo.emitente) ? corpo.emitente : {};
  const { indIEDest, IE } = dest;
  if (indIEDest === '1' && vazio(IE)) problemas.push(regra('dest/IE', 'E17 (728): NF-e sem informação da IE do destinatário'));
  if (indIEDest === '2' && !vazio(IE)) problemas.push(regra('dest/IE', 'E17 (791): destinatário isento de IE com a informação da IE', 'informado'));
  if (idDest === '3' && indIEDest !== '9') problemas.push(regra('dest/indIEDest', 'E16a (790): operação com exterior para destinatário contribuinte de ICMS', String(indIEDest)));
  if (tpNF === '1' && idDest !== '3' && indIEDest === '9' && corpo.indFinal !== '1') problemas.push(regra('indFinal', 'E16a-40 (696): operação com não contribuinte tem de ser com consumidor final', String(corpo.indFinal)));
  if (tpNF === '1' && !vazio(dest.uf)) {
    const mesmaUf = dest.uf === emitente.uf;
    if (idDest === '2' && mesmaUf && dest.documento !== emitente.cnpj) problemas.push(regra('idDest', 'E12 (772): operação interestadual e UF de destino igual à UF do emitente', '2'));
    if (idDest === '1' && !mesmaUf && corpo.indFinal === '0') problemas.push(regra('idDest', 'E12 (773): operação interna e UF de destino difere da UF do emitente', '1'));
  }
  return problemas;
}

const NFCE_CST = ['00', '20', '40', '41', '60', '90'];
const NFCE_CSOSN = ['102', '103', '300', '400', '500', '900'];
const NFCE_CFOP = ['5101', '5102', '5103', '5104', '5115'];
const NFCE_CFOP_ST = ['5405', '5656', '5667'];
const NFCE_GRUPOS = [['ICMSUFDest', 'NA01-20 (807): NFC-e com grupo de ICMS para a UF de destino'], ['IPI', 'O01-10 (742): NFC-e com grupo do IPI'], ['II', 'P01 (743): NFC-e com grupo do II'],
  ['PISST', 'R01 (746): NFC-e com grupo do PIS-ST'], ['COFINSST', 'T01 (749): NFC-e com grupo da COFINS-ST'], ['impostoDevol', 'UA01-20 (390): NFC-e com grupo de devolução de tributos']] as const;
const NFCE_TPAG: Readonly<Record<string, string>> = { '14': '857: Duplicata Mercantil', '90': '899: Sem Pagamento', '99': '436: 99-Outros' };

/** O que só vale na NFC-e: venda interna, presencial ou de entrega, a consumidor final, sem frete, com os CST, CFOP e pagamentos dela. */
function regraNfce(corpo: Record<string, unknown>): Detalhe[] {
  const problemas: Detalhe[] = [];
  const falha = (errado: boolean, tag: string, texto: string, recebido: unknown, extra: Detalhe = {}) => { if (errado) problemas.push(regra(tag, texto, vazio(recebido) ? null : String(recebido), extra)); };
  falha(corpo.tpNF === '0', 'tpNF', 'B11 (706): NFC-e para operação de entrada', corpo.tpNF);
  falha(corpo.idDest !== '1', 'idDest', 'B11a (707): NFC-e para operação interestadual ou com o exterior', corpo.idDest);
  falha(corpo.finNFe !== '1', 'finNFe', 'B25 (715): NFC-e com finalidade diferente de normal', corpo.finNFe);
  falha(corpo.indFinal === '0', 'indFinal', 'B25a (716): NFC-e em operação não destinada a consumidor final', corpo.indFinal);
  falha(corpo.indPres !== '1' && corpo.indPres !== '4', 'indPres', 'B25b (717): NFC-e em operação não presencial', corpo.indPres);
  if (ehObjeto(corpo.destinatario)) {
    falha(corpo.destinatario.indIEDest !== '9', 'dest/indIEDest', 'E16a-10 (789): NFC-e para destinatário contribuinte de ICMS', corpo.destinatario.indIEDest);
    falha(!vazio(corpo.destinatario.IE), 'dest/IE', 'E17 (729): NFC-e com informação da IE do destinatário', 'informado');
  }
  const frete = ehObjeto(corpo.transp) ? corpo.transp.modFrete : '9';
  falha(frete !== '9' && corpo.indPres !== '4', 'transp/modFrete', 'X02-10 (753): NFC-e com frete e não é entrega a domicílio', frete);
  pegar(corpo, 'pag.detPag').filter(ehObjeto).forEach((pagamento, indice) => {
    const tPag = String(pagamento.tPag);
    falha(tPag in NFCE_TPAG, `pag/detPag[${indice + 1}]/tPag`, `YA02 (${NFCE_TPAG[tPag]!} como meio de pagamento na NFC-e)`, tPag);
    if (['03', '04', '17'].includes(tPag) && !ehObjeto(pagamento.card)) {
      problemas.push({ tag: `pag/detPag[${indice + 1}]/card`, regra: 'NT 2023.004 v1.20, YA (391): pagamento por cartão ou PIX sem o grupo card', recebido: null });
    }
  });
  itensDe(corpo).forEach((item, indice) => {
    const extra = { item: indice + 1 };
    for (const [grupo, texto] of NFCE_GRUPOS) falha(informado(item, grupo), grupo, texto, 'informado', extra);
    if (!ehObjeto(item.ICMS)) return;
    const { CST, CSOSN } = item.ICMS;
    const aceito = vazio(CST) ? NFCE_CSOSN.includes(String(CSOSN)) : NFCE_CST.includes(String(CST));
    if (!aceito) return falha(true, 'ICMS/CST', 'N12-30 (766) e N12a-20: CST ou CSOSN que a NFC-e não aceita', vazio(CST) ? CSOSN : CST, extra);
    const cfops = CST === '60' || CSOSN === '500' ? NFCE_CFOP_ST : NFCE_CFOP;
    falha(!cfops.includes(String(item.CFOP)), 'CFOP', 'N12-40/N12-50 (382): CFOP não permitido para o CST/CSOSN na NFC-e', item.CFOP, extra);
  });
  return problemas;
}

/**
 * Alíquotas cheias por ano: 2026, LC 214, arts. 343 e 346; 2027, art. 344 (IBS) e Resolução do Senado 61/2026 (CBS). Ano fora da lista não é
 * conferido aqui.
 */
const ALIQUOTAS_DO_ANO: Readonly<Record<string, { uf: number; mun: number; cbs: number }>> = {
  2026: { uf: 1_000, mun: 0, cbs: 9_000 }, 2027: { uf: 500, mun: 500, cbs: 104_000 },
};

/**
 * Exceção 2 das regras UB18-10, UB37-10 e UB56: a complementar e a devolução levam a alíquota da nota de origem. A CBS só entra nela desde 2027,
 * como no emissor (`_entes_fora`).
 */
const levaAliquotaDaOrigem = (corpo: Record<string, unknown>, tag: string) => (corpo.finNFe === '2' || corpo.finNFe === '4')
  && (tag !== 'gCBS.pCBS_ppm' || emissao(corpo).slice(0, 4) >= '2027');

/** N11-10 (origem, menos no MEI), UB14-20 (CST e cClassTrib são um par) e UB18-10, UB37-10 e UB56 (alíquota do ano). */
function regraClassificacao(corpo: Record<string, unknown>): Detalhe[] {
  const crt = String(pegar(corpo, 'emitente.crt')[0] ?? '');
  const ano = ALIQUOTAS_DO_ANO[emissao(corpo).slice(0, 4)];
  return itensDe(corpo).flatMap((item, indice): Detalhe[] => {
    const problemas: Detalhe[] = [];
    const falha = (tag: string, texto: string, recebido: unknown, esperado: Detalhe[string] = null) =>
      problemas.push({ item: indice + 1, tag, regra: `${NT_RTC}, ${texto}`, esperado, recebido: vazio(recebido) ? null : String(recebido) });
    if (ehObjeto(item.ICMS) && crt !== '4' && vazio(item.ICMS.orig)) falha('ICMS/orig', 'N11-10 (966): origem da mercadoria obrigatória quando o CRT não é 4', null);
    if (!ehObjeto(item.IBSCBS)) return problemas;
    const { CST, cClassTrib } = item.IBSCBS;
    if (!String(cClassTrib).startsWith(String(CST))) falha('IBSCBS/cClassTrib', 'UB14-20 (1024): cClassTrib não é do CST informado', cClassTrib);
    if (!ano || !informado(item, 'IBSCBS.gIBSCBS')) return problemas;
    const grupo = 'IBSCBS.gIBSCBS';
    for (const [caminho, texto, devida] of [
      ['gIBSUF.pIBSUF_ppm', 'UB18-10 (1026): alíquota do IBS da UF', ano.uf], ['gIBSMun.pIBSMun_ppm', 'UB37-10 (1036): alíquota do IBS do município', ano.mun],
      ['gCBS.pCBS_ppm', 'UB56-10 (1037): alíquota da CBS', ano.cbs],
    ] as const) {
      const [recebida] = pegar(item, `${grupo}.${caminho}`);
      if (recebida !== devida && !levaAliquotaDaOrigem(corpo, caminho)) falha(`${grupo}.${caminho}`, `${texto} difere da do ano`, recebida, devida);
    }
    return problemas;
  });
}

/** I11: quantidade × unitário, em NBR 5891, dá o vProd; o unitário vem em centavos ou em decimal, nunca nos dois. */
function regraUnitario(item: Record<string, unknown>, indice: number): Detalhe[] {
  const { vUnCom_cents: centavos, vUnCom_dec: decimal, qCom_dec: quantidade, vProd_cents: vProd } = item;
  if ((typeof centavos === 'number') === (typeof decimal === 'string')) return [regra('prod/vUnCom', 'I10a: informe vUnCom_cents ou vUnCom_dec, só um', null, { item: indice + 1 })];
  const decimalValido = (texto: unknown, casas: number) => typeof texto === 'string' && new RegExp(`^\\d+(\\.\\d{1,${casas}})?$`, 'u').test(texto);
  if (!decimalValido(quantidade, 4) || (typeof decimal === 'string' && !decimalValido(decimal, 10))) return [regra('prod/qCom', 'I10 e I10a: quantidade ou unitário fora do formato', null, { item: indice + 1 })];
  // Quantidade com 4 casas × unitário em reais com 10 casas → centavos.
  const escalado = (texto: string, casas: number) => { const [inteiro, fracao = ''] = texto.split('.'); return BigInt(inteiro + fracao.padEnd(casas, '0')); };
  const unitario = typeof decimal === 'string' ? escalado(decimal, 10) : BigInt(centavos as number) * 10n ** 8n;
  const esperado = Number(divideRoundHalfEven(escalado(String(quantidade), 4) * unitario, 10n ** 12n));
  return esperado === vProd ? [] : [regra('prod/vProd', 'I11: vProd difere de qCom × vUnCom', vProd as number, { item: indice + 1, esperado })];
}

/**
 * VB01-10 inteira. ICMS, FCP próprio, PIS e COFINS já estão no preço; o valor do serviço é o próprio vProd (W07-10). Desde o início da cobrança somam CBS, IBS
 * e Imposto Seletivo, e na importação vale o vItem informado (NT 2026.008 v1.02, item 1 e exceção 2).
 */
function vItemDevido(item: Record<string, unknown>, corpo: Record<string, unknown>): number {
  const somar = (...caminhos: string[]) => caminhos.reduce((total, caminho) => total + cents(item, `${caminho}_cents`), 0);
  const marcado = (caminho: string) => pegar(item, caminho)[0] === '1';
  const cobra = reformCharges(emissao(corpo));
  if (cobra && String(item.CFOP).startsWith('3')) return cents(item, 'vItem_cents');
  return somar('vProd', 'vFrete', 'vSeg', 'vOutro', 'ICMS.vICMSST', 'ICMS.vICMSMonoReten', 'ICMS.vFCPST', 'II.vII', 'IPI.vIPI', 'impostoDevol.IPI.vIPIDevol') - somar('vDesc')
    - (marcado('ICMS.indDeduzDeson') ? somar('ICMS.vICMSDeson') : 0)
    + (marcado('PISST.indSomaPISST') ? somar('PISST.vPIS') : 0) + (marcado('COFINSST.indSomaCOFINSST') ? somar('COFINSST.vCOFINS') : 0)
    + (cobra ? somar('IBSCBS.gIBSCBS.vIBS', 'IBSCBS.gIBSCBS.gCBS.vCBS', 'IS.vIS', 'IBSCBS.gIBSCBSMono.vTotIBSMonoItem', 'IBSCBS.gIBSCBSMono.vTotCBSMonoItem') : 0);
}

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
  const sem = pagamentos.every((item) => item.tPag === '90');
  if (corpo.finNFe === '3' || corpo.finNFe === '4') {
    if (pagamentos.length === 0 || pagamentos.some((item) => item.tPag !== '90')) return [regra('pag/detPag/tPag', 'YA02 (871): NF-e de ajuste ou devolução deve usar tPag 90')];
  }
  if (pagamentos.some((item) => item.tPag === '90' && item.vPag_cents !== 0)) return [regra('pag/detPag/vPag', 'YA03 (904): tPag 90 (sem pagamento) com vPag diferente de zero')];
  const total = cents(corpo, informado(corpo, 'total.vNFTot_cents') ? 'total.vNFTot_cents' : 'total.vNF_cents');
  const pago = cents(corpo, 'pag.detPag.vPag_cents');
  const troco = informado(corpo, 'pag.vTroco_cents') ? cents(corpo, 'pag.vTroco_cents') : null;
  // 91 é pagamento posterior (o Pix é 17 e 20). A dispensa é só do total: troco informado é sempre conferido.
  const dispensado = sem || corpo.finNFe === '3' || corpo.finNFe === '4' || pagamentos.some((item) => item.tPag === '91');
  if (!dispensado && pago < total) return [regra('pag/detPag/vPag', 'YA03-10 (865): total dos pagamentos menor que o total da nota', pago, { esperado: total })];
  if (pago > total && troco === null) return [regra('pag/vTroco', 'YA03-20 (866): pagamentos maiores que o total da nota sem vTroco', null, { esperado: pago - total })];
  return troco !== null && troco !== pago - total ? [regra('pag/vTroco', 'YA09-10 (869): valor do troco difere de vPag - total da nota', troco, { esperado: pago - total })] : [];
}

/** O MEI não informa IBSCBS; o Simples na guia única informa só CST e cClassTrib; com a opção declarada, informa os valores. O emissor confere desde o início da cobrança. */
function regraSimples(corpo: Record<string, unknown>): Detalhe[] {
  if (!reformCharges(emissao(corpo))) return [];
  const crt = String(pegar(corpo, 'emitente.crt')[0] ?? '');
  const porFora = pegar(corpo, 'emitente.tpRegimeIBSCBS')[0] === '1';
  return itensDe(corpo).flatMap((item, indice): Detalhe[] => {
    if (crt === '4' && informado(item, 'IBSCBS')) return [{ item: indice + 1, tag: 'IBSCBS', regra: `${NT_SIMPLES}: CRT 4 não informa o grupo IBSCBS`, recebido: 'informado' }];
    if (crt === '1' && !porFora && informado(item, 'IBSCBS.gIBSCBS')) return [{ item: indice + 1, tag: 'IBSCBS/gIBSCBS', regra: `${NT_SIMPLES}: CRT 1 sem opção pelo regime regular informa só CST e cClassTrib`, recebido: 'informado' }];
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
      ['total.IBSCBSTot.gIBS.gIBSUF.vIBSUF_cents', 'IBSCBS.gIBSCBS.gIBSUF.vIBSUF_cents'], ['total.IBSCBSTot.gIBS.gIBSMun.vIBSMun_cents', 'IBSCBS.gIBSCBS.gIBSMun.vIBSMun_cents'],
      ['total.IBSCBSTot.gIBS.vIBS_cents', 'IBSCBS.gIBSCBS.vIBS_cents'],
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
    regrasDocumento: [...(model === 'nfe' ? [regraExterior, regraReferencias, regraOperacao] : [regraNfce]), regraClassificacao, regraSimples, regraTotalObrigatorio, regraPagamento],
    regrasTotais: [regraTotalDoItem],
  };
}

export const nfe: ModeloSimulado = {
  tipo: 'nfe', rota: 'nfe', mod: '55', prova: 'chave44', digitosProtocolo: 15, cStatAutorizado: '100', tagChave: 'chNFe',
  procRoot: 'nfeProc', docRoot: 'NFe', representacao: 'DANFE', servicosDeNumero: true, contingencia: true, municipioEmitente: 'emitente.codigo_municipio',
  leiaute: { versao: '4.00', pacote: 'PL_010i' }, conferencias: conferenciasNfe('nfe'),
};