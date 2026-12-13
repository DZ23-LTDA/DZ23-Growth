/**
 * F4-D2: simulador LOCAL da API v2 da Focus NFe, no MESMO contrato HTTP da documentação pública baixada na K1
 * (`evidencias/F04/K1/fontes/focus-doc-api/`): mesmos caminhos, verbos, códigos HTTP e nomes de campo.
 *
 *   POST   /v2/{nfe|nfce|nfse|nfsen}?ref=REF          202 processando (NF-e/NFS-e) · 201 síncrona (NFC-e)
 *   GET    /v2/{nfe|nfce|nfse|nfsen}/REF[?completa=1] consulta (completa=1 traz protocolo e protocolo_nota_fiscal)
 *   DELETE /v2/{nfe|nfce|nfse|nfsen}/REF              cancelamento {justificativa 15..255}
 *   POST   /v2/nfe/REF/carta_correcao                 CC-e {correcao 15..1000}, até 20, numero_carta_correcao
 *   POST   /v2/{nfe|nfce}/inutilizacao                inutilização {cnpj, serie, numero_inicial, numero_final, justificativa};
 *                                                     mesma faixa → 563, faixa já inutilizada → 256, número usado → 241
 *   GET    /v2/{nfe|nfce}/inutilizacoes?cnpj=&numero_inicial=&numero_final=   inutilizações do CNPJ (XML em caminho_xml)
 *   GET    /v2/nfes_recebidas?cnpj=&versao=           3 notas SINTÉTICAS por CNPJ; X-Total-Count, X-Max-Version
 *   POST   /v2/nfes_recebidas/CHAVE/manifesto         {tipo, justificativa}; repetido → status "erro" 573
 *   POST   /v2/hooks · GET /v2/hooks                  gatilhos; o aviso vai para a URL (só loopback) com o
 *                                                     cabeçalho `authorization_header: authorization`
 *   GET    /arquivos_simulador/...                    XML autorizado, XML de evento e DANFE PDF sintéticos
 * F4-FOCUS-PONTE (mesma documentação, `evidencias/F04/FOCUS-PONTE/fontes/focus-doc-api/`):
 *   POST   /v2/{cte|cte_os|cte_simp|mdfe|dce|nfcom|nfgas}?ref=REF  202 processando (CT-e, MDF-e, NFCom, NFGás) ·
 *                                                     síncrona (CT-e OS, CT-e Simplificado 202; DC-e 201); referência
 *                                                     repetida → 409 `cte_*`/`mdfe_*` ou 422
 *   GET    /v2/{cte|mdfe|dce|nfcom|nfgas}/REF         consulta (CT-e com completa=1 traz o bloco `protocolo`)
 *   DELETE /v2/{cte|mdfe|dce|nfcom|nfgas}/REF         cancelamento; XML do evento (retEvento*) com o nProt
 *   POST   /v2/cte/REF/carta_correcao                 {campo_corrigido, valor_corrigido, ...}
 *   POST   /v2/mdfe/REF/{encerrar|inclusao_condutor|inclusao_dfe}
 *   GET    /arquivos_publicos/...                     XML e PDF por URL absoluta, SEM token (papel do armazenamento
 *                                                     público da Focus); XML com `infProt` (16 dígitos em DC-e, NFCom, NFGás)
 * Autenticação HTTP Basic (token no usuário, senha vazia); errada → 401 "HTTP Basic: Access denied".
 *
 * Regras de teste pelo FINAL da referência (maiúsculas): `REJ` rejeita (cStat 999 sintético) · `LENTO` atrasa a
 * resposta (padrão 20 s, acima do prazo de 15 s) · `QUEDA` recebe, registra e fecha a conexão sem responder
 * (situação incerta; a consulta resolve) · `PROC` fica processando até a 2ª consulta · `DENEG` denega (cStat 110).
 * F4-E5: `CONTING` (só NFC-e) emite em contingência offline (`contingencia_offline: true`, efetivada na consulta seguinte
 * à da emissão) · `PERDIDO` derruba o 1º pedido ANTES de registrar (a consulta diz 404 e o reenvio com a mesma referência
 * emite) · `forceRule(ref, regra)` vale como o sufixo da referência.
 *
 * Tudo é SINTÉTICO: XML com `tpAmb` 2 (homologação), protocolo de 15 dígitos, chave com DV válido (A6) e a
 * marca `SIMULADOR-DZ23` no `infCpl`; DANFE PDF com a faixa "SIMULAÇÃO — SEM VALOR FISCAL". O adaptador marca
 * todo resultado como `environment = 'simulacao'`, `authority = 'simulador'`. Escuta só em loopback; nunca
 * roda em produção (o ambiente recusa FISCAL_SIMULATOR=on com NODE_ENV=production).
 *
 * Uso: npm --prefix backend run simulador:focus  (porta 4670 ou --port), depois FISCAL_SIMULATOR=on
 * FOCUS_NFE_SIMULATOR_URL=http://127.0.0.1:4670 no backend de desenvolvimento; token FOCUS_SIMULATOR_DEFAULT_TOKEN.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { accessKeyCheckDigit, isValidAccessKey } from '../../shared/src/fiscal-keys.js';
import { redactSimulatorHeaders } from './redigir-cabecalhos.js';

export const FOCUS_SIMULATOR_DEFAULT_TOKEN = 'token-simulador-focus-SINTETICO';
export const FOCUS_SIMULATOR_RECEIVED_ISSUER_CNPJ = '11222333000181';
const MAX_BODY_BYTES = 1_048_576;
const MAX_DELAY_MS = 60_000;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const KINDS = new Set(['nfe', 'nfce', 'nfse', 'nfsen']);
const MANIFEST_KINDS = new Set(['ciencia', 'confirmacao', 'desconhecimento', 'nao_realizada']);

type Kind = 'nfe' | 'nfce' | 'nfse' | 'nfsen';

/**
 * F4-FOCUS-PONTE: modelos da ponte (documentação oficial em `evidencias/F04/FOCUS-PONTE/fontes/focus-doc-api/`). `resource`
 * = rota de consulta/cancelamento (CT-e OS e simplificado usam /v2/cte); `sync` = autorização na própria emissão (CT-e OS,
 * CT-e Simplificado, DC-e); `feminine` = status "autorizada"/"cancelada" (NFCom, NFGás); `keyPrefix`/`keyTag` = prefixo da
 * chave no JSON e tag da chave no `infProt` do XML; `protocolDigits` pelo XSD (DC-e, NFCom e NFGás: 16).
 */
const BRIDGE_MODELS = Object.freeze({
  cte: { resource: 'cte', model: '57', sync: false, feminine: false, keyPrefix: 'CTe', keyTag: 'chCTe', root: 'cteProc', prot: 'protCTe', ret: 'retEventoCTe', pdf: 'caminho_dacte', protocolDigits: 15, label: 'CT-e', required: 'cfop' },
  cte_os: { resource: 'cte', model: '67', sync: true, feminine: false, keyPrefix: 'CTe', keyTag: 'chCTe', root: 'cteOSProc', prot: 'protCTe', ret: 'retEventoCTe', pdf: 'caminho_dacte', protocolDigits: 15, label: 'CT-e', required: 'cfop' },
  cte_simp: { resource: 'cte', model: '57', sync: true, feminine: false, keyPrefix: 'CTe', keyTag: 'chCTe', root: 'cteSimpProc', prot: 'protCTe', ret: 'retEventoCTe', pdf: 'caminho_dacte', protocolDigits: 15, label: 'CT-e', required: 'cfop' },
  mdfe: { resource: 'mdfe', model: '58', sync: false, feminine: false, keyPrefix: 'MDFe', keyTag: 'chMDFe', root: 'mdfeProc', prot: 'protMDFe', ret: 'retEventoMDFe', pdf: 'caminho_damdfe', protocolDigits: 15, label: 'MDF-e', required: 'uf_inicio' },
  dce: { resource: 'dce', model: '99', sync: true, feminine: false, keyPrefix: 'DCe', keyTag: 'chDCe', root: 'dceProc', prot: 'protDCe', ret: 'retEventoDCe', pdf: 'caminho_dace', protocolDigits: 16, label: 'DCe', required: 'itens' },
  nfcom: { resource: 'nfcom', model: '62', sync: false, feminine: true, keyPrefix: 'NFCom', keyTag: 'chNFCom', root: 'nfcomProc', prot: 'protNFCom', ret: 'retEventoNFCom', pdf: 'caminho_danfe', protocolDigits: 16, label: 'NFCom', required: 'itens' },
  nfgas: { resource: 'nfgas', model: '76', sync: false, feminine: true, keyPrefix: 'NFGas', keyTag: 'chNFGas', root: 'nfgasProc', prot: 'protNFGas', ret: 'retEventoNFGas', pdf: 'caminho_danfgas', protocolDigits: 16, label: 'NFGás', required: 'itens' },
} as const);
type BridgeKind = keyof typeof BRIDGE_MODELS;
/** Rotas de consulta/cancelamento dos modelos da ponte (a de emissão é a chave de `BRIDGE_MODELS`). */
const BRIDGE_RESOURCES = new Set<string>(['cte', 'mdfe', 'dce', 'nfcom', 'nfgas']);
const PUBLIC_FILES_PREFIX = '/arquivos_publicos/';

interface BridgeDocument {
  kind: BridgeKind;
  ref: string;
  cnpj: string;
  status: 'processando_autorizacao' | 'autorizado' | 'erro_autorizacao' | 'cancelado' | 'encerrado';
  pendingConsults: number;
  outcome: 'autorizar' | 'rejeitar' | 'denegar';
  number: number;
  key: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  xmlUrl: string | null;
  pdfUrl: string | null;
  cancelXmlUrl: string | null;
  closeXmlUrl: string | null;
  corrections: number;
}
type DocStatus = 'processando_autorizacao' | 'autorizado' | 'erro_autorizacao' | 'cancelado';

interface SimDocument {
  kind: Kind;
  ref: string;
  cnpj: string;
  status: DocStatus;
  /** Quantas consultas faltam para sair de "processando". */
  pendingConsults: number;
  outcome: 'autorizar' | 'rejeitar' | 'denegar';
  series: string;
  number: number;
  key: string | null;
  protocol: string | null;
  authorizedAt: string | null;
  totalText: string;
  verificationCode: string | null;
  xmlPath: string | null;
  danfePath: string | null;
  cancelXmlPath: string | null;
  cancelProtocol: string | null;
  correctionLetters: Array<{ sequence: number; xmlPath: string; pdfPath: string }>;
  /**
   * F4-E5: NFC-e emitida em contingência offline (regra CONTING): consultas que faltam até a Focus efetivar na SEFAZ (0 =
   * efetivada; a emissão síncrona já consulta uma vez, então a efetivação aparece na consulta seguinte); null = emissão normal.
   */
  offlineContingency: number | null;
}

/**
 * Obrigatórios do corpo de emissão (o lado da Focus, implementado à parte do tradutor do DZ23 para o teste pegar
 * divergência). Fontes: `reference_emitir_nfe.md` (NFeRequest.required + campos obrigatórios da tabela
 * `campos-nfe-NotaFiscalXML.html` — destinatário, totais e pagamento da NF-e 4.00), `reference_emitir_nfce.md`
 * (NFCeRequest.required, ItemNFCe.required, FormaPagamentoNFCe.required), `reference_emitir_nfse.md` (NFSeRequest,
 * Prestador, Tomador, Servico) e a tabela da DPS (`nfse_nacional__EmissaoDPSXml`, campos obrigatórios). Um item que
 * falta já recusa (`erro_validacao_schema`, 422).
 */
const REQUIRED: Readonly<Record<Kind, { body: readonly string[]; item?: readonly string[]; payment?: readonly string[] }>> = Object.freeze({
  nfe: {
    body: ['natureza_operacao', 'data_emissao', 'tipo_documento', 'finalidade_emissao', 'local_destino', 'consumidor_final', 'presenca_comprador',
      'modalidade_frete', 'cnpj_emitente', 'cnpj_destinatario|cpf_destinatario|id_estrangeiro_destinatario', 'nome_destinatario', 'items', 'formas_pagamento'],
    item: ['numero_item', 'codigo_produto', 'descricao', 'codigo_ncm', 'cfop', 'unidade_comercial', 'quantidade_comercial', 'valor_unitario_comercial',
      'valor_bruto', 'icms_origem', 'icms_situacao_tributaria', 'pis_situacao_tributaria', 'cofins_situacao_tributaria'],
    payment: ['forma_pagamento', 'valor_pagamento'],
  },
  nfce: {
    body: ['cnpj_emitente', 'data_emissao', 'presenca_comprador', 'modalidade_frete', 'local_destino', 'natureza_operacao', 'items', 'formas_pagamento'],
    item: ['numero_item', 'codigo_ncm', 'codigo_produto', 'descricao', 'quantidade_comercial', 'quantidade_tributavel', 'cfop', 'valor_unitario_comercial',
      'valor_unitario_tributavel', 'valor_bruto', 'unidade_comercial', 'unidade_tributavel', 'icms_origem', 'icms_situacao_tributaria'],
    payment: ['forma_pagamento', 'valor_pagamento'],
  },
  nfse: {
    body: ['data_emissao', 'natureza_operacao', 'optante_simples_nacional', 'prestador', 'prestador.cnpj', 'prestador.inscricao_municipal', 'tomador',
      'tomador.cpf|tomador.cnpj', 'servico', 'servico.valor_servicos', 'servico.iss_retido', 'servico.item_lista_servico', 'servico.discriminacao',
      'servico.codigo_municipio'],
  },
  nfsen: {
    body: ['data_emissao', 'serie_dps', 'numero_dps', 'data_competencia', 'emitente_dps', 'codigo_municipio_emissora', 'cnpj_prestador|cpf_prestador',
      'codigo_opcao_simples_nacional', 'regime_especial_tributacao', 'codigo_tributacao_nacional_iss', 'descricao_servico', 'valor_servico'],
  },
});

function valueAt(root: unknown, path: string): unknown {
  let current: unknown = root;
  for (const part of path.split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

const filled = (value: unknown): boolean => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0);

/**
 * NF-e complementar (finalidade 2) e de devolução (4) referenciam a nota original: `notas_referenciadas[].chave_nfe` (tag refNFe,
 * NotaReferenciadaXML da tabela `campos-nfe-NotaFiscalXML.html`), chave de 44 posições com DV válido.
 */
function referencedNoteProblems(body: unknown): Array<{ campo: string; mensagem: string }> {
  if (!['2', '4'].includes(String(valueAt(body, 'finalidade_emissao')))) return [];
  const notes = valueAt(body, 'notas_referenciadas');
  if (!Array.isArray(notes) || notes.length === 0) return [{ campo: 'notas_referenciadas', mensagem: 'complementar e devolução referenciam a nota original' }];
  return notes.flatMap((note, index) => {
    const key = valueAt(note, 'chave_nfe');
    return typeof key === 'string' && isValidAccessKey(key) ? [] : [{ campo: `notas_referenciadas[${index}].chave_nfe`, mensagem: 'chave de acesso com 44 posições e DV válido' }];
  });
}

/**
 * IPI do item: `ipi_codigo_enquadramento_legal` (tag cEnq) "Obrigatório quando informado IPI" (tabela `campos-nfe-NotaFiscalXML.html`),
 * 3 dígitos e na faixa do CST (MOC 7.0 Anexo I, O06-10, rejeição 388: 02/52 → 301-399; 04/54 → 001-099; 05/55 → 101-199).
 */
const IPI_CENQ_RANGE: Readonly<Record<string, readonly [string, string]>> = Object.freeze({
  '02': ['301', '399'], '52': ['301', '399'], '04': ['001', '099'], '54': ['001', '099'], '05': ['101', '199'], '55': ['101', '199'],
});

function ipiProblems(body: unknown): Array<{ campo: string; mensagem: string }> {
  const items = valueAt(body, 'items');
  if (!Array.isArray(items)) return [];
  return items.flatMap((item, index) => {
    const cst = valueAt(item, 'ipi_situacao_tributaria');
    if (!filled(cst)) return [];
    const campo = `items[${index}].ipi_codigo_enquadramento_legal`;
    const cEnq = valueAt(item, 'ipi_codigo_enquadramento_legal');
    if (typeof cEnq !== 'string' || !/^\d{3}$/u.test(cEnq)) return [{ campo, mensagem: 'código de enquadramento legal do IPI obrigatório quando informado IPI (3 dígitos)' }];
    const range = IPI_CENQ_RANGE[String(cst)];
    return range && (cEnq < range[0] || cEnq > range[1]) ? [{ campo, mensagem: `rejeição 388: CST ${String(cst)} pede cEnq de ${range[0]} a ${range[1]}` }] : [];
  });
}

/**
 * Destinatário no exterior (local_destino 3): id_estrangeiro_destinatario, codigo_pais_destinatario ("apenas se diferente de 1058")
 * e pais_destinatario; uf_destinatario "deve ser omitido em operações com o exterior" (tabela `campos-nfe-NotaFiscalXML.html`).
 */
function exteriorProblems(body: unknown): Array<{ campo: string; mensagem: string }> {
  if (String(valueAt(body, 'local_destino')) !== '3') return [];
  const problems: Array<{ campo: string; mensagem: string }> = [];
  if (!filled(valueAt(body, 'id_estrangeiro_destinatario'))) problems.push({ campo: 'id_estrangeiro_destinatario', mensagem: 'obrigatório no exterior' });
  const country = valueAt(body, 'codigo_pais_destinatario');
  if (typeof country !== 'string' || !/^\d{4}$/u.test(country) || country === '1058') problems.push({ campo: 'codigo_pais_destinatario', mensagem: 'país do BACEN do exterior' });
  if (!filled(valueAt(body, 'pais_destinatario'))) problems.push({ campo: 'pais_destinatario', mensagem: 'obrigatório no exterior' });
  if (filled(valueAt(body, 'uf_destinatario'))) problems.push({ campo: 'uf_destinatario', mensagem: 'deve ser omitido em operações com o exterior' });
  return problems;
}

/** Problemas de obrigatório no corpo de emissão (vazio = ok). `campo` = caminho (alternativas separadas por `|`). */
export function focusRequiredFieldProblems(kind: string, body: unknown): Array<{ campo: string; mensagem: string }> {
  const rules = (REQUIRED as Record<string, (typeof REQUIRED)[Kind] | undefined>)[kind];
  if (!rules) return [];
  const problems: Array<{ campo: string; mensagem: string }> = [];
  const check = (root: unknown, field: string, prefix = '') => {
    if (!field.split('|').some((option) => filled(valueAt(root, option)))) problems.push({ campo: `${prefix}${field}`, mensagem: 'campo obrigatório não informado' });
  };
  for (const field of rules.body) check(body, field);
  const items = valueAt(body, 'items');
  if (rules.item && Array.isArray(items)) items.forEach((item, index) => { for (const field of rules.item!) check(item, field, `items[${index}].`); });
  const payments = valueAt(body, 'formas_pagamento');
  if (rules.payment && Array.isArray(payments)) payments.forEach((payment, index) => { for (const field of rules.payment!) check(payment, field, `formas_pagamento[${index}].`); });
  if (kind === 'nfe') problems.push(...referencedNoteProblems(body));
  if (kind === 'nfe' || kind === 'nfce') problems.push(...ipiProblems(body));
  if (kind === 'nfe') problems.push(...exteriorProblems(body));
  return problems;
}

interface SimHook {
  id: string;
  cnpj: string | null;
  event: string;
  url: string;
  authorization: string | null;
  authorizationHeader: string | null;
}

interface SimReceived {
  cnpj: string;
  key: string;
  version: number;
  total: string;
  issuedAt: string;
  manifestations: Set<string>;
  current: string | null;
}

export interface FocusSimulatorRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
}

export interface FocusSimulatorNotice {
  url: string;
  event: string;
  ref: string;
  status: number | 'falha';
}

export interface FocusNfeSimulator {
  url: string;
  readonly requests: readonly FocusSimulatorRequest[];
  readonly notices: readonly FocusSimulatorNotice[];
  /** Espera os avisos (webhooks) em voo terminarem. */
  flushNotices(): Promise<void>;
  /** F4-E5: aplica a regra de teste a esta referência como se fosse o sufixo dela (a referência da D4 é determinística). */
  forceRule(ref: string, rule: FocusSimulatorRule): void;
  close(): Promise<void>;
}

/** Regras de teste pelo final da referência (ou por `forceRule`). */
export const FOCUS_SIMULATOR_RULES = ['REJ', 'DENEG', 'PROC', 'LENTO', 'QUEDA', 'CONTING', 'PERDIDO'] as const;
export type FocusSimulatorRule = (typeof FOCUS_SIMULATOR_RULES)[number];

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)), ...headers });
  response.end(text);
}

function sendFile(response: ServerResponse, contentType: string, body: Buffer): void {
  response.writeHead(200, { 'content-type': contentType, 'content-length': String(body.byteLength) });
  response.end(body);
}

const error = (codigo: string, mensagem: string) => ({ codigo, mensagem });

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/gu, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char] ?? char);
}

/** PDF mínimo válido (1 página, Helvetica, WinAnsi) com as linhas dadas; só para o teste do DANFE sintético. */
export function syntheticPdf(lines: readonly string[]): Buffer {
  // WinAnsiEncoding: "—" (travessão) é o byte 0x97; o resto do texto cabe em latin1.
  const escapePdf = (value: string) => value.replace(/[\\()]/gu, (char) => `\\${char}`).replace(/—/gu, '\x97');
  const content = ['BT', '/F1 14 Tf', '40 800 Td', '18 TL']
    .concat(lines.map((line) => `(${escapePdf(line)}) '`))
    .concat('ET')
    .join('\n');
  const contentBytes = Buffer.from(content, 'latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${contentBytes.byteLength} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body, 'latin1'));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

function isLoopbackHttp(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && LOOPBACK.has(url.hostname.replace(/^\[|\]$/gu, ''));
  } catch {
    return false;
  }
}

function digitsOnly(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value).replace(/\D/gu, '') : '';
}

export async function startFocusNfeSimulator(options: {
  port?: number;
  host?: string;
  token?: string;
  /** Atraso das referências terminadas em LENTO (padrão 20 s, acima do prazo de 15 s do adaptador). */
  slowDelayMs?: number;
  /** cUF da chave sintética (padrão 35). */
  uf?: string;
  now?: () => Date;
} = {}): Promise<FocusNfeSimulator> {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK.has(host)) throw new Error('O simulador da Focus NFe só escuta em loopback (127.0.0.1, localhost ou ::1).');
  const expectedAuth = `Basic ${Buffer.from(`${options.token ?? FOCUS_SIMULATOR_DEFAULT_TOKEN}:`).toString('base64')}`;
  const slowDelayMs = Math.min(Math.max(options.slowDelayMs ?? 20_000, 0), MAX_DELAY_MS);
  const uf = options.uf ?? '35';
  const now = options.now ?? (() => new Date());
  const requests: FocusSimulatorRequest[] = [];
  const notices: FocusSimulatorNotice[] = [];
  const inFlight = new Set<Promise<void>>();
  const documents = new Map<string, SimDocument>();
  const files = new Map<string, { contentType: string; body: Buffer }>();
  const numbering = new Map<string, number>();
  const usedNumbers = new Map<string, Set<number>>();
  /** FIX-DS-B: faixas inutilizadas por `cnpj:modelo:série`, com a resposta da Focus (a consulta devolve a mesma). */
  const voidsBySlot = new Map<string, Array<{ from: number; to: number; record: Record<string, unknown> }>>();
  const hooks: SimHook[] = [];
  const received = new Map<string, SimReceived[]>();
  let protocolCounter = 0;
  let hookCounter = 0;
  let versionCounter = 0;

  const iso = () => now().toISOString().replace(/\.\d{3}Z$/u, '-00:00');
  const nextProtocol = () => {
    protocolCounter += 1;
    return `1${uf}${String(now().getUTCFullYear()).slice(2)}${String(protocolCounter).padStart(10, '0')}`;
  };
  const docKey = (kind: Kind, ref: string) => `${kind}:${ref}`;
  const model = (kind: Kind) => (kind === 'nfe' ? '55' : '65');
  /** F4-E5: regras forçadas por referência e referências cujo 1º pedido "caiu" (PERDIDO). */
  const forcedRules = new Map<string, FocusSimulatorRule>();
  const lost = new Set<string>();
  const scenarioOf = (ref: string): string => `${ref}${forcedRules.get(ref) ?? ''}`.toUpperCase();

  function accessKey(cnpj: string, kind: Kind, series: string, number: number): string {
    const date = now();
    const yymm = `${String(date.getUTCFullYear()).slice(2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const code = String(10_000_000 + ((number * 7919) % 89_999_999)).slice(0, 8);
    const base = `${uf}${yymm}${cnpj}${model(kind)}${series.padStart(3, '0')}${String(number).padStart(9, '0')}1${code}`;
    return `${base}${accessKeyCheckDigit(base)}`;
  }

  function filePath(cnpj: string, name: string): string {
    const date = now();
    return `/arquivos_simulador/${cnpj}/${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}/${name}`;
  }

  /**
   * FIX-O5: chave SINTÉTICA de NFS-e Nacional (50 posições, forma do XSD v1.02 `TSChaveNFSe`): município 3550308,
   * ambiente gerador 2, inscrição CNPJ (2) + CNPJ, número (13), AAMM, código (9) e um dígito final (o DV não é conferido).
   */
  function nfseNacionalKey(cnpj: string, number: number): string {
    const date = now();
    const yymm = `${String(date.getUTCFullYear()).slice(2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const code = String(100_000_000 + ((number * 7919) % 899_999_999)).slice(0, 9);
    return `355030822${cnpj}${String(number).padStart(13, '0')}${yymm}${code}${number % 10}`;
  }

  function authorize(doc: SimDocument): void {
    doc.status = 'autorizado';
    doc.authorizedAt = iso();
    if (doc.kind === 'nfsen') {
      // Como a Focus real (reference_consultar_nfse_nacional.md): XML `NFS{chave}-nfse.xml`, leiaute nacional com dhProc.
      const key = nfseNacionalKey(doc.cnpj, doc.number);
      doc.key = key;
      doc.verificationCode = `SIM${String(doc.number).padStart(5, '0')}`;
      doc.xmlPath = filePath(doc.cnpj, `NFS${key}-nfse.xml`);
      files.set(doc.xmlPath, {
        contentType: 'application/xml',
        body: Buffer.from('<?xml version="1.0" encoding="UTF-8"?>'
          + `<NFSe xmlns="http://www.sped.fazenda.gov.br/nfse" versao="1.01"><infNFSe Id="NFS${key}">`
          + `<nNFSe>${doc.number}</nNFSe><ambGer>2</ambGer><dhProc>${doc.authorizedAt}</dhProc>`
          + `<emit><CNPJ>${doc.cnpj}</CNPJ><xNome>EMPRESA SINTETICO DZ23</xNome></emit>`
          + `<DPS><infDPS><tpAmb>2</tpAmb><xOutInf>SIMULADOR-DZ23 documento SINTETICO sem valor fiscal</xOutInf></infDPS></DPS>`
          + '</infNFSe></NFSe>', 'utf8'),
      });
      return;
    }
    if (doc.kind === 'nfse') {
      doc.verificationCode = `SIM${String(doc.number).padStart(5, '0')}`;
      doc.xmlPath = filePath(doc.cnpj, `NFSE-${doc.ref}-nfse.xml`);
      files.set(doc.xmlPath, {
        contentType: 'application/xml',
        body: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><CompNfse><Nfse><InfNfse><Numero>${doc.number}</Numero><CodigoVerificacao>${doc.verificationCode}</CodigoVerificacao><OutrasInformacoes>SIMULADOR-DZ23 documento SINTETICO sem valor fiscal</OutrasInformacoes></InfNfse></Nfse></CompNfse>`, 'utf8'),
      });
      return;
    }
    const key = accessKey(doc.cnpj, doc.kind, doc.series, doc.number);
    doc.key = key;
    doc.protocol = nextProtocol();
    doc.xmlPath = filePath(doc.cnpj, `${key}-nfe.xml`);
    const xml = '<?xml version="1.0" encoding="UTF-8"?>'
      + '<nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00"><NFe><infNFe Id="NFe' + key + '" versao="4.00">'
      + `<ide><cUF>${uf}</cUF><mod>${model(doc.kind)}</mod><serie>${doc.series}</serie><nNF>${doc.number}</nNF><dhEmi>${doc.authorizedAt}</dhEmi><tpAmb>2</tpAmb></ide>`
      + `<emit><CNPJ>${doc.cnpj}</CNPJ><xNome>EMPRESA SINTETICO DZ23</xNome></emit>`
      + `<total><ICMSTot><vNF>${escapeXml(doc.totalText)}</vNF></ICMSTot></total>`
      + '<infAdic><infCpl>SIMULADOR-DZ23 documento SINTETICO sem valor fiscal</infCpl></infAdic></infNFe></NFe>'
      + `<protNFe versao="4.00"><infProt><tpAmb>2</tpAmb><chNFe>${key}</chNFe><dhRecbto>${doc.authorizedAt}</dhRecbto><nProt>${doc.protocol}</nProt><cStat>100</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe></nfeProc>`;
    files.set(doc.xmlPath, { contentType: 'application/xml', body: Buffer.from(xml, 'utf8') });
    if (doc.kind === 'nfe') {
      doc.danfePath = filePath(doc.cnpj, `${key}.pdf`);
      files.set(doc.danfePath, {
        contentType: 'application/pdf',
        body: syntheticPdf(['SIMULAÇÃO — SEM VALOR FISCAL', 'DANFE SINTETICO DZ23', `Chave ${key}`, `Protocolo ${doc.protocol}`]),
      });
    } else {
      // NFC-e: a documentação devolve o DANFE em HTML.
      doc.danfePath = `/notas_fiscais_consumidor/NFe${key}.html`;
      files.set(doc.danfePath, { contentType: 'text/html', body: Buffer.from('<html><body>SIMULAÇÃO — SEM VALOR FISCAL</body></html>', 'utf8') });
    }
  }

  function settle(doc: SimDocument): void {
    if (doc.outcome === 'autorizar') authorize(doc);
    else doc.status = 'erro_autorizacao';
    if (doc.status === 'autorizado') fireHooks(doc);
  }

  function documentBody(doc: SimDocument, complete: boolean): Record<string, unknown> {
    const isService = doc.kind === 'nfse' || doc.kind === 'nfsen';
    const base: Record<string, unknown> = isService ? { cnpj_prestador: doc.cnpj, ref: doc.ref } : { cnpj_emitente: doc.cnpj, ref: doc.ref };
    if (doc.status === 'processando_autorizacao') return { ...base, status: 'processando_autorizacao' };
    if (doc.status === 'erro_autorizacao') {
      const denied = doc.outcome === 'denegar';
      const [code, message] = denied
        ? ['110', 'Uso Denegado (SINTETICO SIMULADOR-DZ23)']
        : ['999', 'Rejeição: SINTETICO SIMULADOR-DZ23 recusou a nota de teste'];
      return isService
        ? { ...base, status: 'erro_autorizacao', erros: [{ codigo: 'SIM999', mensagem: message }] }
        : { ...base, status: 'erro_autorizacao', status_sefaz: code, mensagem_sefaz: message, erros: [{ codigo: '', mensagem: message }] };
    }
    if (isService) {
      return {
        ...base,
        status: doc.status,
        numero: String(doc.number),
        codigo_verificacao: doc.verificationCode,
        data_emissao: doc.authorizedAt,
        // NFS-e Nacional: a Focus devolve a chave só dentro da `url` do portal nacional (e no nome do XML).
        ...(doc.kind === 'nfsen' && doc.key ? { url: `https://www.nfse.gov.br/consultapublica/?tpc=1&chave=${doc.key}` } : {}),
        caminho_xml_nota_fiscal: doc.xmlPath,
        ...(doc.status === 'cancelado' && doc.cancelXmlPath ? { caminho_xml_cancelamento: doc.cancelXmlPath } : {}),
      };
    }
    const cancelled = doc.status === 'cancelado';
    const body: Record<string, unknown> = {
      ...base,
      status: doc.status,
      status_sefaz: cancelled ? '135' : '100',
      mensagem_sefaz: cancelled ? 'Evento registrado e vinculado a NF-e' : 'Autorizado o uso da NF-e',
      chave_nfe: `NFe${doc.key}`,
      numero: String(doc.number),
      serie: doc.series,
      caminho_xml_nota_fiscal: doc.xmlPath,
      caminho_danfe: doc.danfePath,
    };
    if (cancelled && doc.cancelXmlPath) body.caminho_xml_cancelamento = doc.cancelXmlPath;
    if (doc.offlineContingency !== null) {
      // F4-E5: marca da NFC-e emitida offline (pendente = ainda não efetivada na SEFAZ).
      body.contingencia_offline = true;
      body.contingencia_offline_efetivada = doc.offlineContingency === 0;
    }
    const lastLetter = doc.correctionLetters.at(-1);
    if (lastLetter) {
      body.numero_carta_correcao = lastLetter.sequence;
      body.caminho_xml_carta_correcao = lastLetter.xmlPath;
      body.caminho_pdf_carta_correcao = lastLetter.pdfPath;
    }
    if (complete) {
      body.protocolo = doc.protocol;
      body.requisicao_nota_fiscal = { versao: '4.00', chave_nfe: `NFe${doc.key}`, ambiente: '2', modelo: model(doc.kind) };
      body.protocolo_nota_fiscal = {
        versao: '4.00',
        ambiente: '2',
        chave_nfe: doc.key,
        data_recebimento: doc.authorizedAt,
        numero_protocolo: doc.protocol,
        status: '100',
        motivo: 'Autorizado o uso da NF-e',
      };
    }
    return body;
  }

  function eventXml(doc: SimDocument, type: '110111' | '110110', sequence: number, protocol: string, text: string): string {
    const description = type === '110111' ? 'Cancelamento' : 'Carta de Correcao';
    const detail = type === '110111'
      ? `<nProt>${doc.protocol}</nProt><xJust>${escapeXml(text)}</xJust>`
      : `<xCorrecao>${escapeXml(text)}</xCorrecao>`;
    const registeredAt = iso();
    return '<?xml version="1.0" encoding="UTF-8"?>'
      + '<procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe" versao="1.00">'
      + `<evento versao="1.00"><infEvento Id="ID${type}${doc.key}${String(sequence).padStart(2, '0')}"><tpAmb>2</tpAmb><chNFe>${doc.key}</chNFe><tpEvento>${type}</tpEvento><nSeqEvento>${sequence}</nSeqEvento><detEvento versao="1.00"><descEvento>${description}</descEvento>${detail}</detEvento></infEvento></evento>`
      + `<retEvento versao="1.00"><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><xMotivo>Evento registrado e vinculado a NF-e</xMotivo><chNFe>${doc.key}</chNFe><tpEvento>${type}</tpEvento><nSeqEvento>${sequence}</nSeqEvento><dhRegEvento>${registeredAt}</dhRegEvento><nProt>${protocol}</nProt></infEvento></retEvento>`
      + '</procEventoNFe>';
  }

  function fireHooks(doc: SimDocument): void {
    const event = doc.kind;
    for (const hook of hooks) {
      if (hook.event !== event || (hook.cnpj !== null && hook.cnpj !== doc.cnpj)) continue;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (hook.authorization !== null) headers[(hook.authorizationHeader ?? 'authorization').toLowerCase()] = hook.authorization;
      const notice: FocusSimulatorNotice = { url: hook.url, event, ref: doc.ref, status: 'falha' };
      notices.push(notice);
      const task = fetch(hook.url, { method: 'POST', headers, body: JSON.stringify(documentBody(doc, false)), redirect: 'error', signal: AbortSignal.timeout(5_000) })
        .then(async (response) => {
          notice.status = response.status;
          await response.body?.cancel().catch(() => undefined);
        })
        .catch(() => {
          notice.status = 'falha';
        });
      const tracked = task.finally(() => inFlight.delete(tracked));
      inFlight.add(tracked);
    }
  }

  function receivedFor(cnpj: string): SimReceived[] {
    let list = received.get(cnpj);
    if (!list) {
      list = [1, 2, 3].map((index) => {
        versionCounter += 10;
        const date = now();
        const yymm = `${String(date.getUTCFullYear()).slice(2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
        const base = `${uf}${yymm}${FOCUS_SIMULATOR_RECEIVED_ISSUER_CNPJ}55001${String(900 + index).padStart(9, '0')}1${String(20_000_000 + index)}`;
        return {
          cnpj,
          key: `${base}${accessKeyCheckDigit(base)}`,
          version: versionCounter,
          total: `${index}00.00`,
          issuedAt: iso(),
          manifestations: new Set<string>(),
          current: null,
        };
      });
      received.set(cnpj, list);
    }
    return list;
  }

  function readBody(request: IncomingMessage): Promise<{ ok: true; value: unknown } | { ok: false; reason: 'too_large' | 'invalid' }> {
    return new Promise((resolveBody) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      request.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > MAX_BODY_BYTES) tooLarge = true;
        else chunks.push(chunk);
      });
      request.on('end', () => {
        if (tooLarge) return resolveBody({ ok: false, reason: 'too_large' });
        const text = Buffer.concat(chunks).toString('utf8');
        if (text.length === 0) return resolveBody({ ok: true, value: undefined });
        try {
          return resolveBody({ ok: true, value: JSON.parse(text) as unknown });
        } catch {
          return resolveBody({ ok: false, reason: 'invalid' });
        }
      });
      request.on('error', () => resolveBody({ ok: false, reason: 'invalid' }));
    });
  }

  /* ------------------------------------------ F4-FOCUS-PONTE: modelos da ponte ------------------------------------------ */

  const bridgeDocuments = new Map<string, BridgeDocument>();
  /** Origem do próprio simulador: as URLs absolutas de arquivo apontam para cá (papel do armazenamento público). */
  let publicBase = '';

  const bridgeProtocol = (digits: 15 | 16) => {
    const base = nextProtocol();
    return digits === 16 ? `${base}0` : base;
  };

  function bridgeKey(cnpj: string, model: string, number: number): string {
    const date = now();
    const yymm = `${String(date.getUTCFullYear()).slice(2)}${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
    const code = String(10_000_000 + ((number * 7919) % 89_999_999)).slice(0, 8);
    const base = `${uf}${yymm}${cnpj}${model}001${String(number).padStart(9, '0')}1${code}`;
    return `${base}${accessKeyCheckDigit(base)}`;
  }

  function publicFile(cnpj: string, name: string, contentType: string, body: Buffer): string {
    const date = now();
    const path = `${PUBLIC_FILES_PREFIX}${cnpj}/${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, '0')}/${name}`;
    files.set(path, { contentType, body });
    return `${publicBase}${path}`;
  }

  function bridgeEventXml(doc: BridgeDocument, eventType: string, sequence: number, protocol: string, detail: string): string {
    const spec = BRIDGE_MODELS[doc.kind];
    return '<?xml version="1.0" encoding="UTF-8"?>'
      + `<procEvento versao="1.00"><evento><infEvento><tpAmb>2</tpAmb><${spec.keyTag}>${doc.key}</${spec.keyTag}><tpEvento>${eventType}</tpEvento><nSeqEvento>${sequence}</nSeqEvento><detEvento>${detail}</detEvento></infEvento></evento>`
      + `<${spec.ret} versao="1.00"><infEvento><tpAmb>2</tpAmb><cStat>135</cStat><xMotivo>Evento registrado e vinculado (SINTETICO SIMULADOR-DZ23)</xMotivo><${spec.keyTag}>${doc.key}</${spec.keyTag}><tpEvento>${eventType}</tpEvento><nSeqEvento>${sequence}</nSeqEvento><dhRegEvento>${iso()}</dhRegEvento><nProt>${protocol}</nProt></infEvento></${spec.ret}>`
      + '</procEvento>';
  }

  function bridgeAuthorize(doc: BridgeDocument): void {
    const spec = BRIDGE_MODELS[doc.kind];
    doc.status = 'autorizado';
    doc.authorizedAt = iso();
    doc.key = bridgeKey(doc.cnpj, spec.model, doc.number);
    doc.protocol = bridgeProtocol(spec.protocolDigits);
    const xml = '<?xml version="1.0" encoding="UTF-8"?>'
      + `<${spec.root} versao="1.00"><infDoc><ide><mod>${spec.model}</mod><nDoc>${doc.number}</nDoc><tpAmb>2</tpAmb></ide>`
      + `<emit><CNPJ>${doc.cnpj}</CNPJ><xNome>EMPRESA SINTETICO DZ23</xNome></emit><infAdic>SIMULADOR-DZ23 documento SINTETICO sem valor fiscal</infAdic></infDoc>`
      + `<${spec.prot}><infProt><tpAmb>2</tpAmb><${spec.keyTag}>${doc.key}</${spec.keyTag}><dhRecbto>${doc.authorizedAt}</dhRecbto><nProt>${doc.protocol}</nProt><cStat>100</cStat><xMotivo>Autorizado o uso (SINTETICO)</xMotivo></infProt></${spec.prot}></${spec.root}>`;
    doc.xmlUrl = publicFile(doc.cnpj, `${spec.keyPrefix}${doc.key}-${doc.kind}.xml`, 'application/xml', Buffer.from(xml, 'utf8'));
    doc.pdfUrl = publicFile(doc.cnpj, `${spec.keyPrefix}${doc.key}.pdf`, 'application/pdf',
      syntheticPdf(['SIMULAÇÃO — SEM VALOR FISCAL', `${spec.label} SINTETICO DZ23`, `Chave ${doc.key}`, `Protocolo ${doc.protocol}`]));
  }

  function bridgeSettle(doc: BridgeDocument): void {
    if (doc.outcome === 'autorizar') bridgeAuthorize(doc);
    else doc.status = 'erro_autorizacao';
  }

  function bridgeBody(doc: BridgeDocument, complete: boolean): Record<string, unknown> {
    const spec = BRIDGE_MODELS[doc.kind];
    const base = { cnpj_emitente: doc.cnpj, ref: doc.ref };
    if (doc.status === 'processando_autorizacao') return { ...base, status: 'processando_autorizacao' };
    if (doc.status === 'erro_autorizacao') {
      const [code, message] = doc.outcome === 'denegar'
        ? ['110', 'Uso Denegado (SINTETICO SIMULADOR-DZ23)']
        : ['999', 'Rejeição: SINTETICO SIMULADOR-DZ23 recusou o documento de teste'];
      return { ...base, status: 'erro_autorizacao', status_sefaz: code, mensagem_sefaz: message, erros: [{ codigo: '', mensagem: message }] };
    }
    const status = doc.status === 'cancelado' ? (spec.feminine ? 'cancelada' : 'cancelado') : doc.status === 'autorizado' && spec.feminine ? 'autorizada' : doc.status;
    const body: Record<string, unknown> = {
      ...base,
      status,
      status_sefaz: doc.status === 'autorizado' ? '100' : '135',
      mensagem_sefaz: doc.status === 'autorizado' ? `Autorizado o uso do ${spec.label}` : `Evento registrado e vinculado ao ${spec.label}`,
      chave: `${spec.keyPrefix}${doc.key}`,
      numero: String(doc.number),
      serie: '1',
      modelo: spec.model,
      caminho_xml: doc.xmlUrl,
      [spec.pdf]: doc.pdfUrl,
    };
    if (doc.cancelXmlUrl) body.caminho_xml_cancelamento = doc.cancelXmlUrl;
    if (doc.closeXmlUrl) body.caminho_xml_encerramento = doc.closeXmlUrl;
    // Só o CT-e documenta `completa=1` com o bloco `protocolo` (reference_consultar_cte_cte_os.md).
    if (complete && spec.resource === 'cte') {
      body.protocolo = { versao: '4.00', ambiente: '2', chave: doc.key, data_recebimento: doc.authorizedAt, protocolo: doc.protocol, status: '100', motivo: 'Autorizado o uso do CT-e' };
    }
    return body;
  }

  function bridgeEvent(response: ServerResponse, doc: BridgeDocument, eventType: string, status: string, detail: string, extra: Record<string, unknown> = {}): void {
    const spec = BRIDGE_MODELS[doc.kind];
    const xmlUrl = publicFile(doc.cnpj, `${doc.key}-${eventType}-${Date.now()}-eventoSIM.xml`, 'application/xml',
      Buffer.from(bridgeEventXml(doc, eventType, 1, bridgeProtocol(spec.protocolDigits), detail), 'utf8'));
    return send(response, 200, { status, status_sefaz: '135', mensagem_sefaz: `Evento registrado e vinculado a ${spec.label}`, caminho_xml: xmlUrl, ...extra });
  }

  function handleBridge(method: string, resource: BridgeKind, second: string | undefined, third: string | undefined, data: Record<string, unknown>, url: URL, response: ServerResponse): void {
    // Emissão: POST /v2/{cte|cte_os|cte_simp|mdfe|dce|nfcom|nfgas}?ref=REF
    if (method === 'POST' && second === undefined) {
      const spec = BRIDGE_MODELS[resource];
      const ref = url.searchParams.get('ref') ?? '';
      if (!ref) return send(response, 400, error('requisicao_invalida', 'Parâmetro "ref" não informado.'));
      const existing = bridgeDocuments.get(`${spec.resource}:${ref}`);
      if (existing) {
        const prefix = spec.resource === 'cte' || spec.resource === 'mdfe' ? spec.resource : '';
        if (prefix) {
          return existing.status === 'processando_autorizacao'
            ? send(response, 409, error(`${prefix}_em_processamento`, `Já existe um ${spec.label} utilizando a referencia ${ref} em processamento.`))
            : send(response, 409, error(`${prefix}_ja_autorizado`, `Já existe um ${spec.label} autorizado utilizando esta referência.`));
        }
        return send(response, 422, error('already_processed', `${spec.label} já processado com esta referência.`));
      }
      const cnpj = digitsOnly(data.cnpj_emitente);
      if (cnpj.length !== 14) return send(response, 422, error('permissao_negada', 'CNPJ do emitente não autorizado.'));
      if (data[spec.required] === undefined) return send(response, 400, error('requisicao_invalida', `Parâmetro "${spec.required}" não informado.`));
      if ((resource === 'cte' || resource === 'cte_simp') && !(data.modal_rodoviario && typeof data.modal_rodoviario === 'object')) {
        return send(response, 400, error('parametros_modal_nao_informados', 'Parâmetros do modal não informados.'));
      }
      const counter = `${cnpj}:${spec.model}`;
      const number = (numbering.get(counter) ?? 0) + 1;
      numbering.set(counter, number);
      const upper = scenarioOf(ref);
      const doc: BridgeDocument = {
        kind: resource, ref, cnpj, status: 'processando_autorizacao', pendingConsults: upper.endsWith('PROC') ? 2 : 1,
        outcome: upper.endsWith('REJ') ? 'rejeitar' : upper.endsWith('DENEG') ? 'denegar' : 'autorizar', number, key: null, protocol: null,
        authorizedAt: null, xmlUrl: null, pdfUrl: null, cancelXmlUrl: null, closeXmlUrl: null, corrections: 0,
      };
      bridgeDocuments.set(`${spec.resource}:${ref}`, doc);
      if (upper.endsWith('QUEDA')) {
        response.socket?.destroy();
        return undefined;
      }
      const respond = (): void => {
        if (spec.sync && !upper.endsWith('PROC')) {
          bridgeSettle(doc);
          return send(response, resource === 'dce' ? 201 : 202, bridgeBody(doc, false));
        }
        return send(response, 202, spec.resource === 'cte' ? { cnpj_prestador: cnpj, ref, status: 'processando_autorizacao' } : bridgeBody(doc, false));
      };
      if (upper.endsWith('LENTO') && slowDelayMs > 0) {
        const timer = setTimeout(respond, slowDelayMs);
        response.on('close', () => clearTimeout(timer));
        return undefined;
      }
      return respond();
    }
    if (!BRIDGE_RESOURCES.has(resource)) return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
    const ref = second ? decodeURIComponent(second) : '';
    const doc = bridgeDocuments.get(`${resource}:${ref}`);
    const notFound = () => send(response, 404, error(resource === 'nfgas' ? 'não_encontrado' : 'nao_encontrado', 'Documento não encontrado.'));
    if (!doc) return notFound();
    const spec = BRIDGE_MODELS[doc.kind];

    if (method === 'GET' && third === undefined) {
      if (doc.status === 'processando_autorizacao') {
        doc.pendingConsults -= 1;
        if (doc.pendingConsults <= 0) bridgeSettle(doc);
      }
      return send(response, 200, bridgeBody(doc, url.searchParams.get('completa') === '1'));
    }

    if (method === 'DELETE' && third === undefined) {
      const justification = typeof data.justificativa === 'string' ? data.justificativa : '';
      if (justification.length < 15 || justification.length > 255) return send(response, 400, error('requisicao_invalida', 'Parâmetro "justificativa" deve ter entre 15 e 255 caracteres.'));
      if (doc.status === 'cancelado') return send(response, 422, error('already_processed', `${spec.label} já cancelado.`));
      if (doc.status !== 'autorizado') return send(response, 400, error('nao_autorizado', `${spec.label} não autorizado.`));
      doc.status = 'cancelado';
      doc.cancelXmlUrl = publicFile(doc.cnpj, `${doc.key}-can.xml`, 'application/xml',
        Buffer.from(bridgeEventXml(doc, '110111', 1, bridgeProtocol(spec.protocolDigits), `<xJust>${escapeXml(justification)}</xJust>`), 'utf8'));
      // MDF-e: a documentação devolve só {status}; os outros trazem status_sefaz e mensagem.
      if (resource === 'mdfe') return send(response, 200, { status: 'cancelado' });
      return send(response, 200, { status: spec.feminine ? 'cancelada' : 'cancelado', status_sefaz: '135', mensagem_sefaz: `Evento registrado e vinculado a ${spec.label}`, caminho_xml: doc.xmlUrl });
    }

    if (method === 'POST' && resource === 'cte' && third === 'carta_correcao') {
      if (doc.status !== 'autorizado') return send(response, 400, error('nao_autorizado', 'CT-e não autorizado.'));
      const field = typeof data.campo_corrigido === 'string' ? data.campo_corrigido : '';
      const value = typeof data.valor_corrigido === 'string' ? data.valor_corrigido : '';
      if (!field || !value) return send(response, 400, error('requisicao_invalida', 'Existem inconsistências em uma ou mais correções.'));
      doc.corrections += 1;
      return bridgeEvent(response, doc, '110110', 'autorizado', `<infCorrecao><campoAlterado>${escapeXml(field)}</campoAlterado><valorAlterado>${escapeXml(value)}</valorAlterado></infCorrecao>`,
        { numero_carta_correcao: doc.corrections });
    }

    if (method === 'POST' && resource === 'mdfe' && third === 'encerrar') {
      if (doc.status === 'encerrado') return send(response, 422, error('mdfe_ja_encerrado', 'MDF-e já encerrado.'));
      if (doc.status !== 'autorizado') return send(response, 400, error('nao_autorizado', 'MDF-e não autorizado.'));
      for (const field of ['data', 'sigla_uf', 'nome_municipio']) {
        if (typeof data[field] !== 'string' || data[field] === '') return send(response, 422, error('requisicao_invalida', `parâmetro "${field}" não informado.`));
      }
      doc.status = 'encerrado';
      doc.closeXmlUrl = publicFile(doc.cnpj, `${doc.key}-enc.xml`, 'application/xml',
        Buffer.from(bridgeEventXml(doc, '110112', 1, bridgeProtocol(15), `<dtEnc>${escapeXml(String(data.data))}</dtEnc>`), 'utf8'));
      const closed = files.get(new URL(doc.closeXmlUrl).pathname)!;
      return send(response, 200, { status: 'encerrado', status_sefaz: '135', mensagem_sefaz: 'Evento registrado e vinculado a MDF-e', caminho_xml: publicFile(doc.cnpj, `${doc.key}-enc-resp.xml`, 'application/xml', closed.body) });
    }

    if (method === 'POST' && resource === 'mdfe' && (third === 'inclusao_condutor' || third === 'inclusao_dfe')) {
      if (doc.status !== 'autorizado') return send(response, 400, error('nao_autorizado', 'MDF-e não autorizado.'));
      if (third === 'inclusao_condutor') {
        if (typeof data.nome !== 'string' || !data.nome) return send(response, 400, error('requisicao_invalida', 'parâmetro "nome" não informado.'));
        if (digitsOnly(data.cpf).length !== 11) return send(response, 400, error('requisicao_invalida', 'parâmetro "cpf" não informado.'));
        return bridgeEvent(response, doc, '110114', 'incluido', '<condutor>SINTETICO</condutor>');
      }
      if (data.protocolo !== doc.protocol || !Array.isArray(data.documentos) || data.documentos.length === 0) {
        return send(response, 400, error('requisicao_invalida', 'parâmetros "protocolo" e "documentos" obrigatórios.'));
      }
      return bridgeEvent(response, doc, '110115', 'incluido', '<infDoc>SINTETICO</infDoc>');
    }
    return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
  }

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://simulador.local');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === 'string') headers[name] = value;
    const parsed = await readBody(request);
    const body = parsed.ok ? parsed.value : undefined;
    // FIX-O2: `requests` guarda o token só como impressão digital; a checagem abaixo usa o cabeçalho original.
    requests.push({ method: request.method ?? '', path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), headers: redactSimulatorHeaders(headers), body });
    if (!parsed.ok) return send(response, parsed.reason === 'too_large' ? 413 : 415, error('formato_invalido', 'Recebida requisição inválida.'));
    // F4-FOCUS-PONTE: o armazenamento público de arquivos da Focus (S3) não pede token; aqui, o mesmo.
    const publicFile = url.pathname.startsWith(PUBLIC_FILES_PREFIX) ? files.get(url.pathname) : undefined;
    if ((request.method ?? 'GET') === 'GET' && publicFile) return sendFile(response, publicFile.contentType, publicFile.body);
    if (headers.authorization !== expectedAuth) {
      response.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
      response.end('HTTP Basic: Access denied.');
      return undefined;
    }
    const method = request.method ?? 'GET';
    const data = (body && typeof body === 'object' && !Array.isArray(body) ? body : {}) as Record<string, unknown>;

    // Arquivos (XML, PDF, HTML) do host da API (com token).
    const file = files.get(url.pathname);
    if (method === 'GET' && file) return sendFile(response, file.contentType, file.body);

    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'v2') return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
    const [, resource, second, third] = parts;

    // Gatilhos.
    if (resource === 'hooks' && second === undefined) {
      if (method === 'GET') return send(response, 200, hooks.map((hook) => ({ id: hook.id, url: hook.url, event: hook.event, cnpj: hook.cnpj, authorization_header: hook.authorizationHeader })));
      if (method === 'POST') {
        const target = typeof data.url === 'string' ? data.url : '';
        const event = typeof data.event === 'string' ? data.event : '';
        if (!event || !isLoopbackHttp(target)) return send(response, 400, error('requisicao_invalida', 'Parâmetros "event" e "url" (loopback no simulador) obrigatórios.'));
        hookCounter += 1;
        const hook: SimHook = {
          id: `SIMHOOK${hookCounter}`,
          cnpj: typeof data.cnpj === 'string' ? digitsOnly(data.cnpj) : null,
          event,
          url: target,
          authorization: typeof data.authorization === 'string' ? data.authorization : null,
          authorizationHeader: typeof data.authorization_header === 'string' ? data.authorization_header : null,
        };
        hooks.push(hook);
        return send(response, 200, { id: hook.id, url: hook.url, event: hook.event, cnpj: hook.cnpj, authorization_header: hook.authorizationHeader });
      }
      return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
    }

    // Notas recebidas e manifestação.
    if (resource === 'nfes_recebidas') {
      if (method === 'GET' && second === undefined) {
        const cnpj = digitsOnly(url.searchParams.get('cnpj'));
        if (cnpj.length !== 14) return send(response, 400, error('requisicao_invalida', 'CNPJ do emitente não autorizado ou não informado'));
        const after = Number(url.searchParams.get('versao') ?? '0');
        const list = receivedFor(cnpj).filter((item) => item.version > (Number.isFinite(after) ? after : 0)).sort((a, b) => a.version - b.version);
        const page = list.slice(0, 100);
        const maxVersion = page.reduce((max, item) => Math.max(max, item.version), 0);
        return send(response, 200, page.map((item) => ({
          nome_emitente: 'FORNECEDOR SINTETICO DZ23 LTDA',
          documento_emitente: FOCUS_SIMULATOR_RECEIVED_ISSUER_CNPJ,
          cnpj_destinatario: item.cnpj,
          chave_nfe: item.key,
          valor_total: item.total,
          data_emissao: item.issuedAt,
          situacao: 'autorizada',
          manifestacao_destinatario: item.current ?? 'nulo',
          nfe_completa: item.current !== null && item.current !== 'desconhecimento',
          tipo_nfe: '1',
          versao: item.version,
        })), { 'x-total-count': String(list.length), ...(page.length > 0 ? { 'x-max-version': String(maxVersion) } : {}) });
      }
      if (method === 'POST' && second !== undefined && third === 'manifesto') {
        const tipo = typeof data.tipo === 'string' ? data.tipo : '';
        if (!MANIFEST_KINDS.has(tipo)) return send(response, 400, error('requisicao_invalida', 'Tipo de manifestação não permitida para esta Nota Fiscal.'));
        const justification = typeof data.justificativa === 'string' ? data.justificativa : '';
        if (tipo === 'nao_realizada' && (justification.length < 15 || justification.length > 255)) {
          return send(response, 400, error('requisicao_invalida', 'Parâmetro "justificativa" deve ter entre 15 e 255 caracteres.'));
        }
        const item = [...received.values()].flat().find((candidate) => candidate.key === second);
        if (!item) return send(response, 404, error('nao_encontrado', 'Nota fiscal não encontrada.'));
        if (item.manifestations.has(tipo)) {
          return send(response, 200, { status: 'erro', status_sefaz: '573', mensagem_sefaz: 'Rejeicao: Duplicidade de evento', tipo });
        }
        item.manifestations.add(tipo);
        item.current = tipo;
        versionCounter += 10;
        item.version = versionCounter;
        return send(response, 200, {
          status: 'evento_registrado',
          status_sefaz: '135',
          mensagem_sefaz: 'Evento registrado e vinculado a NF-e',
          protocolo: nextProtocol(),
          tipo,
          ...(tipo === 'nao_realizada' ? { justificativa: justification } : {}),
          data_manifesto: iso(),
        });
      }
      return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
    }

    if (resource && Object.hasOwn(BRIDGE_MODELS, resource)) return handleBridge(method, resource as BridgeKind, second, third, data, url, response);
    if (!resource || !KINDS.has(resource)) return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
    const kind = resource as Kind;

    // Inutilização.
    if (second === 'inutilizacao' && method === 'POST' && (kind === 'nfe' || kind === 'nfce')) {
      const cnpj = digitsOnly(data.cnpj);
      const series = digitsOnly(data.serie);
      const from = Number(data.numero_inicial);
      const to = Number(data.numero_final);
      const justification = typeof data.justificativa === 'string' ? data.justificativa : '';
      if (cnpj.length !== 14) return send(response, 400, error('requisicao_invalida', 'Parâmetros "cnpj" ou "cpf" não informados.'));
      if (!series) return send(response, 400, error('requisicao_invalida', 'Parâmetro "serie" não informado'));
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 1 || to < from) {
        return send(response, 400, error('requisicao_invalida', 'Parâmetro "numero_inicial" inválido: informe apenas números (dígitos de 0 a 9)'));
      }
      if (justification.length < 15) return send(response, 400, error('requisicao_invalida', 'Parâmetro "justificativa" não informado'));
      const slot = `${cnpj}:${model(kind)}:${series}`;
      const base = { cnpj, modelo: model(kind), serie: series, numero_inicial: String(from), numero_final: String(to) };
      // FIX-DS-B (B-02): a ordem das regras I07, I07a e I08 do MOC 7.0 (tabela 5-12): mesma faixa (563), número da faixa já
      // inutilizado (256), número já usado por nota (241). A Focus devolve a recusa como `erro_autorizacao` + `status_sefaz`.
      const voided = voidsBySlot.get(slot) ?? [];
      if (voided.some((item) => item.from === from && item.to === to)) {
        return send(response, 200, { ...base, status: 'erro_autorizacao', status_sefaz: '563', mensagem_sefaz: 'Rejeição: Já existe pedido de Inutilização com a mesma faixa de inutilização' });
      }
      if (voided.some((item) => item.from <= to && item.to >= from)) {
        return send(response, 200, { ...base, status: 'erro_autorizacao', status_sefaz: '256', mensagem_sefaz: 'Rejeição: Uma NF-e da faixa já está inutilizada na Base de dados da SEFAZ' });
      }
      for (const number of usedNumbers.get(slot) ?? new Set<number>()) {
        if (number >= from && number <= to) {
          return send(response, 200, { ...base, status: 'erro_autorizacao', status_sefaz: '241', mensagem_sefaz: 'Rejeição: Um número da faixa já foi utilizado' });
        }
      }
      const path = filePath(cnpj, `${uf}${cnpj}${model(kind)}${series.padStart(3, '0')}${String(from).padStart(9, '0')}${String(to).padStart(9, '0')}-inu.xml`);
      const protocol = nextProtocol();
      files.set(path, {
        contentType: 'application/xml',
        body: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?><retInutNFe versao="4.00"><infInut><tpAmb>2</tpAmb><cStat>102</cStat><xMotivo>Inutilizacao de numero homologado</xMotivo><CNPJ>${cnpj}</CNPJ><mod>${model(kind)}</mod><serie>${series}</serie><nNFIni>${from}</nNFIni><nNFFin>${to}</nNFFin><nProt>${protocol}</nProt><xObs>SIMULADOR-DZ23</xObs></infInut></retInutNFe>`, 'utf8'),
      });
      const record = { ...base, status: 'autorizado', status_sefaz: '102', mensagem_sefaz: 'Inutilizacao de numero homologado', caminho_xml: path, protocolo_sefaz: protocol };
      voidsBySlot.set(slot, [...voided, { from, to, record }]);
      return send(response, 200, record);
    }

    // FIX-DS-B (B-02): consulta das inutilizações (`reference_consultar_inutilizacoes.md`): lista as faixas inutilizadas do CNPJ,
    // filtrada pelos números inicial e final informados.
    if (second === 'inutilizacoes' && third === undefined && method === 'GET' && (kind === 'nfe' || kind === 'nfce')) {
      const cnpj = digitsOnly(url.searchParams.get('cnpj'));
      if (cnpj.length !== 14) return send(response, 400, error('requisicao_invalida', 'Parâmetros "cnpj" ou "cpf" não informados.'));
      const first = url.searchParams.get('numero_inicial');
      const last = url.searchParams.get('numero_final');
      const list = [...voidsBySlot.entries()].filter(([slot]) => slot.startsWith(`${cnpj}:${model(kind)}:`)).flatMap(([, items]) => items)
        .filter((item) => (first === null || item.from >= Number(first)) && (last === null || item.to <= Number(last)));
      return send(response, 200, list.map((item) => item.record));
    }

    // Emissão.
    if (method === 'POST' && second === undefined) {
      const ref = url.searchParams.get('ref') ?? '';
      if (!ref) return send(response, 400, error('requisicao_invalida', 'Parâmetro "ref" não informado.'));
      const existing = documents.get(docKey(kind, ref));
      if (existing) {
        return existing.status === 'processando_autorizacao'
          ? send(response, 422, error('pending_operation', 'A nota fiscal ainda está em processamento.'))
          : send(response, 422, error('already_processed', 'A nota fiscal já foi autorizada.'));
      }
      const upper = scenarioOf(ref);
      if (upper.endsWith('PERDIDO') && !lost.has(docKey(kind, ref))) {
        // F4-E5: o pedido "não chega": nada é registrado nem numerado; a conexão cai sem resposta.
        lost.add(docKey(kind, ref));
        request.socket.destroy();
        return undefined;
      }
      const isService = kind === 'nfse' || kind === 'nfsen';
      const prestador = (data.prestador && typeof data.prestador === 'object' ? data.prestador : {}) as Record<string, unknown>;
      // NFS-e Nacional (DPS, `reference_emitir_dps_nacional.md`): prestador em campos planos (`cnpj_prestador`).
      const cnpj = digitsOnly(isService ? prestador.cnpj ?? data.cnpj_prestador : data.cnpj_emitente);
      if (cnpj.length !== 14) {
        return send(response, 422, { codigo: 'erro_validacao_schema', mensagem: 'Erro na validação do Schema XML, verifique o detalhamento dos erros.', erros: [{ mensagem: 'CNPJ do emitente inválido', campo: isService ? 'prestador.cnpj' : 'cnpj_emitente' }] });
      }
      const missingFields = focusRequiredFieldProblems(kind, data);
      if (missingFields.length > 0) {
        return send(response, 422, { codigo: 'erro_validacao_schema', mensagem: 'Erro na validação do Schema XML, verifique o detalhamento dos erros.', erros: missingFields });
      }
      const series = isService ? '1' : (digitsOnly(data.serie) || '1');
      const counterKey = `${cnpj}:${kind}:${series}`;
      const number = (numbering.get(counterKey) ?? 0) + 1;
      numbering.set(counterKey, number);
      if (!isService) {
        const used = usedNumbers.get(`${cnpj}:${model(kind)}:${series}`) ?? new Set<number>();
        used.add(number);
        usedNumbers.set(`${cnpj}:${model(kind)}:${series}`, used);
      }
      const servico = (data.servico && typeof data.servico === 'object' ? data.servico : {}) as Record<string, unknown>;
      const doc: SimDocument = {
        kind,
        ref,
        cnpj,
        status: 'processando_autorizacao',
        pendingConsults: upper.endsWith('PROC') ? 2 : 1,
        outcome: upper.endsWith('REJ') ? 'rejeitar' : upper.endsWith('DENEG') ? 'denegar' : 'autorizar',
        series,
        number,
        key: null,
        protocol: null,
        authorizedAt: null,
        totalText: typeof data.valor_total === 'string' ? data.valor_total : typeof servico.valor_servicos === 'string' ? servico.valor_servicos : '0.00',
        verificationCode: null,
        xmlPath: null,
        danfePath: null,
        cancelXmlPath: null,
        cancelProtocol: null,
        correctionLetters: [],
        // F4-E5: só a NFC-e tem a contingência offline na Focus (docs_nfce-mecanismo-de-contingencia-offline.md).
        offlineContingency: kind === 'nfce' && upper.endsWith('CONTING') ? 2 : null,
      };
      documents.set(docKey(kind, ref), doc);
      if (upper.endsWith('QUEDA')) {
        // Recebeu e registrou; a conexão cai antes da resposta (o cliente não sabe se saiu).
        request.socket.destroy();
        return undefined;
      }
      const respond = (): void => {
        // NFC-e é síncrona (201 com o resultado); NF-e e NFS-e respondem 202 e seguem na fila.
        if (kind === 'nfce' && !upper.endsWith('PROC')) {
          settle(doc);
          return send(response, 201, documentBody(doc, url.searchParams.get('completa') === '1'));
        }
        return send(response, 202, documentBody(doc, false));
      };
      if (upper.endsWith('LENTO') && slowDelayMs > 0) {
        const timer = setTimeout(respond, slowDelayMs);
        response.on('close', () => clearTimeout(timer));
        return undefined;
      }
      return respond();
    }

    const ref = second ? decodeURIComponent(second) : '';
    const doc = documents.get(docKey(kind, ref));

    // Carta de correção.
    if (method === 'POST' && third === 'carta_correcao' && kind === 'nfe') {
      if (!doc) return send(response, 404, error('nao_encontrado', 'Nota fiscal não encontrada.'));
      const correction = typeof data.correcao === 'string' ? data.correcao : '';
      if (correction.length < 15 || correction.length > 1000) {
        return send(response, 400, error('requisicao_invalida', 'Parâmetro "correcao" deve ter entre 15 e 1000 caracteres.'));
      }
      if (doc.status !== 'autorizado') return send(response, 422, error('nfe_nao_autorizada', 'Nota fiscal não autorizada.'));
      if (doc.correctionLetters.length >= 20) {
        return send(response, 200, { status: 'erro_autorizacao', status_sefaz: '999', mensagem_sefaz: 'Rejeição: SINTETICO limite de 20 cartas de correção' });
      }
      const sequence = doc.correctionLetters.length + 1;
      const protocol = nextProtocol();
      const xmlPath = filePath(doc.cnpj, `${doc.key}-cce-${sequence}.xml`);
      const pdfPath = filePath(doc.cnpj, `${doc.key}-cce-${sequence}.pdf`);
      files.set(xmlPath, { contentType: 'application/xml', body: Buffer.from(eventXml(doc, '110110', sequence, protocol, correction), 'utf8') });
      files.set(pdfPath, { contentType: 'application/pdf', body: syntheticPdf(['SIMULAÇÃO — SEM VALOR FISCAL', `Carta de correção ${sequence}`]) });
      doc.correctionLetters.push({ sequence, xmlPath, pdfPath });
      return send(response, 200, {
        status: 'autorizado',
        status_sefaz: '135',
        mensagem_sefaz: 'Evento registrado e vinculado a NF-e',
        caminho_xml_carta_correcao: xmlPath,
        caminho_pdf_carta_correcao: pdfPath,
        numero_carta_correcao: sequence,
      });
    }

    // Consulta.
    if (method === 'GET' && third === undefined) {
      if (!doc) return send(response, 404, error('nao_encontrado', 'Nota fiscal não encontrada.'));
      if (doc.status === 'processando_autorizacao') {
        doc.pendingConsults -= 1;
        if (doc.pendingConsults <= 0) settle(doc);
      } else if (doc.offlineContingency !== null && doc.offlineContingency > 0) {
        // F4-E5: a Focus transmite a NFC-e offline à SEFAZ; a efetivação aparece depois da consulta da própria emissão.
        doc.offlineContingency -= 1;
      }
      return send(response, 200, documentBody(doc, url.searchParams.get('completa') === '1'));
    }

    // Cancelamento.
    if (method === 'DELETE' && third === undefined) {
      if (!doc) return send(response, 404, error('nao_encontrado', 'Nota fiscal não encontrada.'));
      const justification = typeof data.justificativa === 'string' ? data.justificativa : '';
      if (justification.length < 15 || justification.length > 255) {
        return send(response, 400, error('requisicao_invalida', 'Parâmetro "justificativa" deve ter entre 15 e 255 caracteres.'));
      }
      if (doc.status === 'cancelado') return send(response, 422, error('already_processed', 'A nota fiscal foi cancelada'));
      if (doc.status !== 'autorizado') return send(response, 422, error('nfe_nao_autorizada', 'Nota fiscal não autorizada.'));
      doc.status = 'cancelado';
      if (kind === 'nfse' || kind === 'nfsen') {
        // Documentação: a resposta do cancelamento da NFS-e é só {status: "cancelado"}.
        return send(response, 200, { status: 'cancelado' });
      }
      doc.cancelProtocol = nextProtocol();
      doc.cancelXmlPath = filePath(doc.cnpj, `${doc.key}-can.xml`);
      files.set(doc.cancelXmlPath, { contentType: 'application/xml', body: Buffer.from(eventXml(doc, '110111', 1, doc.cancelProtocol, justification), 'utf8') });
      return send(response, 200, {
        status: 'cancelado',
        status_sefaz: '135',
        mensagem_sefaz: 'Evento registrado e vinculado a NF-e',
        caminho_xml_cancelamento: doc.cancelXmlPath,
        // Documentação: só a NFC-e devolve `numero_protocolo` no cancelamento; a NF-e não.
        ...(kind === 'nfce' ? { numero_protocolo: doc.cancelProtocol } : {}),
      });
    }

    return send(response, 404, error('nao_encontrado', 'Recurso não encontrado.'));
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, error('erro_interno', 'Erro interno do simulador.'));
    });
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  const hostForUrl = address.family === 'IPv6' ? `[${address.address}]` : address.address;
  publicBase = `http://${hostForUrl}:${address.port}`;

  return {
    url: `http://${hostForUrl}:${address.port}`,
    requests,
    notices,
    async flushNotices() {
      await Promise.all([...inFlight]);
    },
    forceRule(ref: string, rule: FocusSimulatorRule) {
      if (!(FOCUS_SIMULATOR_RULES as readonly string[]).includes(rule)) throw new Error(`FOCUS_SIMULATOR_UNKNOWN_RULE:${String(rule)}`);
      forcedRules.set(ref, rule);
    },
    close: () => new Promise<void>((resolvePromise) => {
      server.closeAllConnections();
      server.close(() => resolvePromise());
    }),
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;

if (isDirectExecution) {
  if (process.env.NODE_ENV === 'production') throw new Error('FISCAL_SIMULATOR_FORBIDDEN_IN_PRODUCTION: o simulador da Focus NFe nunca roda em produção.');
  const flag = process.argv.indexOf('--port');
  const port = Number(flag >= 0 ? process.argv[flag + 1] : process.env.FOCUS_NFE_SIMULATOR_PORT ?? '4670');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('porta do simulador inválida (use --port 4670)');
  const simulator = await startFocusNfeSimulator({ port });
  process.stdout.write(`Simulador da Focus NFe em ${simulator.url} — dados SINTÉTICOS, sem valor fiscal; use FISCAL_SIMULATOR=on FOCUS_NFE_SIMULATOR_URL=${simulator.url} (token ${FOCUS_SIMULATOR_DEFAULT_TOKEN})\n`);
  const stop = () => {
    void simulator.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
