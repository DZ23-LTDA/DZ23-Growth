import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

export type DocumentScope = { tenantId: string; companyId: string };
export type DocumentUploadStatus = 'reserved' | 'url_issued' | 'completed';

export type DocumentUploadSession = DocumentScope & {
  id: string;
  idempotencyKeyHash: string;
  requestFingerprint: string;
  objectKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  status: DocumentUploadStatus;
  uploadUrlEnvelope?: EncryptedCredentialEnvelope;
  uploadUrlExpiresAt?: Date;
  documentId?: string;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
};

export type TenantDocument = DocumentScope & {
  id: string;
  uploadSessionId: string;
  objectKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  status: 'ready' | 'deleted';
  createdBy: string;
  createdAt: Date;
  deletedAt?: Date;
};

export type DocumentShare = DocumentScope & {
  id: string;
  documentId: string;
  tokenHash: string;
  expiresAt: Date;
  revokedAt?: Date;
  createdBy: string;
  createdAt: Date;
};

export type DocumentAuditAction =
  | 'document.upload_reserved'
  | 'document.upload_url_issued'
  | 'document.created'
  | 'document.deleted'
  | 'document.share_created'
  | 'document.share_accessed'
  | 'document.share_revoked';

export type DocumentAuditEvent = DocumentScope & {
  id: string;
  targetType: 'upload' | 'document' | 'share';
  targetId: string;
  actorId: string;
  action: DocumentAuditAction;
  requestId: string;
  occurredAt: Date;
};

export class DocumentError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 400) {
    super(message);
    this.name = 'DocumentError';
  }
}

/** Documento, envio e link inexistentes ou fora do alcance de quem pede: a mesma resposta. */
export const documentNotFound = () => new DocumentError('DOCUMENT_NOT_FOUND', 'Document was not found.', 404);
export const documentUploadNotFound = () => new DocumentError('DOCUMENT_UPLOAD_NOT_FOUND', 'Document upload session was not found.', 404);
export const documentShareNotFound = () => new DocumentError('DOCUMENT_SHARE_NOT_FOUND', 'Document share was not found.', 404);
