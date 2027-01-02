import type {
  DocumentAuditEvent,
  DocumentScope,
  DocumentShare,
  DocumentUploadSession,
  TenantDocument,
} from './document.types.js';
import type { RowWindow } from '../core/list-page.js';

export interface DocumentRepository {
  findUploadByIdempotency(scope: DocumentScope, keyHash: string): Promise<DocumentUploadSession | undefined>;
  findUpload(scope: DocumentScope, id: string): Promise<DocumentUploadSession | undefined>;
  reserveUpload(session: DocumentUploadSession, audit: DocumentAuditEvent): Promise<DocumentUploadSession>;
  issueUploadUrl(input: { scope: DocumentScope; id: string; envelope: NonNullable<DocumentUploadSession['uploadUrlEnvelope']>; expiresAt: Date; updatedAt: Date; audit: DocumentAuditEvent }): Promise<DocumentUploadSession | undefined>;
  completeUpload(input: { scope: DocumentScope; uploadId: string; document: TenantDocument; updatedAt: Date; audit: DocumentAuditEvent }): Promise<TenantDocument | undefined>;
  /** Os mais novos primeiro. `ownerId`: só os documentos desta pessoa (perfil "só os seus"); `window`: só este pedaço da lista. */
  listDocuments(scope: DocumentScope, options?: { ownerId?: string | undefined; window?: RowWindow | undefined }): Promise<TenantDocument[]>;
  findDocument(scope: DocumentScope, id: string): Promise<TenantDocument | undefined>;
  markDocumentDeleted(input: { scope: DocumentScope; id: string; deletedAt: Date; audit: DocumentAuditEvent }): Promise<TenantDocument | undefined>;
  createShare(share: DocumentShare, audit: DocumentAuditEvent): Promise<DocumentShare>;
  findShare(scope: DocumentScope, id: string): Promise<DocumentShare | undefined>;
  findShareByTokenHash(tokenHash: string): Promise<DocumentShare | undefined>;
  revokeShare(input: { scope: DocumentScope; id: string; revokedAt: Date; audit: DocumentAuditEvent }): Promise<DocumentShare | undefined>;
  recordAudit(audit: DocumentAuditEvent): Promise<void>;
  listAudit(scope: DocumentScope): Promise<DocumentAuditEvent[]>;
}
