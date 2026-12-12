/**
 * F4-G1 (REQ-F4-015, REQ-F4-080; adendo DEC-69): arquivo fiscal imutável guardado pelo próprio DZ23 — XML autorizado,
 * XML de cada evento, XML recebido (F1) e a representação em PDF (DANFE, DANFCE, DANFSe, DACTE, DAMDFE, DACE,
 * DANFE-COM, DANFGas). Tipos, portas e erros do módulo.
 *
 * - Só-inserção: a linha em `public.fiscal_document_files` e o objeto no armazenamento nunca mudam nem são apagados
 *   (o banco recusa UPDATE/DELETE/TRUNCATE até para o dono).
 * - Guarda: classe `nota_fiscal` da matriz de guarda (migração 20261203001800). O prazo vem da política vigente; enquanto
 *   ela estiver "a validar" (PEND-07/PEND-32) ou com destino "a definir", o arquivo NUNCA expira (`purgeableFrom: null`).
 * - Nada de XML em log, erro ou trilha: só ids, códigos, tamanho e sha256.
 */

import type { DocumentKind, FiscalEnvironment, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalOriginKind, FiscalScope } from '../issuance/fiscal-document.types.js';

/** FIX-DS-B (item 3): `xml_inutilizacao` = XML da inutilização de numeração homologada (sem nota; liga-se à inutilização). */
export const FISCAL_FILE_KINDS = ['xml_autorizado', 'xml_evento', 'xml_recebido', 'xml_inutilizacao', 'pdf'] as const;
export type FiscalFileKind = (typeof FISCAL_FILE_KINDS)[number];

/**
 * F4-FIX-O7 (item 1): eventos da linha do tempo cujo XML a rotina `arquivo-fiscal-pendente` repesca → nome do evento no
 * emissor (`downloadXml`). Cancelamento e CC-e já vinham da G1/E2 (registrado ou sucesso); os demais (MDF-e: encerramento,
 * condutor, DF-e, pagamento; CT-e: comprovante de entrega, desacordo, GTV) só registrados COM protocolo. Evento novo com XML
 * entra aqui (o teste `fiscal-fix-o7-guarda-eventos.test.ts` confere a lista contra os eventos que o DZ23 registra).
 */
export const ARCHIVED_EVENT_KINDS: Readonly<Record<string, string>> = Object.freeze({
  cancelamento: 'cancelamento',
  cce: 'carta_correcao',
  encerramento: 'encerramento',
  inclusao_condutor: 'inclusao_condutor',
  inclusao_dfe: 'inclusao_dfe',
  pagamento_operacao: 'pagamento_operacao',
  comprovante_entrega: 'comprovante_entrega',
  cancelamento_comprovante_entrega: 'cancelamento_comprovante_entrega',
  desacordo: 'desacordo',
  cancelamento_desacordo: 'cancelamento_desacordo',
  informacoes_gtv: 'informacoes_gtv',
});

/** Eventos de antes da F4-FIX-O7 (aceitos registrados ou `sucesso`, sem exigir o protocolo na linha). */
export const LEGACY_ARCHIVED_EVENT_KINDS: readonly string[] = Object.freeze(['cancelamento', 'cce']);

/** nSeqEvento da prova do emissor (1 a 1000), para gravar com o evento; `null` sem ele. */
export function providerEventSequence(outcome: { sequence?: number }): number | null {
  const sequence = outcome.sequence;
  return typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 1 && sequence <= 1000 ? sequence : null;
}

/** Representação gráfica por modelo (adendo DEC-69, G1). */
export const FISCAL_PDF_KINDS = ['danfe', 'danfce', 'danfse', 'dacte', 'damdfe', 'dace', 'danfe_com', 'danfgas'] as const;
export type FiscalPdfKind = (typeof FISCAL_PDF_KINDS)[number];

/** O MESMO mapa que o gatilho do banco usa (`f4_fiscal_file_stamp`; o teste estático compara). */
export const PDF_KIND_BY_TYPE: Readonly<Record<DocumentKind, FiscalPdfKind>> = Object.freeze({
  nfe: 'danfe',
  nfce: 'danfce',
  nfse: 'danfse',
  nfse_nacional: 'danfse',
  cte: 'dacte',
  cteos: 'dacte',
  cte_simplificado: 'dacte',
  mdfe: 'damdfe',
  dce: 'dace',
  nfcom: 'danfe_com',
  nfgas: 'danfgas',
});

export const FISCAL_RETENTION_CLASS = 'nota_fiscal' as const;
export const MAX_FISCAL_XML_BYTES = 1024 * 1024;
export const MAX_FISCAL_PDF_BYTES = 10 * 1024 * 1024;
export const DEFAULT_DOWNLOAD_TTL_SECONDS = 300;
export const MAX_DOWNLOAD_TTL_SECONDS = 900;

/** Metadados do arquivo guardado (o que a API mostra). O caminho do objeto nunca sai do servidor. */
export interface FiscalFile {
  id: string;
  documentId: string | null;
  receivedId: string | null;
  eventId: string | null;
  kind: FiscalFileKind;
  pdfKind: FiscalPdfKind | null;
  sha256: string;
  sizeBytes: number;
  contentType: 'application/xml' | 'application/pdf';
  source: FiscalProviderId;
  environment: FiscalEnvironment;
  establishmentId: string;
  /** AAAA-MM da data do fato da nota (pasta do objeto e exportação por competência, G2). */
  competence: string;
  accessKey: string | null;
  /** Operação de origem da nota (venda, contrato, PDV, manual…). */
  origin: { kind: FiscalOriginKind; id: string } | null;
  retentionClass: typeof FISCAL_RETENTION_CLASS;
  retentionPolicyVersion: number;
  createdBy: string;
  createdAt: string;
}

export interface FiscalFileRow extends FiscalFile {
  tenantId: string;
  companyId: string;
  /** FIX-DS-B (item 3): a inutilização do XML `xml_inutilizacao` (fica fora da visão da API). */
  numberVoidId?: string | null;
  objectKey: string;
  /** Dono da operação de origem ("só os seus"); null em arquivo recebido. */
  originOwnerId: string | null;
}

/** O que o arquivo precisa saber da nota (lido no servidor, pela RLS da empresa). */
export interface FiscalArchiveDocument {
  id: string;
  type: DocumentKind;
  status: string;
  environment: FiscalEnvironment;
  providerId: FiscalProviderId;
  establishmentId: string;
  reference: string;
  accessKey: string | null;
  number: string | null;
  verificationCode: string | null;
  protocol: string | null;
  factDate: string;
  authorizedAt: string | null;
  updatedAt: string;
  origin: { kind: FiscalOriginKind; id: string };
  originOwnerId: string;
}

export interface FiscalArchiveEventRef {
  id: string;
  documentId: string;
  kind: string;
  sequence: number;
  result: string;
}

/** Política vigente da classe `nota_fiscal` (`public.privacy_retention_policies`). */
export interface FiscalRetentionPolicy {
  version: number;
  aValidar: boolean;
  rule: 'fim_do_ano' | 'dias' | 'meses' | 'maior_ligado';
  amount: number | null;
  afterPeriod: string;
}

export interface FiscalArchiveAuditEvent {
  action: string;
  /** F4-F1: `fiscal_received` no XML de nota recebida; FIX-DS-B: `fiscal_number_void` no XML da inutilização. */
  resource: 'fiscal_document' | 'fiscal_received' | 'fiscal_number_void';
  recordId: string;
  summary: string;
  after?: Record<string, unknown>;
}

/** Quem age. `ownOnly` = perfil com "só os seus" em `fiscal` (a rota decide; o serviço falha fechado). */
export interface FiscalArchiveContext extends FiscalScope {
  actorId: string;
  actorKind: 'pessoa' | 'sistema';
  requestId?: string;
  ownOnly: boolean;
  /** Trilha na MESMA transação (`fiscal.file.*`). */
  audit(event: FiscalArchiveAuditEvent, tx: unknown): Promise<void>;
}

export interface FiscalFileStoreInput {
  documentId?: string;
  receivedId?: string;
  /** FIX-DS-B (item 3): inutilização homologada do XML `xml_inutilizacao`. */
  numberVoidId?: string;
  kind: FiscalFileKind;
  eventId?: string;
  body: Uint8Array;
  source: FiscalProviderId;
}

export interface FiscalFileStoreResult {
  fileId: string;
  sha256: string;
  replay: boolean;
}

/**
 * F4-F1: o que o arquivo precisa saber da nota RECEBIDA (lido no servidor, pela RLS da empresa). O banco carimba de novo
 * pelo recebido (`f4_fiscal_received_file_stamp`, migração 20261210000750).
 */
export interface FiscalArchiveReceived {
  id: string;
  model: 'nfe' | 'cte' | 'nfse_nacional';
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  establishmentId: string;
  accessKey: string;
  issuerCnpj: string;
  /** AAAA-MM da emissão (ou da primeira captura) no fuso de São Paulo. */
  competence: string;
}

/** F4-F1: porta dos documentos recebidos. Sem ela, guardar `xml_recebido` responde 409 (FISCAL_RECEIVED_ARCHIVE_NOT_READY). */
export interface FiscalReceivedArchivePort<Tx = unknown> {
  findReceived(tx: Tx, scope: FiscalScope, receivedId: string): Promise<FiscalArchiveReceived | null>;
  findStoredReceived(tx: Tx, scope: FiscalScope, key: { receivedId: string; sha256: string }): Promise<FiscalFileRow | null>;
}

/** O pedaço do armazenamento (S3/MinIO, `StorageService`) que o arquivo usa: gravar e assinar o download. */
export interface FiscalArchiveStorage {
  putObject(input: { key: string; body: Uint8Array | Buffer; contentType?: string }): Promise<void>;
  createSignedDownloadUrl(input: { key: string; ttlSeconds: number; contentType?: string; contentDisposition?: string }): Promise<string>;
}

/* ------------------------------------------------------------------------------------------------
 * Erros (código estável + mensagem com a próxima ação; nunca o conteúdo do arquivo)
 * ---------------------------------------------------------------------------------------------- */

const ERRORS = {
  FISCAL_XML_MISMATCH: { status: 422, message: 'O XML não confere com a nota (chave, emitente, protocolo, situação, ambiente ou simulador). Nada foi guardado.' },
  FISCAL_XML_UNSAFE: { status: 422, message: 'O XML traz DOCTYPE, entidade ou instrução de processamento, o que um XML fiscal não tem. Nada foi lido nem guardado.' },
  FISCAL_XML_INVALID: { status: 422, message: 'O arquivo não é um XML válido em UTF-8 de até 1 MiB. Nada foi guardado.' },
  FISCAL_PDF_INVALID: { status: 422, message: 'O arquivo não é um PDF de até 10 MiB. Nada foi guardado.' },
  FISCAL_DOCUMENT_NOT_FOUND: { status: 404, message: 'Nota fiscal não encontrada nesta empresa. Confira a lista de notas.' },
  FISCAL_FILE_NOT_FOUND: { status: 404, message: 'Arquivo fiscal não encontrado nesta empresa. Abra a nota e confira os arquivos guardados.' },
  FISCAL_FILE_NOT_ALLOWED: {
    status: 409,
    message: 'Este arquivo não cabe nesta nota agora (XML autorizado e PDF só de nota autorizada; XML de evento só com um evento desta nota). Nada foi guardado.',
  },
  FISCAL_RECEIVED_ARCHIVE_NOT_READY: {
    status: 409,
    message: 'A guarda do XML de nota recebida é ligada com os documentos recebidos (F1). Nada foi guardado.',
  },
  FISCAL_ARCHIVE_STORAGE_UNAVAILABLE: { status: 503, message: 'O armazenamento de arquivos não respondeu. Nada foi registrado; o DZ23 tenta de novo.' },
  FISCAL_ARCHIVE_PROVIDER_UNAVAILABLE: { status: 503, message: 'O emissor fiscal não entregou o arquivo agora. O DZ23 tenta de novo automaticamente.' },
  FISCAL_DOWNLOAD_TTL_INVALID: { status: 400, message: `O prazo do link de download vai de 1 a ${MAX_DOWNLOAD_TTL_SECONDS} segundos.` },
} as const;

export type FiscalArchiveErrorCode = keyof typeof ERRORS;
export const FISCAL_ARCHIVE_ERROR_CODES = Object.keys(ERRORS) as FiscalArchiveErrorCode[];

export function fiscalArchiveErrorStatus(code: FiscalArchiveErrorCode): number {
  return ERRORS[code].status;
}

export class FiscalArchiveError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: FiscalArchiveErrorCode, readonly details?: Record<string, unknown>, message?: string) {
    super(message ?? ERRORS[code].message);
    this.name = 'FiscalArchiveError';
    this.statusCode = ERRORS[code].status;
  }
}

/** FIX-DS-B (item 3): o que o arquivo precisa saber da inutilização (lido no servidor, pela RLS da empresa). */
export interface FiscalArchiveNumberVoid {
  id: string;
  model: '55' | '65';
  series: string;
  from: number;
  to: number;
  state: string;
  protocol: string | null;
  providerId: FiscalProviderId;
  environment: FiscalEnvironment;
  establishmentId: string;
  registeredAt: string | null;
  /** Fuso do estabelecimento (a competência do XML é o mês do registro nesse fuso, como o gatilho do banco). */
  timeZone: string;
}