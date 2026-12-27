/**
 * F4-D1: mapeamento da resposta do provedor para o estado canônico da nota (REQ-F4-031, REQ-F4-032).
 *
 * Regra central: "autorizada" só sai com PROVA vinda do provedor —
 *  - NF-e/NFC-e: status explícito de autorização + protocolo (nProt, 15 dígitos, MOC 7.0 item 4.3.5) +
 *    chave de acesso de 44 posições com DV módulo 11 válido (MOC 7.0 item 2.2.6.2; CNPJ alfanumérico pela
 *    NT Conjunta 2025.001 §5) e do modelo certo;
 *  - NFS-e municipal: status explícito + número + código de verificação;
 *  - NFS-e Nacional (FIX-O5): a prova do catálogo (`chave50_dhproc`) — chave de 50 posições na forma do XSD (a MESMA
 *    regra do caminho v2), número e a data que a Focus informa (`data_emissao`); número + código de verificação NÃO bastam.
 * Status de autorização sem prova → `situacao_incerta`; status desconhecido ou não documentado →
 * `situacao_incerta` (o texto cru fica em `providerStatus`); nunca "accepted" = autorizada (o fallback de
 * `focus-nfe.client.ts:296-300` não passa por aqui). "cancelada" exige o protocolo do evento de
 * cancelamento; sem ele, `cancelamento_pendente` (NFS-e pela Focus: sempre, pois a Focus não documenta a prova do evento).
 *
 * Vocabulário da Focus NFe: documentação pública baixada na K1 (evidencias/F04/K1/fontes/focus-doc-api:
 * reference_consultar_nfe.md, reference_consultar_nfse.md, reference_consultar_nfse_nacional.md,
 * reference_emitir_nfce.md, reference_cancelar_nfce.md, docs_nfce-mecanismo-de-contingencia-offline.md).
 * Códigos SEFAZ: MOC 7.0 item 5.2 (100/150 autorizado, 110 denegado, 101/151/135/155 cancelamento) e
 * regras 302/303 "Uso Denegado"; 301 denegação do emitente; 204/539 duplicidade (tratadas como incerteza:
 * a nota original pode estar autorizada, reenviar com outro número geraria nota em dobro).
 * Vocabulário do `open_notas_br` (F4-D1b, DEC-69): o contrato v2 (`planos/open-notas-br-requisitos-dz23.md`, ONB-030 a
 * 033) — campo `estado` (`recebido`, `processando`, `autorizado`, `rejeitado`, `denegado`, `em_contingencia`,
 * `cancelamento_pendente`, `cancelado`, `encerrado`, `situacao_incerta`, `erro_envio`) e o bloco `prova` separado do
 * estado. "autorizado" só vira `autorizada` com a prova COMPLETA do modelo, lida do catálogo único
 * (`backend/shared/src/fiscal-document-models.ts`): chave 44 com o modelo certo + nProt de 15 ou 16 dígitos + cStat de
 * autorização do modelo + tpAmb + dhRecbto; NFS-e Nacional chave 50 + nNFSe + dhProc + tpAmb; NFS-e municipal número +
 * código de verificação. O vocabulário v1 da D3 (`pending`, `authorized`, ...) continua só dentro do adaptador v1
 * (`open-notas.mapper.ts`, rota `/v1/emissoes`) e não passa por aqui: `status` do open_notas_br → `situacao_incerta`.
 *
 * Função pura: sem relógio, sem rede, sem banco.
 */

import { isValidAccessKey as isValidSharedAccessKey } from '../../../../shared/src/fiscal-keys.js';
import {
  FISCAL_MODEL_INFO,
  accessKeyMatchesModel,
  isNfseNacionalKeyShape,
  modelHasAccessKey,
  type FiscalAccessKeyModel,
} from '../../../../shared/src/fiscal-document-models.js';
import type {
  CanonicalFiscalStatus,
  DocumentKind,
  FiscalAuthority,
  FiscalEnvironment,
  FiscalProviderId,
  ProviderOutcome,
  ProviderRejection,
} from './fiscal-provider.port.js';

type MappedStatus = Pick<ProviderOutcome, 'status' | 'rejection'>;

type StatusKind = 'authorized' | 'processing' | 'authorization_error' | 'denied' | 'cancelled' | 'cancel_error' | 'closed';

const MAX_REJECTION_TEXT = 500;
const MAX_CODE_TEXT = 60;

/** cStat de autorização de uso (MOC 7.0 item 5.2). */
const SEFAZ_AUTHORIZED: ReadonlySet<string> = new Set(['100', '150']);
/** cStat de uso denegado (MOC 7.0: 110; regras de validação 301, 302, 303 "Uso Denegado"). */
const SEFAZ_DENIED: ReadonlySet<string> = new Set(['110', '301', '302', '303']);
/** cStat de duplicidade: a nota original pode existir; nunca é recusa simples. */
const SEFAZ_DUPLICITY: ReadonlySet<string> = new Set(['204', '539']);
/** cStat de cancelamento homologado (101/151) e de evento registrado (135/155). */
const SEFAZ_CANCELLED: ReadonlySet<string> = new Set(['101', '151', '135', '155']);

/** Erros de validação do pedido documentados pela Focus (o pedido não chegou à autoridade). */
const FOCUS_REQUEST_ERROR_CODES: ReadonlySet<string> = new Set(['requisicao_invalida', 'formato_invalido']);
const REQUEST_ERROR_HTTP: ReadonlySet<number> = new Set([400, 415, 422]);

const PROTOCOL_PATTERN = /^\d{15}$/u;

const FOCUS_VOCABULARY: Readonly<Record<string, StatusKind>> = Object.freeze({
  autorizado: 'authorized',
  processando_autorizacao: 'processing',
  erro_autorizacao: 'authorization_error',
  cancelado: 'cancelled',
  erro_cancelamento: 'cancel_error',
});

/**
 * Status documentados só para um modelo: NFS-e Nacional (enum autorizado/negado/cancelado/erro_autorizacao); NFCom e NFGás
 * no feminino (`reference_consultar_nfcom.md`, `reference_consultar_nfgas.md`); MDF-e encerrado
 * (`reference_consultar_mdfe.md`).
 */
const FOCUS_VOCABULARY_BY_TYPE: Readonly<Partial<Record<DocumentKind, Readonly<Record<string, StatusKind>>>>> = Object.freeze({
  nfse_nacional: Object.freeze({ negado: 'denied' }),
  nfcom: Object.freeze({ autorizada: 'authorized', cancelada: 'cancelled' }),
  nfgas: Object.freeze({ autorizada: 'authorized', cancelada: 'cancelled' }),
  mdfe: Object.freeze({ encerrado: 'closed' }),
});

/** Modelos que a Focus NFe emite (ponte, DEC-69 + F4-FOCUS-PONTE). Outro modelo pela Focus nunca vira estado conhecido. */
const FOCUS_DOCUMENT_KINDS: ReadonlySet<DocumentKind> = new Set([
  'nfe', 'nfce', 'nfse', 'nfse_nacional', 'cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas',
]);

/**
 * F4-FOCUS-PONTE: modelos cuja prova a Focus não põe toda no JSON. O adaptador monta os blocos `prova` (chave, nProt,
 * cStat, tpAmb, dhRecbto: do bloco `protocolo` da consulta completa do CT-e ou do `infProt` do XML autorizado que a
 * própria Focus guarda) e `prova_evento` (tpEvento, nProt, cStat, dhRegEvento: do `retEvento*` do XML do evento) com as
 * tags oficiais — e a régua é a MESMA do catálogo único (a do `open_notas_br` v2).
 */
const FOCUS_PROOF_BLOCK_KINDS: ReadonlySet<DocumentKind> = new Set(['cte', 'cteos', 'cte_simplificado', 'mdfe', 'dce', 'nfcom', 'nfgas']);

/** Modelo cuja prova a Focus entrega nos blocos `prova`/`prova_evento` montados pelo adaptador. */
export function isFocusProofBlockKind(type: DocumentKind): boolean {
  return FOCUS_PROOF_BLOCK_KINDS.has(type);
}

function statusKind(provider: FiscalProviderId, type: DocumentKind, status: string): StatusKind | undefined {
  // open_notas_br: só o vocabulário v2 (`estado`), tratado em mapOpenNotasV2; `status` dele é incerto.
  if (provider !== 'focus_nfe' || !FOCUS_DOCUMENT_KINDS.has(type)) return undefined;
  if (Object.hasOwn(FOCUS_VOCABULARY, status)) return FOCUS_VOCABULARY[status];
  const byType = FOCUS_VOCABULARY_BY_TYPE[type];
  return byType && Object.hasOwn(byType, status) ? byType[status] : undefined;
}

const NUMBER_ALREADY_USED = 'Este número de nota já foi usado nesta série para o CNPJ da empresa, por outro sistema ou outro cadastro. Esta nota não saiu e a venda continua '
  + 'salva. Use outra série nas configurações fiscais e emita de novo.';

const UNCERTAIN: MappedStatus = Object.freeze({ status: 'situacao_incerta' as const });

function result(status: CanonicalFiscalStatus, rejection?: ProviderRejection): MappedStatus {
  return rejection ? { status, rejection } : { status };
}

/** Texto não vazio (string ou inteiro), sem espaços nas pontas. */
function text(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function firstError(raw: Record<string, unknown>): Record<string, unknown> | undefined {
  return Array.isArray(raw.erros) ? raw.erros.map(record).find((item) => item !== undefined) : undefined;
}

function limit(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function sefazCode(raw: Record<string, unknown>): string | undefined {
  return text(raw.status_sefaz);
}

function rejectionFrom(raw: Record<string, unknown>, fallbackCode: string): ProviderRejection {
  const error = firstError(raw);
  const code = sefazCode(raw) ?? text(error?.codigo) ?? text(raw.codigo) ?? fallbackCode;
  const message = text(raw.mensagem_sefaz) ?? text(error?.mensagem) ?? text(raw.mensagem)
    ?? 'O provedor fiscal recusou a nota sem informar o motivo.';
  return { code: limit(code, MAX_CODE_TEXT), message: limit(message, MAX_REJECTION_TEXT) };
}

/**
 * Chave de acesso de 44 posições: forma e DV pela regra única de `backend/shared/src/fiscal-keys.ts` (MOC 7.0 item
 * 2.2.6.2 + NT Conjunta 2025.001 §5: CNPJ alfanumérico nas posições 7–18, DV com ASCII − 48) e, se pedido, o modelo
 * (55, 65, 57, 67, 58, 99, 62 ou 76 — catálogo da D1b).
 */
export function isValidAccessKey(key: string, model?: FiscalAccessKeyModel): boolean {
  if (!isValidSharedAccessKey(key)) return false;
  return !model || key.slice(20, 22) === model;
}

/** A Focus devolve `chave_nfe` com o prefixo "NFe"; a chave em si são os 44 dígitos. */
function accessKeyFrom(value: unknown): string | undefined {
  const raw = text(value);
  if (!raw) return undefined;
  return raw.startsWith('NFe') ? raw.slice(3) : raw;
}

/** Ambiente declarado pela autoridade (tpAmb: 1 = produção, 2 = homologação) bate com o ambiente da nota? */
function environmentMatches(declared: string | undefined, environment: FiscalEnvironment): boolean {
  if (declared === undefined) return true;
  if (declared === '1') return environment === 'producao';
  if (declared === '2') return environment === 'homologacao' || environment === 'simulacao';
  return false;
}

/**
 * Chave de 50 posições da NFS-e Nacional na consulta da Focus. A Focus não tem campo próprio para ela: vem no parâmetro
 * `chave` da `url` do portal nacional e no nome do XML `NFS{chave}-nfse.xml` (fonte: reference_consultar_nfse_nacional.md,
 * exemplo "Autorizada", em evidencias/F04/K1/fontes/focus-doc-api). Toda fonte presente tem de trazer a MESMA chave, na
 * forma do XSD v1.02 `TSChaveNFSe` (`isNfseNacionalKeyShape`, a regra do caminho v2); senão, nenhuma chave.
 */
export function focusNfseNacionalAccessKey(raw: Record<string, unknown>): string | undefined {
  const found: Array<string | null> = [];
  const url = text(raw.url);
  if (url !== undefined) {
    try {
      found.push(new URL(url).searchParams.get('chave'));
    } catch {
      found.push(null);
    }
  }
  const xmlPath = text(raw.caminho_xml_nota_fiscal);
  if (xmlPath !== undefined) found.push(/\/NFS([^/]+)-nfse\.xml$/u.exec(xmlPath)?.[1] ?? null);
  const key = found[0];
  if (key === undefined || key === null || !isNfseNacionalKeyShape(key)) return undefined;
  return found.every((candidate) => candidate === key) ? key : undefined;
}

/** Data da NFS-e Nacional que a Focus informa (`data_emissao`, a única data da consulta); ilegível → nenhuma. */
export function focusNfseNacionalProcessedAt(raw: Record<string, unknown>): string | undefined {
  const value = text(raw.data_emissao);
  return value !== undefined && Number.isFinite(Date.parse(value)) ? value : undefined;
}

function mapAuthorizedDocument(type: DocumentKind, raw: Record<string, unknown>, environment: FiscalEnvironment): MappedStatus {
  const protocolBlock = record(raw.protocolo_nota_fiscal);
  if (!environmentMatches(text(protocolBlock?.ambiente), environment)) return UNCERTAIN;

  if (type === 'nfse') {
    return text(raw.numero) && text(raw.codigo_verificacao) ? result('autorizada') : UNCERTAIN;
  }
  if (type === 'nfse_nacional') {
    const proven = focusNfseNacionalAccessKey(raw) !== undefined && text(raw.numero) !== undefined
      && focusNfseNacionalProcessedAt(raw) !== undefined;
    return proven ? result('autorizada') : UNCERTAIN;
  }

  // NFC-e emitida em contingência offline e ainda não efetivada na SEFAZ: não é autorização.
  if (type === 'nfce' && raw.contingencia_offline === true && raw.contingencia_offline_efetivada !== true) {
    return result('em_contingencia');
  }

  const sefaz = sefazCode(raw);
  if (sefaz !== undefined && !SEFAZ_AUTHORIZED.has(sefaz)) return UNCERTAIN;
  const nestedSefaz = text(protocolBlock?.status);
  if (nestedSefaz !== undefined && !SEFAZ_AUTHORIZED.has(nestedSefaz)) return UNCERTAIN;

  const key = accessKeyFrom(raw.chave_nfe);
  if (!key || !isValidAccessKey(key, type === 'nfe' ? '55' : '65')) return UNCERTAIN;
  const nestedKey = accessKeyFrom(protocolBlock?.chave_nfe);
  if (nestedKey !== undefined && nestedKey !== key) return UNCERTAIN;

  const protocol = text(raw.protocolo);
  const nestedProtocol = text(protocolBlock?.numero_protocolo);
  if (protocol !== undefined && nestedProtocol !== undefined && protocol !== nestedProtocol) return UNCERTAIN;
  const proof = protocol ?? nestedProtocol;
  return proof !== undefined && PROTOCOL_PATTERN.test(proof) ? result('autorizada') : UNCERTAIN;
}

function mapCancelledDocument(type: DocumentKind, raw: Record<string, unknown>): MappedStatus {
  const sefaz = sefazCode(raw);
  if (sefaz !== undefined && !SEFAZ_CANCELLED.has(sefaz)) return UNCERTAIN;
  // NFS-e (FIX-O5): a Focus não documenta prova do evento de cancelamento (o cancelamento devolve só {status: "cancelado"},
  // reference_cancelar_nfse.md e reference_cancelar_nfse_nacional.md); `numero_protocolo` solto não é a prova do catálogo.
  if (type === 'nfse' || type === 'nfse_nacional') return result('cancelamento_pendente');
  // NF-e/NFC-e: protocolo do EVENTO de cancelamento (Focus: `numero_protocolo` na resposta do cancelamento); o campo
  // `protocolo` da consulta é o da autorização e não prova o cancelamento.
  const protocol = text(raw.numero_protocolo);
  if (protocol === undefined) return result('cancelamento_pendente');
  return PROTOCOL_PATTERN.test(protocol) ? result('cancelada') : UNCERTAIN;
}

function mapAuthorizationError(raw: Record<string, unknown>, providerStatus: string): MappedStatus {
  const sefaz = sefazCode(raw);
  if (sefaz !== undefined && SEFAZ_DUPLICITY.has(sefaz)) return UNCERTAIN;
  const rejection = rejectionFrom(raw, providerStatus);
  return sefaz !== undefined && SEFAZ_DENIED.has(sefaz) ? result('denegada', rejection) : result('rejeitada', rejection);
}

// ---------------------------------------------------------------------------------------------------------------
// open_notas_br, contrato v2 (ONB-030 a 033)
// ---------------------------------------------------------------------------------------------------------------

type OpenNotasV2Kind =
  | 'sent'
  | 'processing'
  | 'authorized'
  | 'rejected'
  | 'denied'
  | 'contingency'
  | 'cancel_pending'
  | 'cancelled'
  | 'closed'
  | 'uncertain'
  | 'send_error';

/** ONB-030: estado do `open_notas_br` → tratamento. Estado fora desta lista → `situacao_incerta`. */
const OPEN_NOTAS_V2_VOCABULARY: Readonly<Record<string, OpenNotasV2Kind>> = Object.freeze({
  recebido: 'sent',
  processando: 'processing',
  autorizado: 'authorized',
  rejeitado: 'rejected',
  denegado: 'denied',
  em_contingencia: 'contingency',
  cancelamento_pendente: 'cancel_pending',
  cancelado: 'cancelled',
  encerrado: 'closed',
  situacao_incerta: 'uncertain',
  erro_envio: 'send_error',
});

/** Evento de cancelamento (110111) e de encerramento do MDF-e (110112): MOC 7.0, MOC CT-e 4.00, MOC MDF-e 3.00b. */
const EVENT_CANCEL = '110111';
const EVENT_MDFE_CLOSE = '110112';
/** cStat de evento registrado/vinculado (MOC 7.0 item 5.2: 135, 136, 155; MOC MDF-e 3.00b: 135). */
const EVENT_REGISTERED: ReadonlySet<string> = new Set(['135', '136', '155']);
/** MOC MDF-e 3.00b §4.3.6: a consulta de MDF-e encerrado devolve 132 "Encerramento de MDF-e homologado". */
const MDFE_CLOSED_STATUS = '132';

/** Campo de prova: só texto não vazio (ONB-032: ausente = null; número solto não é prova). */
function proofText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed === value ? trimmed : undefined;
}

function digitsPattern(digits: number): RegExp {
  return new RegExp(`^\\d{${digits}}$`, 'u');
}

/** tpAmb obrigatório e igual ao ambiente pedido (1 = produção; 2 = homologação, e a simulação usa 2). */
function proofEnvironmentMatches(tpAmb: unknown, environment: FiscalEnvironment, required: boolean): boolean {
  const declared = proofText(tpAmb);
  if (declared === undefined) return !required && (tpAmb === undefined || tpAmb === null);
  return environmentMatches(declared, environment);
}

/** O corpo diz o ambiente e a autoridade; se disser, têm de ser os do pedido (simulação só do simulador). */
function bodyMatchesRequest(type: DocumentKind, body: Record<string, unknown>, environment: FiscalEnvironment): boolean {
  if (body.ambiente !== undefined && body.ambiente !== null && body.ambiente !== environment) return false;
  if (body.autoridade !== undefined && body.autoridade !== null && body.autoridade !== authorityFor(type, environment)) return false;
  return true;
}

/** Prova de autorização do modelo (ONB-031), lida do catálogo único. */
function hasAuthorizationProof(type: DocumentKind, prova: Record<string, unknown> | undefined, environment: FiscalEnvironment, extraStatus?: string): boolean {
  if (!prova) return false;
  const info = FISCAL_MODEL_INFO[type];
  switch (info.proof) {
    case 'chave44_protocolo15':
    case 'chave44_protocolo16': {
      const cStat = proofText(prova.cStat);
      if (cStat === undefined || !(info.authorizedStatusCodes.includes(cStat) || cStat === extraStatus)) return false;
      const nProt = proofText(prova.nProt);
      if (nProt === undefined || info.protocolDigits === null || !digitsPattern(info.protocolDigits).test(nProt)) return false;
      const chave = proofText(prova.chave);
      if (chave === undefined || !accessKeyMatchesModel(chave, type)) return false;
      if (proofText(prova.dhRecbto) === undefined) return false;
      return proofEnvironmentMatches(prova.tpAmb, environment, true);
    }
    case 'chave50_dhproc': {
      const chave = proofText(prova.chave);
      if (chave === undefined || !isNfseNacionalKeyShape(chave)) return false;
      if (proofText(prova.nNFSe) === undefined || proofText(prova.dhProc) === undefined) return false;
      return proofEnvironmentMatches(prova.tpAmb, environment, true);
    }
    case 'numero_codigo_verificacao':
      if (proofText(prova.numero) === undefined || proofText(prova.codigoVerificacao) === undefined) return false;
      return proofEnvironmentMatches(prova.tpAmb, environment, false);
    case 'sem_motor':
      return false;
  }
}

/** Prova do evento (ONB-031 "Eventos"): tpEvento + protocolo do evento + cStat de evento registrado + dhRegEvento. */
function hasEventProof(type: DocumentKind, evento: Record<string, unknown>, tpEvento: string): boolean {
  const info = FISCAL_MODEL_INFO[type];
  if (info.protocolDigits === null) {
    // NFS-e: o evento não tem nProt de SEFAZ; vale o registro com data de processamento do autorizador.
    return proofText(evento.dhProc) !== undefined || proofText(evento.dhRegEvento) !== undefined;
  }
  if (proofText(evento.tpEvento) !== tpEvento) return false;
  const nProt = proofText(evento.nProt);
  if (nProt === undefined || !digitsPattern(info.protocolDigits).test(nProt)) return false;
  const cStat = proofText(evento.cStat);
  if (cStat === undefined || !EVENT_REGISTERED.has(cStat)) return false;
  return proofText(evento.dhRegEvento) !== undefined;
}

/**
 * FIX-CODEX-O6 (C5): o evento é desta nota e deste ambiente? Quando o bloco `prova_evento` declara o ambiente (`tpAmb`) ou a
 * chave (`chave`), têm de ser os da nota (o ambiente pedido; a chave da prova da autorização ou do corpo). Evento de outra
 * nota ou de outro ambiente nunca cancela nem encerra.
 */
function eventBelongsToDocument(evento: Record<string, unknown>, body: Record<string, unknown>, environment: FiscalEnvironment,
  requireKey = false): boolean {
  // F4-FIX-O7 (item 3): falha fechada. O ambiente do evento é o `tpAmb` dele; sem ele, o da autorização no MESMO corpo (o
  // evento vive no ambiente da nota); sem nenhum, o `ambiente` declarado no corpo. Nada disso → não prova (nota incerta).
  const tpAmb = proofText(evento.tpAmb) ?? proofText(record(body.prova)?.tpAmb);
  if (tpAmb !== undefined ? !environmentMatches(tpAmb, environment) : body.ambiente !== environment) return false;
  const chave = proofText(evento.chave);
  // FIX-O9 (item 5): no caminho da Focus, modelo com chave de acesso exige a chave no evento (como o v2 do open_notas_br).
  if (chave === undefined) return !requireKey;
  // Evento que declara a chave só prova se a nota tem chave para conferir (e é a mesma).
  const declared = text(body.chave);
  const documentKey = proofText(record(body.prova)?.chave)
    ?? (declared !== undefined && /^[A-Za-z]{2,6}(?=[0-9A-Z]{44}$)/u.test(declared) ? declared.replace(/^[A-Za-z]{2,6}/u, '') : declared);
  return documentKey !== undefined && chave === documentKey;
}

function openNotasRejection(block: Record<string, unknown> | undefined, fallbackCode: string, fallbackMessage: string): ProviderRejection {
  const code = text(block?.cStat) ?? text(block?.codigo) ?? fallbackCode;
  const message = text(block?.xMotivo) ?? text(block?.mensagem) ?? fallbackMessage;
  return { code: limit(code, MAX_CODE_TEXT), message: limit(message, MAX_REJECTION_TEXT) };
}

function mapOpenNotasV2(type: DocumentKind, body: Record<string, unknown>, environment: FiscalEnvironment): MappedStatus {
  const estado = typeof body.estado === 'string' ? body.estado : undefined;
  const kind = estado !== undefined && Object.hasOwn(OPEN_NOTAS_V2_VOCABULARY, estado) ? OPEN_NOTAS_V2_VOCABULARY[estado] : undefined;
  if (kind === undefined) return UNCERTAIN;
  if (!bodyMatchesRequest(type, body, environment)) return UNCERTAIN;
  const prova = record(body.prova);

  switch (kind) {
    case 'sent':
      return result('enviando');
    case 'processing':
      return result('processando');
    case 'contingency':
      return result('em_contingencia');
    case 'uncertain':
      return UNCERTAIN;
    case 'cancel_pending':
      return result('cancelamento_pendente');
    case 'authorized':
      return hasAuthorizationProof(type, prova, environment) ? result('autorizada') : UNCERTAIN;
    case 'closed': {
      // ONB-030: MDF-e encerrado continua autorizado + evento de encerramento (110112) registrado.
      if (type !== 'mdfe') return UNCERTAIN;
      const evento = record(body.prova_evento);
      if (!evento || !hasEventProof(type, evento, EVENT_MDFE_CLOSE) || !eventBelongsToDocument(evento, body, environment)) return UNCERTAIN;
      return hasAuthorizationProof(type, prova, environment, MDFE_CLOSED_STATUS) ? result('autorizada') : UNCERTAIN;
    }
    case 'cancelled': {
      const evento = record(body.prova_evento);
      if (!evento) return result('cancelamento_pendente');
      return hasEventProof(type, evento, EVENT_CANCEL) && eventBelongsToDocument(evento, body, environment) ? result('cancelada') : UNCERTAIN;
    }
    case 'rejected': {
      const block = record(body.rejeicao);
      const cStat = text(block?.cStat);
      // Duplicidade: a nota original pode estar autorizada; nunca é recusa simples.
      if (cStat !== undefined && SEFAZ_DUPLICITY.has(cStat)) return UNCERTAIN;
      return result('rejeitada', openNotasRejection(block, 'rejeitado', 'A autoridade recusou o documento sem informar o motivo.'));
    }
    case 'denied':
      return result('denegada', openNotasRejection(record(body.rejeicao), 'denegado', 'A autoridade denegou o uso do documento.'));
    case 'send_error':
      // Número já usado na autoridade por outra emissão do mesmo CNPJ e série: a consulta provou que ESTA nota não saiu. O texto da autoridade pode
      // trazer a chave da outra nota; a pessoa lê só o que fazer.
      if (text(record(body.rejeicao)?.cStat) === '539') return result('erro_envio', { code: '539', message: NUMBER_ALREADY_USED });
      return result('erro_envio', openNotasRejection(record(body.erro), 'erro_envio', 'O emissor do DZ23 não enviou o documento à autoridade.'));
  }
}

const MAX_PROVIDER_STATUS_TEXT = 100;

/**
 * Texto cru do estado do provedor para guardar em `providerStatus` (inclusive o não documentado), limitado a 100
 * caracteres. open_notas_br v2: `estado`; Focus e v1: `status`. Sem texto → ''.
 */
export function providerStatusText(provider: FiscalProviderId, raw: Record<string, unknown>): string {
  const body = record(raw) ?? {};
  const value = provider === 'open_notas_br' && typeof body.estado === 'string' ? body.estado : body.status;
  return typeof value === 'string' ? limit(value, MAX_PROVIDER_STATUS_TEXT) : '';
}

/**
 * Estado canônico a partir do corpo (já sanitizado) e do HTTP do provedor. Nunca lança; na dúvida,
 * `situacao_incerta` (quem chama reconsulta antes de qualquer reenvio).
 */
export function mapProviderStatus(
  provider: FiscalProviderId,
  type: DocumentKind,
  raw: Record<string, unknown>,
  httpStatus: number,
  environment: FiscalEnvironment,
): MappedStatus {
  const body = record(raw) ?? {};
  const hasStatus = Object.hasOwn(body, 'status') && body.status !== undefined;
  const providerStatus = typeof body.status === 'string' ? body.status : undefined;

  if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus >= 300) {
    const code = text(body.codigo);
    if (!hasStatus && provider === 'focus_nfe' && REQUEST_ERROR_HTTP.has(httpStatus) && code && FOCUS_REQUEST_ERROR_CODES.has(code)) {
      return result('erro_envio', {
        code,
        message: limit(text(body.mensagem) ?? 'O provedor fiscal recusou o pedido.', MAX_REJECTION_TEXT),
      });
    }
    return UNCERTAIN;
  }

  if (provider === 'open_notas_br' && Object.hasOwn(body, 'estado')) return mapOpenNotasV2(type, body, environment);

  if (!hasStatus) return httpStatus === 202 ? result('processando') : UNCERTAIN;
  if (providerStatus === undefined) return UNCERTAIN;

  const kind = statusKind(provider, type, providerStatus);
  if (kind !== undefined && FOCUS_PROOF_BLOCK_KINDS.has(type)) return mapFocusProofBlock(type, kind, body, providerStatus, environment);
  switch (kind) {
    case 'processing':
      return result('processando');
    case 'authorized':
      return mapAuthorizedDocument(type, body, environment);
    case 'authorization_error':
      return mapAuthorizationError(body, providerStatus);
    case 'denied':
      return result('denegada', rejectionFrom(body, providerStatus));
    case 'cancelled':
      return mapCancelledDocument(type, body);
    case 'cancel_error':
    case 'closed':
    case undefined:
      return UNCERTAIN;
  }
}

/** A chave que a Focus põe no corpo (`chave` com o prefixo do modelo, ex.: "CTe3125...") é a mesma da prova? */
function focusKeyMatches(body: Record<string, unknown>, prova: Record<string, unknown> | undefined): boolean {
  const declared = text(body.chave);
  if (declared === undefined) return true;
  const key = /^[A-Za-z]{2,6}(?=[0-9A-Z]{44}$)/u.test(declared) ? declared.replace(/^[A-Za-z]{2,6}/u, '') : declared;
  return proofText(prova?.chave) === key;
}

/** F4-FOCUS-PONTE: CT-e, CT-e OS, CT-e Simplificado, MDF-e, DC-e, NFCom e NFGás pela Focus (prova nos blocos do adaptador). */
function mapFocusProofBlock(type: DocumentKind, kind: StatusKind, body: Record<string, unknown>, providerStatus: string, environment: FiscalEnvironment): MappedStatus {
  const prova = record(body.prova);
  const requireKey = modelHasAccessKey(type);
  switch (kind) {
    case 'processing':
      return result('processando');
    case 'authorized':
      return hasAuthorizationProof(type, prova, environment) && focusKeyMatches(body, prova) ? result('autorizada') : UNCERTAIN;
    case 'closed': {
      // MDF-e encerrado continua autorizado + encerramento (110112) registrado; a consulta do encerrado traz cStat 135.
      if (type !== 'mdfe') return UNCERTAIN;
      const evento = record(body.prova_evento);
      if (!evento || !hasEventProof(type, evento, EVENT_MDFE_CLOSE) || !eventBelongsToDocument(evento, body, environment, requireKey)) return UNCERTAIN;
      return hasAuthorizationProof(type, prova, environment) && focusKeyMatches(body, prova) ? result('autorizada') : UNCERTAIN;
    }
    case 'cancelled': {
      const evento = record(body.prova_evento);
      if (!evento) return result('cancelamento_pendente');
      return hasEventProof(type, evento, EVENT_CANCEL) && eventBelongsToDocument(evento, body, environment, requireKey) ? result('cancelada') : UNCERTAIN;
    }
    case 'authorization_error':
      return mapAuthorizationError(body, providerStatus);
    case 'denied':
      return result('denegada', rejectionFrom(body, providerStatus));
    case 'cancel_error':
      return UNCERTAIN;
  }
}

/** Autoridade de cada modelo; simulação é sempre do simulador (nunca SEFAZ, prefeitura ou Sefin). */
export function authorityFor(type: DocumentKind, environment: FiscalEnvironment): FiscalAuthority {
  if (environment === 'simulacao') return 'simulador';
  if (type === 'nfse') return 'prefeitura';
  if (type === 'nfse_nacional') return 'sefin_nacional';
  return 'sefaz';
}

/** `simulacao` ⇔ autoridade `simulador` (o mesmo CHECK que a D4 grava no banco). */
export function assertEnvironmentAuthority(environment: FiscalEnvironment, authority: FiscalAuthority): void {
  if ((environment === 'simulacao') !== (authority === 'simulador')) {
    throw new Error(
      `FISCAL_ENVIRONMENT_AUTHORITY_MISMATCH: ambiente "${environment}" com autoridade "${authority}". Simulação só vale com o simulador, e o simulador nunca responde por homologação ou produção.`,
    );
  }
}

/** Só nota autorizada, de produção, por autoridade real tem valor fiscal. Homologação e simulação, nunca. */
export function isLegallyValid(outcome: Pick<ProviderOutcome, 'status' | 'environment' | 'authority'>): boolean {
  return outcome.status === 'autorizada' && outcome.environment === 'producao' && outcome.authority !== 'simulador';
}
