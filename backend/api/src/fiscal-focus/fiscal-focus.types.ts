export const fiscalDocumentTypes = ['nfe', 'nfce', 'nfse', 'cte', 'mdfe'] as const;
export type FiscalDocumentType = (typeof fiscalDocumentTypes)[number];
// Fiscal só pela Focus NFe (D4).
export const fiscalProviderIds = ['focus_nfe'] as const;
export type FiscalProviderId = (typeof fiscalProviderIds)[number];

export interface FiscalScope {
  tenantId: string;
  companyId: string;
}

export interface FiscalActorContext extends FiscalScope {
  actorId: string;
  requestId?: string;
  businessUnitId?: string;
}

export type FiscalOperation = 'issue' | 'consult' | 'cancel' | 'certificate_upload' | 'import_received' | 'download_artifact';

export type FiscalArtifactKind = 'danfe' | 'xml';

export interface FiscalArtifact {
  body: Uint8Array;
  contentType: 'application/pdf' | 'application/xml';
  filename: string;
}

export interface FiscalProviderResult {
  httpStatus: number;
  providerStatus: string;
  payload: Record<string, unknown>;
}

export interface FiscalProviderCredential {
  apiKey: string;
  baseUrl?: string;
  companyId?: string;
  environment?: 'production' | 'homologation';
}

export interface FiscalProviderClient {
  issue(credential: FiscalProviderCredential, type: FiscalDocumentType, reference: string, payload: Record<string, unknown>): Promise<FiscalProviderResult>;
  consult(credential: FiscalProviderCredential, type: FiscalDocumentType, reference: string): Promise<FiscalProviderResult>;
  cancel(credential: FiscalProviderCredential, type: FiscalDocumentType, reference: string, justification: string): Promise<FiscalProviderResult>;
}

export interface FiscalArtifactProviderClient extends FiscalProviderClient {
  downloadArtifact(
    credential: FiscalProviderCredential,
    type: FiscalDocumentType,
    reference: string,
    kind: FiscalArtifactKind,
  ): Promise<FiscalArtifact>;
}

export interface FiscalCertificateInput {
  certificate: Uint8Array;
  password: string;
  cnpj: string;
  filename: string;
}

export interface FiscalCertificateResult {
  providerStatus: string;
  providerHttpStatus: number;
}

export interface FiscalReceivedInvoiceResult {
  providerStatus: string;
  providerHttpStatus: number;
  payload: Record<string, unknown>;
}

export interface FiscalExtendedProviderClient extends FiscalProviderClient {
  uploadCertificate(
    credential: FiscalProviderCredential,
    input: FiscalCertificateInput,
  ): Promise<FiscalCertificateResult>;
  getReceivedInvoice?(
    credential: FiscalProviderCredential,
    accessKey: string,
    cnpj: string,
  ): Promise<FiscalReceivedInvoiceResult>;
}

export interface FiscalDocumentRecord extends FiscalScope {
  id: string;
  providerId: FiscalProviderId;
  type: FiscalDocumentType;
  reference: string;
  issueIdempotencyKeyHash: string;
  issueRequestHash: string;
  providerStatus: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  cancelIdempotencyKeyHash?: string;
  cancelRequestHash?: string;
  cancelledAt?: Date;
  /** FIX-O9 (item 9): 1 = nota do sistema anterior (caminho antigo), 2 = nota do caminho novo. Ausente = 1 (memória). */
  modelVersion?: 1 | 2;
}

/**
 * F4 onda 0: `ownOnly` = perfil com "só os seus" em `fiscal`; só notas com `createdBy` = ator. FIX-O16 (I-2): o caminho
 * antigo só vê notas do sistema anterior, e nelas o dono da origem gravado pela F4 é o próprio `created_by`
 * (migração 20261210000550: `origin_owner_id := created_by` na nota antiga) — a mesma regra do "só os seus" da v2.
 */
export interface FiscalOwnershipScope {
  ownOnly?: boolean;
}

export interface FiscalDocumentListFilter {
  /** Só as notas emitidas por esta pessoa. */
  createdBy?: string;
  /** FIX-O9 (item 9): página seguinte — só as criadas antes deste ponto (criação, id), na ordem da lista. */
  before?: { createdAt: Date; id: string };
}

export interface FiscalDocumentView {
  id: string;
  providerId: FiscalProviderId;
  type: FiscalDocumentType;
  reference: string;
  status: string;
  providerHttpStatus: number;
  providerResponse: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  cancelledAt?: string;
}

export interface FiscalAuditEvent extends FiscalActorContext {
  documentId?: string;
  providerId: FiscalProviderId;
  type: FiscalDocumentType;
  reference: string;
  operation: FiscalOperation;
  outcome: 'success' | 'failure';
  providerHttpStatus?: number;
  errorCode?: string;
  occurredAt: Date;
}

/**
 * F4-L1 / FIX-O16 (I-2): o repositório do caminho antigo só LÊ as notas do sistema anterior (`model_version = 1` em toda
 * leitura; nota nova não existe aqui). Não grava nota (a reconsulta antiga saiu: 410) — só insere a trilha de auditoria do
 * download. O banco também recusa inserir pelo caminho antigo (migração 20261210001430).
 */
export interface FiscalDocumentRepository {
  findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null>;
  /** `createdBy` filtra no próprio banco (antes do limite): "só os seus" nunca perde notas pela janela. FIX-O1. */
  list(scope: FiscalScope, limit: number, filter?: FiscalDocumentListFilter): Promise<FiscalDocumentRecord[]>;
  recordAudit(event: FiscalAuditEvent): Promise<void>;
}
