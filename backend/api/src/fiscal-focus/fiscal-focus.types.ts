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
}

/** F4 onda 0: `ownOnly` = perfil com "só os seus" em `fiscal`; só notas com `createdBy` = ator. */
export interface FiscalOwnershipScope {
  ownOnly?: boolean;
}

export interface FiscalDocumentListFilter {
  /** Só as notas emitidas por esta pessoa. */
  createdBy?: string;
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

export interface FiscalDocumentRepository {
  findById(scope: FiscalScope, id: string): Promise<FiscalDocumentRecord | null>;
  findByReference(
    scope: FiscalScope,
    type: FiscalDocumentType,
    reference: string,
  ): Promise<FiscalDocumentRecord | null>;
  findByIssueIdempotencyKey(
    scope: FiscalScope,
    keyHash: string,
  ): Promise<FiscalDocumentRecord | null>;
  /** `createdBy` filtra no próprio banco (antes do limite): "só os seus" nunca perde notas pela janela. FIX-O1. */
  list(scope: FiscalScope, limit: number, filter?: FiscalDocumentListFilter): Promise<FiscalDocumentRecord[]>;
  insert(record: FiscalDocumentRecord): Promise<boolean>;
  /** Desfaz a reserva ainda em 'submitting' (nada foi enviado ao provedor). F0-D6c. */
  deleteSubmittingReservation(record: FiscalDocumentRecord): Promise<void>;
  claimCancellation(
    record: FiscalDocumentRecord,
    keyHash: string,
    requestHash: string,
  ): Promise<FiscalDocumentRecord | null>;
  update(record: FiscalDocumentRecord): Promise<FiscalDocumentRecord>;
  recordAudit(event: FiscalAuditEvent): Promise<void>;
}
