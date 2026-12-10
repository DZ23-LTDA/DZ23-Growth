/**
 * F4-D3: tradução entre o DZ23 e o `open_notas_br` (piloto só de NFS-e Nacional, DEC-56).
 *
 * Contrato usado: `openapi.json` do repositório público LMPrado-DZ23/open_notas_br no commit
 * `a8d5f96e3afc407b668d29220465f81174488c8e` (versão 0.7.0 da API, 09/12/2026; lido pelo GitHub, só
 * leitura, em 10/12/2026 — o clone local `f501310` está atrasado, PEND-43). Caminhos, campos e
 * estados abaixo são os de lá; o leiaute da NFS-e é o oficial baixado pela K1 (XSD v1.02,
 * `tiposSimples_v1.02.xsd`: `TSChaveNFSe`; NT 008 v1.02 §2.1.1: a chave de acesso de 50 posições é o
 * que identifica e verifica a NFS-e Nacional — não existe "código de verificação" separado).
 *
 * Este arquivo é o ÚNICO lugar onde centavos viram decimal para o `open_notas_br`
 * (`centsToDecimalString`): o campo `valor` vai como texto "1234.56", nunca `number`.
 *
 * Vocabulário de estado do `open_notas_br` (enum `StatusFatura`): `pending`, `processing`,
 * `authorized`, `rejected`, `error`, `cancelled`. Regra (REQ-F4-031): `autorizada` só com
 * `authorized` + chave de acesso no formato oficial, do CNPJ emitente e no ambiente certo (a chave
 * traz o número da NFS-e); `error` não diz se a SEFIN recebeu → `situacao_incerta`; o resto que não
 * está na tabela → `situacao_incerta` com o texto cru guardado.
 *
 * Funções puras: sem relógio, sem rede, sem banco.
 */
import { z } from 'zod';

import { normalizeCnpj } from '../../../../../shared/src/cnpj.js';
import { centsToDecimalString } from '../../../../../shared/src/fiscal-math.js';
import { assertSafeCents } from '../../../../../shared/src/money.js';
import type {
  CanonicalFiscalStatus,
  FiscalEnvironment,
  ProviderDocument,
  ProviderOutcome,
  ProviderRejection,
} from '../fiscal-provider.port.js';

/** Versão do contrato conferida (para evidência e para o aviso de mudança). */
export const OPEN_NOTAS_CONTRACT = Object.freeze({
  repository: 'https://github.com/LMPrado-DZ23/open_notas_br',
  commit: 'a8d5f96e3afc407b668d29220465f81174488c8e',
  apiVersion: '0.7.0',
  openapiSha256: 'fef70cafa68548f65c0a2015df344647761e00b22086269938bf3d0aedcd98fa',
  checkedOn: '2026-12-10',
});

export const OPEN_NOTAS_PATHS = Object.freeze({
  health: '/v1/health',
  me: '/v1/me',
  /** FIX-O2: certificados A1 do tenant (metadados, com o CNPJ): prova de que a chave é da empresa. */
  certificates: '/v1/me/certificados',
  emissions: '/v1/emissoes',
  emission: (invoiceId: string) => `/v1/emissoes/${encodeURIComponent(invoiceId)}`,
  reconcile: (invoiceId: string) => `/v1/emissoes/${encodeURIComponent(invoiceId)}/reconciliar`,
  cancel: (invoiceId: string) => `/v1/emissoes/${encodeURIComponent(invoiceId)}/cancelamento`,
  events: (invoiceId: string) => `/v1/emissoes/${encodeURIComponent(invoiceId)}/eventos`,
  danfse: (invoiceId: string) => `/v1/emissoes/${encodeURIComponent(invoiceId)}/danfse`,
});

/** Estados do enum `StatusFatura` do `open_notas_br` 0.7.0. */
export const OPEN_NOTAS_STATUSES = ['pending', 'processing', 'authorized', 'rejected', 'error', 'cancelled'] as const;
export type OpenNotasStatus = (typeof OPEN_NOTAS_STATUSES)[number];

type StatusKind = 'processing' | 'authorized' | 'rejected' | 'uncertain' | 'cancelled';

/**
 * Tabela do vocabulário (a D1 deixou o `open_notas_br` vazio; a D3 define aqui).
 * `pending`: a fatura existe e a DPS ainda não foi enviada ou está na fila → processando.
 * `error`: o `open_notas_br` usa para erro local E para falha da SEFIN que não é recusa (indisponível,
 * autenticação, resposta inválida — `app/nfse/servico.py`, `_registrar_falha`); pela consulta não dá
 * para saber se a SEFIN processou → incerta (o `tipo` só vem no 502 da emissão, tratado à parte).
 */
export const OPEN_NOTAS_STATUS_VOCABULARY: Readonly<Record<OpenNotasStatus, StatusKind>> = Object.freeze({
  pending: 'processing',
  processing: 'processing',
  authorized: 'authorized',
  rejected: 'rejected',
  error: 'uncertain',
  cancelled: 'cancelled',
});

/** `tipo` do erro normalizado da SEFIN (`app/nfse/errors.py`, `TipoErroFiscal`), no corpo do 502. */
export const OPEN_NOTAS_SEFIN_ERROR_TYPES = ['validacao_local', 'rejeicao', 'autenticacao', 'indisponivel', 'ambiguo', 'resposta_invalida'] as const;

/** Motivos de cancelamento do leiaute (`TSCodJustCanc`): 1 erro na emissão, 2 serviço não prestado, 9 outros. */
export const NFSE_CANCEL_REASON_CODES = ['1', '2', '9'] as const;
export type NfseCancelReasonCode = (typeof NFSE_CANCEL_REASON_CODES)[number];

const MAX_REJECTION_TEXT = 500;
const MAX_CODE_TEXT = 60;

// ---------------------------------------------------------------------------------------------
// Chave de acesso da NFS-e Nacional (XSD v1.02, TSChaveNFSe; formação em TSIdNFSe)
// ---------------------------------------------------------------------------------------------

/** `[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]` — 50 posições. */
const NFSE_ACCESS_KEY_PATTERN = /^[0-9]{9}[0-9A-Z]{14}[0-9]{22}[0-9A-Z]{4}[0-9]$/u;

export interface ParsedNfseAccessKey {
  key: string;
  municipalityIbge: string;
  /** Ambiente gerador da NFS-e (não é o tpAmb). */
  generatorEnvironment: string;
  federalIdType: string;
  /** CNPJ (14) ou CPF completado com zeros à esquerda. */
  federalId: string;
  /** Número da NFS-e sem zeros à esquerda. */
  number: string;
  yearMonth: string;
  dpsSeries: string;
}

/**
 * Lê a chave pela regra de formação do XSD: Cód.Mun.(7) + Amb.Ger.(1) + Tipo de Inscrição (1) +
 * Inscrição Federal (14) + Nº NFS-e (13) + AnoMês (4) + Série DPS (5) + código aleatório (4) + DV (1).
 * O DV NÃO é conferido: o XSD só diz "módulo 11, com o alfanumérico pela representação numérica", sem o
 * algoritmo em texto oficial baixado (pendência registrada no relatório da D3). Formato inválido → `null`.
 */
export function parseNfseAccessKey(value: unknown): ParsedNfseAccessKey | null {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (!NFSE_ACCESS_KEY_PATTERN.test(key)) return null;
  const number = key.slice(23, 36).replace(/^0+/u, '');
  if (number.length === 0) return null;
  return {
    key,
    municipalityIbge: key.slice(0, 7),
    generatorEnvironment: key.slice(7, 8),
    federalIdType: key.slice(8, 9),
    federalId: key.slice(9, 23),
    number,
    yearMonth: key.slice(36, 40),
    dpsSeries: key.slice(40, 45),
  };
}

// ---------------------------------------------------------------------------------------------
// Pedido de emissão (DZ23 → EmissaoIn)
// ---------------------------------------------------------------------------------------------

const competenceSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/u, 'competência no formato AAAA-MM');

/**
 * Documento da NFS-e Nacional como o DZ23 monta no servidor (D4). Centavos inteiros; competência
 * sempre explícita (o `open_notas_br` usaria "o mês corrente" do relógio dele se faltasse — proibido
 * pelo bi-temporal); município de incidência sempre explícito (o tenant pode ter mais de um).
 */
export const openNotasNfseDocumentSchema = z.object({
  serviceAmountCents: z.number().int().positive(),
  description: z.string().trim().min(1).max(2000),
  competence: competenceSchema,
  municipalityIbge: z.string().regex(/^\d{7}$/u, 'código IBGE de 7 dígitos'),
  taker: z.object({
    document: z.string().trim().min(1).max(20).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    email: z.string().trim().email().optional(),
  }).strict().optional(),
  externalReference: z.string().trim().min(1).max(255).optional(),
}).strict();

export type OpenNotasNfseDocument = z.infer<typeof openNotasNfseDocumentSchema>;

/** Corpo do `POST /v1/emissoes` (esquema `EmissaoIn`, `extra="forbid"`: campo a mais é recusado). */
export interface OpenNotasEmissionBody {
  valor: string;
  descricao: string;
  competencia: string;
  municipio_ibge: string;
  origem: 'dz23';
  ambiente: 'homologacao' | 'producao';
  tomador_documento?: string;
  tomador_nome?: string;
  tomador_email?: string;
  referencia_externa?: string;
}

export class OpenNotasDocumentError extends Error {
  readonly issues: string[];
  constructor(issues: string[]) {
    super(`Documento da NFS-e Nacional inválido: ${issues.join('; ')}`);
    this.name = 'OpenNotasDocumentError';
    this.issues = issues;
  }
}

/** O `open_notas_br` só conhece homologação e produção; a simulação fala com o simulador como homologação. */
export function openNotasEnvironment(environment: FiscalEnvironment): 'homologacao' | 'producao' {
  return environment === 'producao' ? 'producao' : 'homologacao';
}

export function toOpenNotasEmission(document: ProviderDocument, environment: FiscalEnvironment): OpenNotasEmissionBody {
  const parsed = openNotasNfseDocumentSchema.safeParse(document);
  if (!parsed.success) {
    throw new OpenNotasDocumentError(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'documento'}: ${issue.message}`));
  }
  const doc = parsed.data;
  const body: OpenNotasEmissionBody = {
    valor: centsToDecimalString(assertSafeCents(doc.serviceAmountCents, 'serviceAmountCents')),
    descricao: doc.description,
    competencia: doc.competence,
    municipio_ibge: doc.municipalityIbge,
    origem: 'dz23',
    ambiente: openNotasEnvironment(environment),
  };
  if (doc.taker?.document !== undefined) body.tomador_documento = doc.taker.document.replace(/[.\-/\s]/gu, '').toUpperCase();
  if (doc.taker?.name !== undefined) body.tomador_nome = doc.taker.name;
  if (doc.taker?.email !== undefined) body.tomador_email = doc.taker.email;
  if (doc.externalReference !== undefined) body.referencia_externa = doc.externalReference;
  return body;
}

/** Corpo do `POST /v1/emissoes/{id}/cancelamento` (`c_motivo` 1/2/9; `x_motivo` 15–255, `TSMotivo`). */
export function toOpenNotasCancellation(justification: string, reason: NfseCancelReasonCode = '9'): { c_motivo: NfseCancelReasonCode; x_motivo: string } {
  const text = typeof justification === 'string' ? justification.trim() : '';
  if (text.length < 15 || text.length > 255) {
    throw new OpenNotasDocumentError(['justificativa do cancelamento: de 15 a 255 caracteres (leiaute da NFS-e Nacional)']);
  }
  if (!(NFSE_CANCEL_REASON_CODES as readonly string[]).includes(reason)) {
    throw new OpenNotasDocumentError(['motivo do cancelamento: 1, 2 ou 9']);
  }
  return { c_motivo: reason, x_motivo: text };
}

// ---------------------------------------------------------------------------------------------
// Resposta (EmissaoOut / EmissaoDetalheOut / erro da SEFIN) → estado canônico
// ---------------------------------------------------------------------------------------------

export type OpenNotasMapped = Pick<ProviderOutcome, 'status' | 'rejection' | 'accessKey' | 'number' | 'verificationCode' | 'authorizedAt'> & {
  /** Id da fatura no `open_notas_br` (necessário para consultar, cancelar e baixar). */
  invoiceId?: string;
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function limit(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function invoiceIdFrom(raw: Record<string, unknown>): string | undefined {
  const id = text(raw.invoice_id);
  return id !== undefined && UUID_PATTERN.test(id) ? id.toLowerCase() : undefined;
}

/** "[E0312] descrição — complemento" → código E0312 (prefixo do `MensagemSefin.texto()`). */
function codeFromText(value: string): string | undefined {
  return /^\[([A-Za-z0-9_.-]{1,20})\]/u.exec(value)?.[1];
}

function rejectionFromInvoice(raw: Record<string, unknown>, fallbackCode: string): ProviderRejection {
  const message = text(raw.erro) ?? 'O provedor recusou a NFS-e sem informar o motivo.';
  return { code: limit(codeFromText(message) ?? fallbackCode, MAX_CODE_TEXT), message: limit(message, MAX_REJECTION_TEXT) };
}

/** Rejeição a partir do corpo do 502 (`ErroSefin.as_dict()` achatado no problem+json). */
export function rejectionFromSefinError(raw: Record<string, unknown>): ProviderRejection {
  const messages = Array.isArray(raw.mensagens) ? raw.mensagens.map(record).filter((item) => item !== undefined) : [];
  const first = messages[0];
  const code = text(first?.codigo) ?? text(raw.tipo) ?? 'rejeicao';
  const parts = [text(first?.descricao), text(first?.complemento)].filter((part): part is string => part !== undefined);
  const message = parts.length > 0 ? parts.join(' — ') : text(raw.resumo) ?? text(raw.detail) ?? 'A SEFIN Nacional recusou a NFS-e sem informar o motivo.';
  return { code: limit(code, MAX_CODE_TEXT), message: limit(message, MAX_REJECTION_TEXT) };
}

function result(status: CanonicalFiscalStatus, extra: Omit<OpenNotasMapped, 'status'> = {}): OpenNotasMapped {
  return { status, ...extra };
}

/**
 * A chave prova a autorização? Formato oficial, CNPJ do emitente nas posições da inscrição federal,
 * documento (quando vier) com a mesma chave e no ambiente da nota (homologação para simulação).
 */
function provenKey(raw: Record<string, unknown>, environment: FiscalEnvironment, emitterCnpj: string): ParsedNfseAccessKey | null {
  const parsed = parseNfseAccessKey(raw.chave);
  if (!parsed) return null;
  const emitter = normalizeCnpj(emitterCnpj);
  if (!emitter || parsed.federalId !== emitter) return null;
  const document = record(raw.documento);
  if (document) {
    const documentKey = text(document.chave);
    if (documentKey !== undefined && documentKey !== parsed.key) return null;
    const documentEnvironment = text(document.ambiente);
    if (documentEnvironment !== undefined && documentEnvironment !== openNotasEnvironment(environment)) return null;
    const documentType = text(document.tipo_documento);
    if (documentType !== undefined && documentType.toLowerCase() !== 'nfse') return null;
  }
  return parsed;
}

/**
 * Estado canônico de uma resposta 2xx do `open_notas_br` (emissão, consulta, reconciliação ou
 * cancelamento). Nunca lança; na dúvida, `situacao_incerta`.
 */
export function mapOpenNotasStatus(
  raw: Record<string, unknown>,
  httpStatus: number,
  environment: FiscalEnvironment,
  emitterCnpj: string,
): OpenNotasMapped {
  const body = record(raw) ?? {};
  const invoiceId = invoiceIdFrom(body);
  const withId = invoiceId === undefined ? {} : { invoiceId };
  if (!Number.isInteger(httpStatus) || httpStatus < 200 || httpStatus >= 300) return result('situacao_incerta', withId);

  const providerStatus = text(body.status);
  if (providerStatus === undefined || !Object.hasOwn(OPEN_NOTAS_STATUS_VOCABULARY, providerStatus)) {
    return result('situacao_incerta', withId);
  }

  switch (OPEN_NOTAS_STATUS_VOCABULARY[providerStatus as OpenNotasStatus]) {
    case 'processing':
      return result('processando', withId);
    case 'uncertain':
      return result('situacao_incerta', withId);
    case 'rejected':
      return result('rejeitada', { ...withId, rejection: rejectionFromInvoice(body, providerStatus) });
    case 'authorized': {
      const key = provenKey(body, environment, emitterCnpj);
      if (!key) return result('situacao_incerta', withId);
      const document = record(body.documento);
      const issuedAt = text(document?.emitido_em);
      return result('autorizada', {
        ...withId,
        accessKey: key.key,
        number: key.number,
        // NFS-e Nacional: a verificação pública é pela chave de acesso (NT 008 §2.1.1; QR do DANFSe).
        verificationCode: key.key,
        ...(issuedAt !== undefined ? { authorizedAt: issuedAt } : {}),
      });
    }
    case 'cancelled': {
      // A fatura só vira `cancelled` depois que a SEFIN registra o evento 101101
      // (`app/nfse/cancelamento.py`). A chave tem de ser a da nota do emitente.
      const key = provenKey(body, environment, emitterCnpj);
      return key ? result('cancelada', { ...withId, accessKey: key.key, number: key.number, verificationCode: key.key }) : result('situacao_incerta', withId);
    }
  }
}

/**
 * FIX-O2: a chave de API do `open_notas_br` é do tenant; o tenant não expõe CNPJ em `/v1/me` (TenantOut 0.7.0), mas
 * o certificado A1 sim (`CertificadoOut.cnpj`). Raiz do CNPJ (8 primeiras posições, regra 213 do MOC 7.0 Anexo I)
 * dos certificados ATIVOS da chave × a da empresa: `same` (todos batem), `other` (algum é de outra raiz),
 * `none` (sem certificado ativo legível).
 */
export function certificateCnpjMatch(raw: unknown, emitterCnpj: string): 'same' | 'other' | 'none' {
  const emitter = normalizeCnpj(emitterCnpj);
  if (!emitter || !Array.isArray(raw)) return 'none';
  const roots = raw
    .map((item) => record(item))
    .filter((item): item is Record<string, unknown> => item !== undefined && item.ativo === true)
    .map((item) => normalizeCnpj(text(item.cnpj) ?? ''))
    .filter((cnpj): cnpj is string => typeof cnpj === 'string' && cnpj.length === 14)
    .map((cnpj) => cnpj.slice(0, 8));
  if (roots.length === 0) return 'none';
  return roots.every((root) => root === emitter.slice(0, 8)) ? 'same' : 'other';
}

/**
 * Estado canônico do 502 da emissão (`ErroSefin`): `rejeicao` → rejeitada; `ambiguo` e
 * `resposta_invalida` (a SEFIN pode ter gerado a nota) → incerta; `indisponivel`, `autenticacao` e
 * `validacao_local` (não processado pela SEFIN) → erro_envio. Tipo desconhecido → incerta.
 */
export function mapOpenNotasSefinError(raw: Record<string, unknown>): Pick<ProviderOutcome, 'status' | 'rejection'> {
  const body = record(raw) ?? {};
  const type = text(body.tipo);
  if (body.pode_ter_sido_processada === true) return { status: 'situacao_incerta' };
  switch (type) {
    case 'rejeicao':
      return { status: 'rejeitada', rejection: rejectionFromSefinError(body) };
    case 'indisponivel':
    case 'autenticacao':
    case 'validacao_local':
      return { status: 'erro_envio', rejection: rejectionFromSefinError(body) };
    default:
      return { status: 'situacao_incerta' };
  }
}

/** Texto do `detail` do problem+json (string) para mensagem ao usuário, sem eco de corpo grande. */
export function problemDetail(raw: Record<string, unknown>): string | undefined {
  const detail = raw.detail;
  if (typeof detail === 'string') return limit(detail.trim(), MAX_REJECTION_TEXT) || undefined;
  return undefined;
}

const SECRET_KEY_PATTERN = /authorization|token|api.?key|senha|password|certificado|private.?key|secret|xml_assinado/iu;

/** Corpo do provedor sem segredo e sem XML grande (o XML autorizado é baixado à parte). */
export function sanitizeOpenNotasPayload(value: unknown, depth = 0): Record<string, unknown> {
  const clean = (item: unknown, level: number): unknown => {
    if (level > 6) return '[truncado]';
    if (typeof item === 'string') return item.length > 4096 ? `${item.slice(0, 4096)}…` : item;
    if (typeof item === 'number' || typeof item === 'boolean' || item === null) return item;
    if (Array.isArray(item)) return item.slice(0, 100).map((entry) => clean(entry, level + 1));
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>)
        .filter(([key]) => !SECRET_KEY_PATTERN.test(key) && key !== 'xml_autorizado')
        .slice(0, 100)
        .map(([key, entry]) => [key, clean(entry, level + 1)]));
    }
    return undefined;
  };
  const cleaned = clean(value, depth);
  return record(cleaned) ?? { resultado: cleaned ?? null };
}
