/**
 * F4-D3b, refeito na R27-B0 no formato que o emissor publica (`RecebidoOut`): 3 documentos SINTÉTICOS por CNPJ do tenant —
 * NF-e de um fornecedor, CT-e em que o tenant é tomador e NFS-e tomada (ADN). Emitente SINTÉTICO, chaves com DV válido
 * (44) ou na forma do XSD (50). Sem rede.
 */
import { createHash } from 'node:crypto';

import { chave44Sintetica, chave50Sintetica, escapeXml } from './prova.js';

export interface Recebido {
  modelo: 'nfe' | 'cte' | 'nfse-nacional';
  direcao: 'recebido' | 'tomado';
  chave: string;
  nsu: string;
  ambiente: 'homologacao';
  interessado: string;
  tipo: 'resumo' | 'completo';
  situacao: 'autorizada' | 'cancelada' | 'denegada';
  emitente: { documento: string; CNPJ: string; nome: string };
  emissao: string;
  valor_cents: number;
  protocolo: string | null;
  autorizado_em: string | null;
  manifestacao: string | null;
  manifestacao_em: string | null;
  manifestacao_incerta: boolean;
  prazo_manifestacao: string | null;
  xml_completo: boolean;
}
/** Fornecedor SINTÉTICO (CNPJ válido de exemplo, nunca de empresa real conhecida). */
export const FORNECEDOR_SINTETICO = '11444777000161';

/** Emissão padrão (fixa) das notas recebidas SINTÉTICAS. */
export const EMISSAO_RECEBIDOS_PADRAO = '2026-12-08T09:00:00-03:00';

/**
 * F5-J2B-FIX: a data de emissão vale a padrão, a menos que o ambiente do SIMULADOR traga `SIMULADOR_RECEBIDOS_EMISSAO`
 * (ISO com fuso). O e2e da F4 usa isso para a emissão acompanhar o relógio de quem testa: com a data fixa, o prazo legal da
 * ciência (10 dias da autorização) vence e a manifestação passa a ser recusada com razão (FISCAL_MANIFEST_DEADLINE_PASSED).
 */
export function emissaoDosRecebidos(env: NodeJS.ProcessEnv = process.env): string {
  const informada = env.SIMULADOR_RECEBIDOS_EMISSAO?.trim();
  if (informada && Number.isFinite(Date.parse(informada))) return informada;
  return EMISSAO_RECEBIDOS_PADRAO;
}

export function recebidosSinteticos(interessado: string): Recebido[] {
  const emissao = emissaoDosRecebidos();
  const item = (modelo: Recebido['modelo'], chave: string, ordem: number, nome: string, valor: number, tipo: Recebido['tipo']): Recebido => ({
    modelo, direcao: modelo === 'cte' ? 'tomado' : 'recebido', chave, nsu: `0000000000001${String(ordem).padStart(2, '0')}`, ambiente: 'homologacao', interessado, tipo,
    situacao: 'autorizada', emitente: { documento: FORNECEDOR_SINTETICO, CNPJ: FORNECEDOR_SINTETICO, nome }, emissao, valor_cents: valor, protocolo: modelo === 'nfse-nacional' ? null : protocoloDaChave(chave),
    autorizado_em: emissao, manifestacao: null, manifestacao_em: null, manifestacao_incerta: false, prazo_manifestacao: modelo === 'nfe' ? depoisDe(emissao, 90) : null, xml_completo: tipo === 'completo',
  });
  const chave = (mod: string, numero: number) => chave44Sintetica({ cUF: '52', dhEmi: emissao, cnpj: FORNECEDOR_SINTETICO, mod, serie: 1, numero, tpEmis: '1' });
  return [
    item('nfe', chave('55', 501), 1, 'Fornecedor SINTETICO Ltda', 123_456, 'resumo'),
    item('cte', chave('57', 77), 2, 'Transportadora SINTETICA Ltda', 45_000, 'completo'),
    item('nfse-nacional', chave50Sintetica('9900001', FORNECEDOR_SINTETICO, 33, emissao), 3, 'Prestador SINTETICO Ltda', 80_000, 'completo'),
  ];
}
const reais = (cents: number): string => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;

/** Protocolo SINTÉTICO determinístico da chave (o mesmo XML a cada download: o X-Sha256 e a guarda do arquivo não mudam). */
function protocoloDaChave(chave: string): string {
  const digitos = createHash('sha256').update(`recebido:${chave}`).digest('hex').replace(/[a-f]/gu, '').padEnd(14, '0').slice(0, 14);
  return `9${digitos}`;
}

/** Data AAAA-MM-DD da emissão mais `dias` (vencimentos das duplicatas SINTÉTICAS). */
function depoisDe(emissao: string, dias: number): string {
  return new Date(Date.parse(`${emissao.slice(0, 10)}T12:00:00Z`) + dias * 86_400_000).toISOString().slice(0, 10);
}

/**
 * FIX-O13 (item 7a): XML completo da nota recebida — fixture mínima sintética, aceita pela conferência do DZ23 antes de
 * guardar (chave, CNPJ do emitente, tpAmb 2 e a marca SIMULADOR-DZ23): NF-e `nfeProc` com o protocolo `infProt` e as
 * duplicatas `cobr/dup` (duas parcelas, 30 e 60 dias da emissão, somando o valor da nota); CT-e `cteProc` com `infProt`; NFS-e
 * Nacional `NFSe/infNFSe Id="NFS<chave>"` (sem protocolo, como o leiaute). Antes era um `<docRecebido>` de marcação, recusado
 * (com razão) pela conferência do arquivo. Emitente e destinatário SINTÉTICOS; nunca vale como nota.
 */
export function xmlRecebidoSintetico(item: Recebido, destinatarioCnpj: string): string {
  const marca = '<xObs>SIMULADOR-DZ23 SINTETICO - SEM VALOR FISCAL</xObs>';
  const emit = `<emit><CNPJ>${escapeXml(item.emitente.documento)}</CNPJ><xNome>${escapeXml(item.emitente.nome)}</xNome></emit>`;
  const dest = `<CNPJ>${escapeXml(destinatarioCnpj)}</CNPJ><xNome>Destinatario SINTETICO</xNome>`;
  const valor = reais(item.valor_cents);
  const prot = (raiz: string, chaveTag: string) => `<${raiz} versao="4.00"><infProt><tpAmb>2</tpAmb><${chaveTag}>${item.chave}</${chaveTag}>`
    + `<dhRecbto>${escapeXml(item.emissao)}</dhRecbto><nProt>${protocoloDaChave(item.chave)}</nProt><cStat>100</cStat>`
    + `<xMotivo>Autorizado o uso (SINTETICO)</xMotivo></infProt></${raiz}>`;
  const cabecalho = '<?xml version="1.0" encoding="UTF-8"?>';
  if (item.modelo === 'nfe') {
    const primeira = Math.floor(item.valor_cents / 2);
    const dups = [[1, 30, primeira], [2, 60, item.valor_cents - primeira]] as const;
    return [
      cabecalho, '<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe>',
      `<infNFe Id="NFe${item.chave}" versao="4.00"><ide><cUF>${item.chave.slice(0, 2)}</cUF><natOp>Venda SINTETICA</natOp><mod>55</mod>`,
      `<serie>${Number(item.chave.slice(22, 25))}</serie><nNF>${Number(item.chave.slice(25, 34))}</nNF><dhEmi>${escapeXml(item.emissao)}</dhEmi><tpNF>1</tpNF><tpAmb>2</tpAmb></ide>`,
      emit, `<dest>${dest}</dest>`,
      `<det nItem="1"><prod><cProd>SINT-1</cProd><xProd>Mercadoria SINTETICA</xProd><NCM>84713012</NCM><CFOP>5102</CFOP><uCom>UN</uCom>`,
      `<qCom>1.0000</qCom><vUnCom>${valor}</vUnCom><vProd>${valor}</vProd><uTrib>UN</uTrib><qTrib>1.0000</qTrib><vUnTrib>${valor}</vUnTrib></prod></det>`,
      `<total><ICMSTot><vProd>${valor}</vProd><vNF>${valor}</vNF></ICMSTot></total>`,
      `<cobr><fat><nFat>${Number(item.chave.slice(25, 34))}</nFat><vOrig>${valor}</vOrig><vLiq>${valor}</vLiq></fat>`,
      ...dups.map(([numero, dias, cents]) => `<dup><nDup>${String(numero).padStart(3, '0')}</nDup><dVenc>${depoisDe(item.emissao, dias)}</dVenc><vDup>${reais(cents)}</vDup></dup>`),
      `</cobr><infAdic><infCpl>SIMULADOR-DZ23 SINTETICO - SEM VALOR FISCAL</infCpl></infAdic></infNFe></NFe>`,
      prot('protNFe', 'chNFe'), '</nfeProc>',
    ].join('');
  }
  if (item.modelo === 'cte') {
    return [
      cabecalho, '<cteProc xmlns="http://www.portalfiscal.inf.br/cte" versao="4.00"><CTe>',
      `<infCte Id="CTe${item.chave}" versao="4.00"><ide><cUF>${item.chave.slice(0, 2)}</cUF><mod>57</mod><serie>${Number(item.chave.slice(22, 25))}</serie>`,
      `<nCT>${Number(item.chave.slice(25, 34))}</nCT><dhEmi>${escapeXml(item.emissao)}</dhEmi><tpAmb>2</tpAmb><toma3><toma>3</toma></toma3></ide>`,
      emit, `<dest>${dest}</dest><vPrest><vTPrest>${valor}</vTPrest><vRec>${valor}</vRec></vPrest><compl>${marca}</compl></infCte></CTe>`,
      prot('protCTe', 'chCTe'), '</cteProc>',
    ].join('');
  }
  return [
    cabecalho, '<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.00">',
    `<infNFSe Id="NFS${item.chave}"><nNFSe>${Number(item.chave.slice(23, 36))}</nNFSe><dhProc>${escapeXml(item.emissao)}</dhProc>`,
    emit, `<valores><vLiq>${valor}</vLiq></valores>`,
    `<DPS versao="1.00"><infDPS><tpAmb>2</tpAmb><dhEmi>${escapeXml(item.emissao)}</dhEmi><toma>${dest}</toma>`,
    `<serv><cServ><xDescServ>Servico SINTETICO</xDescServ></cServ></serv><valores><vServPrest><vServ>${valor}</vServ></vServPrest></valores></infDPS></DPS>`,
    `${marca}</infNFSe></NFSe>`,
  ].join('');
}

/** Manifestação do destinatário (NT 2020.001 v1.60): tipo → tpEvento. */
export const MANIFESTACAO_TP_EVENTO: Readonly<Record<string, string>> = Object.freeze({
  confirmacao: '210200', ciencia: '210210', desconhecimento: '210220', nao_realizada: '210240',
});
