/**
 * F4-D1: mapeamento da resposta do provedor para o estado canônico da nota (REQ-F4-031, REQ-F4-032).
 *
 * Regra central: "autorizada" só sai com PROVA vinda do provedor —
 *  - NF-e/NFC-e: status explícito de autorização + protocolo (nProt, 15 dígitos, MOC 7.0 item 4.3.5) +
 *    chave de acesso de 44 dígitos com DV módulo 11 válido (MOC 7.0 item 2.2.6.2) e do modelo certo;
 *  - NFS-e (municipal e Nacional): status explícito + número + código de verificação.
 * Status de autorização sem prova → `situacao_incerta`; status desconhecido ou não documentado →
 * `situacao_incerta` (o texto cru fica em `providerStatus`); nunca "accepted" = autorizada (o fallback de
 * `focus-nfe.client.ts:296-300` não passa por aqui). "cancelada" exige o protocolo do evento de
 * cancelamento; sem ele, `cancelamento_pendente`.
 *
 * Vocabulário da Focus NFe: documentação pública baixada na K1 (evidencias/F04/K1/fontes/focus-doc-api:
 * reference_consultar_nfe.md, reference_consultar_nfse.md, reference_consultar_nfse_nacional.md,
 * reference_emitir_nfce.md, reference_cancelar_nfce.md, docs_nfce-mecanismo-de-contingencia-offline.md).
 * Códigos SEFAZ: MOC 7.0 item 5.2 (100/150 autorizado, 110 denegado, 101/151/135/155 cancelamento) e
 * regras 302/303 "Uso Denegado"; 301 denegação do emitente; 204/539 duplicidade (tratadas como incerteza:
 * a nota original pode estar autorizada, reenviar com outro número geraria nota em dobro).
 * Vocabulário do `open_notas_br`: vazio até a D3 trazer a documentação (tudo vira `situacao_incerta`).
 *
 * Função pura: sem relógio, sem rede, sem banco.
 */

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

type StatusKind = 'authorized' | 'processing' | 'authorization_error' | 'denied' | 'cancelled' | 'cancel_error';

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
const ACCESS_KEY_PATTERN = /^\d{44}$/u;

const FOCUS_VOCABULARY: Readonly<Record<string, StatusKind>> = Object.freeze({
  autorizado: 'authorized',
  processando_autorizacao: 'processing',
  erro_autorizacao: 'authorization_error',
  cancelado: 'cancelled',
  erro_cancelamento: 'cancel_error',
});

/** Status documentados só para um modelo (Focus, NFS-e Nacional: enum autorizado/negado/cancelado/erro_autorizacao). */
const FOCUS_VOCABULARY_BY_TYPE: Readonly<Partial<Record<DocumentKind, Readonly<Record<string, StatusKind>>>>> = Object.freeze({
  nfse_nacional: Object.freeze({ negado: 'denied' }),
});

function statusKind(provider: FiscalProviderId, type: DocumentKind, status: string): StatusKind | undefined {
  if (provider !== 'focus_nfe') return undefined; // open_notas_br: vocabulário chega na D3.
  if (Object.hasOwn(FOCUS_VOCABULARY, status)) return FOCUS_VOCABULARY[status];
  const byType = FOCUS_VOCABULARY_BY_TYPE[type];
  return byType && Object.hasOwn(byType, status) ? byType[status] : undefined;
}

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

/** Chave de acesso NF-e/NFC-e: 44 dígitos, DV módulo 11 (MOC 7.0 item 2.2.6.2) e, se pedido, o modelo. */
export function isValidAccessKey(key: string, model?: '55' | '65'): boolean {
  if (!ACCESS_KEY_PATTERN.test(key)) return false;
  if (model && key.slice(20, 22) !== model) return false;
  let sum = 0;
  let weight = 2;
  for (let index = 42; index >= 0; index -= 1) {
    sum += Number(key[index]) * weight;
    weight = weight === 9 ? 2 : weight + 1;
  }
  const remainder = sum % 11;
  const digit = remainder < 2 ? 0 : 11 - remainder;
  return Number(key[43]) === digit;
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

function mapAuthorizedDocument(type: DocumentKind, raw: Record<string, unknown>, environment: FiscalEnvironment): MappedStatus {
  const protocolBlock = record(raw.protocolo_nota_fiscal);
  if (!environmentMatches(text(protocolBlock?.ambiente), environment)) return UNCERTAIN;

  if (type === 'nfse' || type === 'nfse_nacional') {
    return text(raw.numero) && text(raw.codigo_verificacao) ? result('autorizada') : UNCERTAIN;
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
  // Protocolo do EVENTO de cancelamento (Focus: `numero_protocolo` na resposta do cancelamento); o campo
  // `protocolo` da consulta é o da autorização e não prova o cancelamento.
  const protocol = text(raw.numero_protocolo);
  if (protocol === undefined) return result('cancelamento_pendente');
  if ((type === 'nfe' || type === 'nfce') && !PROTOCOL_PATTERN.test(protocol)) return UNCERTAIN;
  return result('cancelada');
}

function mapAuthorizationError(raw: Record<string, unknown>, providerStatus: string): MappedStatus {
  const sefaz = sefazCode(raw);
  if (sefaz !== undefined && SEFAZ_DUPLICITY.has(sefaz)) return UNCERTAIN;
  const rejection = rejectionFrom(raw, providerStatus);
  return sefaz !== undefined && SEFAZ_DENIED.has(sefaz) ? result('denegada', rejection) : result('rejeitada', rejection);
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

  if (!hasStatus) return httpStatus === 202 ? result('processando') : UNCERTAIN;
  if (providerStatus === undefined) return UNCERTAIN;

  switch (statusKind(provider, type, providerStatus)) {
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
    case undefined:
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
