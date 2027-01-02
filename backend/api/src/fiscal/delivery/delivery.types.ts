/**
 * F4-G2 (REQ-F4-016): envio da nota autorizada ao cliente e ao contador e exportação em lote por competência.
 *
 * - Envio por LINK curto (nunca anexo): o e-mail leva links do DZ23 (`/api/public/fiscal/files?t=<token>`, assinados, com prazo)
 *   para o XML e o PDF já guardados pela G1; cada abertura gera uma URL de armazenamento de 60 s. O canal é o MESMO da régua
 *   de cobrança da F3 (`MessageChannel` de e-mail pela conexão da empresa; simulador na porta 4660).
 * - Por ação da pessoa (`fiscal` editar). Envio automático só se o dono ligar (`fiscal_setup` aprovar; padrão DESLIGADO) e só de
 *   nota em produção autorizada depois de ligar.
 * - Cada envio é uma linha só-inserção em `public.fiscal_deliveries` (quem, quando, para quem — e-mail MASCARADO e hash —,
 *   resultado). Reenvio idempotente por (nota, destinatário, chave). Nada de conteúdo, e-mail em claro, log ou trilha.
 * - Nota sem valor fiscal (simulação/homologação) nunca vai como válida: o cliente recebe a faixa "SIMULAÇÃO — sem valor
 *   fiscal"; o contador não recebe (409).
 * - Exportação: `fiscal_batch_exports` (fila) → worker gera o ZIP (XML emitidos, eventos e recebidos + manifesto.csv),
 *   guarda no armazenamento e entrega link curto com prazo.
 */

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';

export const FISCAL_DELIVERY_KINDS = ['cliente', 'contador'] as const;
export type FiscalDeliveryKind = (typeof FISCAL_DELIVERY_KINDS)[number];

export const FISCAL_DELIVERY_OUTCOMES = ['enviado', 'recusado', 'incerto', 'nao_enviado'] as const;
export type FiscalDeliveryOutcome = (typeof FISCAL_DELIVERY_OUTCOMES)[number];

export const FISCAL_DELIVERY_TRIGGERS = ['manual', 'automatico'] as const;
export type FiscalDeliveryTrigger = (typeof FISCAL_DELIVERY_TRIGGERS)[number];

export const FISCAL_EXPORT_STATUSES = ['pendente', 'gerando', 'pronta', 'falhou'] as const;
export type FiscalExportStatus = (typeof FISCAL_EXPORT_STATUSES)[number];

/** Prazo dos links do e-mail (o dono não escolhe; curto de propósito). */
export const DELIVERY_LINK_TTL_HOURS = 72;
/** URL de armazenamento gerada a cada abertura do link. */
export const DELIVERY_OPEN_TTL_SECONDS = 60;
/** O envio automático espera o PDF por até 15 min depois de autorizar; passado o prazo, manda só o XML. */
export const AUTO_SEND_PDF_GRACE_MS = 15 * 60_000;
export const AUTO_SENDER = 'sistema:envio-fiscal';

export const EXPORT_LINK_TTL_DAYS = 7;
export const DEFAULT_EXPORT_DOWNLOAD_TTL_SECONDS = 300;
export const MAX_EXPORT_DOWNLOAD_TTL_SECONDS = 900;
export const MAX_EXPORT_FILES = 20_000;
export const MAX_EXPORT_BYTES = 256 * 1024 * 1024;
export const MAX_EXPORT_ATTEMPTS = 3;
/** Uma exportação "gerando" há mais que isto é de um worker que caiu: outra rodada assume. */
export const EXPORT_LEASE_MS = 15 * 60_000;

export interface FiscalDeliverySettings {
  establishmentId: string;
  autoSendCustomer: boolean;
  autoSendAccountant: boolean;
  accountantEmail: string | null;
  /** Desde quando cada envio automático está ligado: só nota autorizada DEPOIS disso é enviada (nunca o histórico). */
  autoCustomerSince: string | null;
  autoAccountantSince: string | null;
  /** O mais antigo dos dois (só leitura/tela). */
  autoSince: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

export interface FiscalDeliverySettingsInput {
  autoSendCustomer: boolean;
  autoSendAccountant: boolean;
  accountantEmail: string | null;
}

/** Registro de envio (sem conteúdo e sem e-mail em claro). */
export interface FiscalDelivery {
  id: string;
  documentId: string;
  establishmentId: string;
  recipientKind: FiscalDeliveryKind;
  /** E-mail mascarado (`m***@dominio`); o endereço em claro nunca é guardado. */
  recipient: string;
  trigger: FiscalDeliveryTrigger;
  outcome: FiscalDeliveryOutcome;
  errorCode: string | null;
  channelProvider: string | null;
  environment: FiscalEnvironment;
  legallyValid: boolean;
  xmlFileId: string | null;
  pdfFileId: string | null;
  linkExpiresAt: string | null;
  requestedBy: string;
  createdAt: string;
}

export interface FiscalDeliveryRow extends FiscalDelivery {
  tenantId: string;
  companyId: string;
  idempotencyKey: string;
  recipientHash: string;
  providerMessageId: string | null;
}

/** O que o envio precisa saber da nota (lido no servidor, pela RLS da empresa). */
export interface FiscalDeliveryDocument {
  id: string;
  type: string;
  status: string;
  environment: FiscalEnvironment;
  establishmentId: string;
  number: string | null;
  series: string | null;
  accessKey: string | null;
  documentCents: number;
  authorizedAt: string | null;
  recipientPartyId: string | null;
  originOwnerId: string;
}

export interface FiscalDeliveryFiles {
  xml: { id: string; objectKey: string } | null;
  pdf: { id: string; objectKey: string } | null;
}

export interface FiscalDeliveryEstablishment {
  name: string;
  cnpj: string;
  /** Fuso do estabelecimento: o mês de exportação começa no relógio dele. */
  timeZone: string;
}

/** Nota que a rotina automática deve enviar. */
export interface FiscalAutoCandidate {
  document: FiscalDeliveryDocument;
  kind: FiscalDeliveryKind;
}

export interface FiscalDeliveryAuditEvent {
  action: string;
  resource: 'fiscal_document' | 'fiscal_delivery_settings' | 'fiscal_batch_export';
  recordId: string;
  summary: string;
  after?: Record<string, unknown>;
}

/** Quem age. `ownOnly` = perfil com "só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
export interface FiscalDeliveryContext extends FiscalScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  ownOnly: boolean;
  /** Trilha na MESMA transação (`fiscal.delivery.*`). */
  audit(event: FiscalDeliveryAuditEvent, tx: unknown): Promise<void>;
}
export type FiscalExportContext = FiscalDeliveryContext;

export type FiscalDeliverySystemAudit = (scope: FiscalScope, event: FiscalDeliveryAuditEvent, tx: unknown) => Promise<void>;

/* ------------------------------------------------------------------------------------------------
 * Exportação
 * ---------------------------------------------------------------------------------------------- */

export interface FiscalBatchExport {
  id: string;
  establishmentId: string;
  competence: string;
  environment: FiscalEnvironment;
  /** Perfil "só os seus": a exportação só leva as notas da operação do próprio pedinte. */
  ownerScoped: boolean;
  status: FiscalExportStatus;
  fileCount: number | null;
  sizeBytes: number | null;
  sha256: string | null;
  errorCode: string | null;
  attempts: number;
  requestedBy: string;
  requestedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  expiresAt: string | null;
  /** Quando o ZIP vencido foi apagado do armazenamento (a linha fica como registro). */
  objectPurgedAt: string | null;
}

export interface FiscalBatchExportRow extends FiscalBatchExport {
  tenantId: string;
  companyId: string;
  /** Id do pedinte quando `ownerScoped`; null = visão inteira. */
  ownerScope: string | null;
  objectKey: string | null;
}

/** Arquivo que entra no pacote (metadados lidos do banco + a situação da nota). */
export interface FiscalExportFile {
  fileId: string;
  /** FIX-DS-B (item 3): `xml_inutilizacao` = XML da inutilização homologada da competência (vai para o contador). */
  kind: 'xml_autorizado' | 'xml_evento' | 'xml_recebido' | 'xml_inutilizacao';
  sha256: string;
  objectKey: string;
  accessKey: string | null;
  documentId: string | null;
  receivedId: string | null;
  eventId: string | null;
  /** Situação para o manifesto (nota: situação canônica; evento: tipo e resultado; recebido: situação do provedor). */
  status: string;
  valueCents: number | null;
}

/** F4-SRV-TELAS (B): nota da seleção e os arquivos guardados dela (XML autorizado, XML de eventos e PDF). */
export interface FiscalSelectionDocument {
  id: string;
  type: string;
  status: string;
  environment: FiscalEnvironment;
  accessKey: string | null;
  number: string | null;
  series: string | null;
  documentCents: number;
}

export interface FiscalSelectionFile {
  fileId: string;
  documentId: string;
  kind: 'xml_autorizado' | 'xml_evento' | 'pdf';
  eventId: string | null;
  sha256: string;
  sizeBytes: number;
  objectKey: string;
}

export interface FiscalSelection {
  documents: FiscalSelectionDocument[];
  files: FiscalSelectionFile[];
}

/** F4-SRV-TELAS (B): limites do ZIP da seleção (o resto vai pela exportação por competência). */
export const MAX_SELECTION_DOCUMENTS = 50;
export const MAX_SELECTION_FILES = 200;
export const MAX_SELECTION_BYTES = 25 * 1024 * 1024;
export const SELECTION_LINK_TTL_SECONDS = 300;

export interface FiscalExportQuery {
  establishmentId: string;
  competence: string;
  environment: FiscalEnvironment;
  /** Só as notas desta operação de origem (perfil "só os seus"); sem recebidos. */
  ownerScope: string | null;
  limit: number;
}

/** O pedaço do armazenamento que envio e exportação usam. */
export interface FiscalDeliveryStorage {
  putObject(input: { key: string; body: Uint8Array | Buffer; contentType?: string }): Promise<void>;
  getObject(key: string): Promise<{ body: Uint8Array }>;
  /** Só o pacote de exportação vencido (derivado) é apagado; arquivo fiscal nunca. */
  deleteObject(key: string): Promise<void>;
  createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação; nunca e-mail, link nem conteúdo)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_DELIVERY_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota fiscal não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_DELIVERY_NOT_AUTHORIZED: { status: 409, message: 'Só nota autorizada pode ser enviada. Confira a situação da nota.' },
  FISCAL_DELIVERY_FILES_MISSING: {
    status: 409,
    message: 'O XML desta nota ainda não foi guardado pelo DZ23. Ele é guardado em poucos minutos; tente de novo.',
  },
  FISCAL_DELIVERY_NO_RECIPIENT: {
    status: 422,
    message: 'O cliente desta nota não tem e-mail cadastrado. Cadastre o e-mail do cliente ou informe o destinatário.',
  },
  FISCAL_DELIVERY_RECIPIENT_INVALID: { status: 422, message: 'O e-mail do destinatário não é válido.' },
  FISCAL_DELIVERY_ACCOUNTANT_NOT_CONFIGURED: {
    status: 409,
    message: 'O e-mail do contador não está configurado neste estabelecimento. O dono configura em Configurações fiscais.',
  },
  FISCAL_DELIVERY_NOT_LEGALLY_VALID: {
    status: 409,
    message: 'Nota de simulação ou homologação não tem valor fiscal e não é enviada ao contador.',
  },
  FISCAL_DELIVERY_IDEMPOTENCY_INVALID: {
    status: 400,
    message: 'A chave de idempotência precisa ter de 16 a 128 caracteres (letras, números, ponto, dois-pontos, hífen e sublinhado).',
  },
  FISCAL_DELIVERY_IDEMPOTENCY_CONFLICT: {
    status: 409,
    message: 'Esta chave de idempotência já foi usada para outro destinatário. Use uma chave nova para um novo envio.',
  },
  FISCAL_DELIVERY_SETTINGS_INVALID: {
    status: 422,
    message: 'Para enviar ao contador automaticamente informe um e-mail válido do contador.',
  },
  FISCAL_DELIVERY_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa.' },
  FISCAL_DELIVERY_LINK_INVALID: { status: 404, message: 'Este link não é válido ou já venceu. Peça um novo envio à empresa.' },
  FISCAL_DELIVERY_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu. Tente de novo em instantes.' },
  FISCAL_EXPORT_NOT_FOUND: { status: 404, message: 'Exportação não encontrada nesta empresa. Confira a lista de exportações.' },
  FISCAL_EXPORT_NOT_READY: { status: 409, message: 'A exportação ainda não está pronta (ou falhou). Acompanhe a situação e tente de novo.' },
  FISCAL_EXPORT_EXPIRED: { status: 410, message: 'O prazo desta exportação acabou. Peça uma nova exportação da competência.' },
  FISCAL_EXPORT_COMPETENCE_INVALID: { status: 422, message: 'A competência precisa ser um mês (AAAA-MM) que já começou.' },
  FISCAL_EXPORT_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa.' },
  FISCAL_DOWNLOAD_TTL_INVALID: { status: 400, message: `O prazo do link de download vai de 1 a ${MAX_EXPORT_DOWNLOAD_TTL_SECONDS} segundos.` },
  FISCAL_EXPORT_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu. A exportação tenta de novo.' },
  FISCAL_EXPORT_INTEGRITY: { status: 500, message: 'Um arquivo guardado não confere com o sha256 registrado. A exportação foi interrompida e nada foi publicado.' },
  FISCAL_EXPORT_TOO_LARGE: { status: 413, message: 'A competência tem arquivos demais para um pacote só. Exporte por estabelecimento.' },
  FISCAL_SELECTION_NOT_FOUND: { status: 404, message: 'Uma ou mais notas da seleção não foram encontradas nesta empresa. Atualize a lista e selecione de novo.' },
  FISCAL_SELECTION_EMPTY: { status: 409, message: 'Nenhuma nota da seleção tem XML ou PDF guardado ainda. Os arquivos são guardados em poucos minutos depois da autorização.' },
  FISCAL_SELECTION_TOO_LARGE: {
    status: 413,
    message: `A seleção passa do limite de um arquivo só (${MAX_SELECTION_DOCUMENTS} notas, ${MAX_SELECTION_FILES} arquivos, ${MAX_SELECTION_BYTES / (1024 * 1024)} MB). Baixe em partes ou use a exportação por competência.`,
  },
  FISCAL_SELECTION_LINK_INVALID: { status: 404, message: 'Este link não é válido ou já venceu. Peça o download da seleção de novo.' },
  FISCAL_SELECTION_INTEGRITY: { status: 500, message: 'Um arquivo guardado não confere com o sha256 registrado. Nada foi entregue; avise o suporte.' },
  FISCAL_SELECTION_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu. Peça o download de novo em instantes.' },
} as const;

export type FiscalDeliveryErrorCode = keyof typeof ERRORS;
export const FISCAL_DELIVERY_ERROR_CODES = Object.keys(ERRORS) as FiscalDeliveryErrorCode[];

export function fiscalDeliveryErrorStatus(code: FiscalDeliveryErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalDeliveryError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalDeliveryErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalDeliveryError';
    this.statusCode = ERRORS[code].status;
  }
}
