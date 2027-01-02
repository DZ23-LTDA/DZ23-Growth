import type { DocumentRepository } from './document.repository.js';
import type { DocumentAuditEvent, DocumentScope, DocumentShare, DocumentUploadSession, TenantDocument } from './document.types.js';
import type { RowWindow } from '../core/list-page.js';

export class InMemoryDocumentRepository implements DocumentRepository {
  readonly uploads: DocumentUploadSession[] = [];
  readonly documents: TenantDocument[] = [];
  readonly shares: DocumentShare[] = [];
  readonly audit: DocumentAuditEvent[] = [];

  async findUploadByIdempotency(scope: DocumentScope, keyHash: string) { return clone(this.uploads.find((item) => same(item, scope) && item.idempotencyKeyHash === keyHash)); }
  async findUpload(scope: DocumentScope, id: string) { return clone(this.uploads.find((item) => same(item, scope) && item.id === id)); }
  async reserveUpload(session: DocumentUploadSession, audit: DocumentAuditEvent) { this.uploads.push(clone(session)!); this.audit.push({ ...audit }); return clone(session)!; }
  async issueUploadUrl(input: Parameters<DocumentRepository['issueUploadUrl']>[0]) { const row = this.uploads.find((item) => same(item, input.scope) && item.id === input.id); if (!row) return undefined; row.status = 'url_issued'; row.uploadUrlEnvelope = { ...input.envelope }; row.uploadUrlExpiresAt = input.expiresAt; row.updatedAt = input.updatedAt; this.audit.push({ ...input.audit }); return clone(row); }
  async completeUpload(input: Parameters<DocumentRepository['completeUpload']>[0]) { const row = this.uploads.find((item) => same(item, input.scope) && item.id === input.uploadId); if (!row) return undefined; const existing = this.documents.find((item) => same(item, input.scope) && item.uploadSessionId === row.id); if (existing) return clone(existing); row.status = 'completed'; row.documentId = input.document.id; row.updatedAt = input.updatedAt; this.documents.push(clone(input.document)!); this.audit.push({ ...input.audit }); return clone(input.document); }
  async listDocuments(scope: DocumentScope, { ownerId, window }: { ownerId?: string | undefined; window?: RowWindow | undefined } = {}) { return this.documents.filter((item) => same(item, scope) && (ownerId === undefined || item.createdBy === ownerId) && item.status !== 'deleted').slice(window?.offset ?? 0, window ? window.offset + window.limit : undefined).map((item) => clone(item)!); }
  async markDocumentDeleted(input: Parameters<DocumentRepository['markDocumentDeleted']>[0]) { const row = this.documents.find((item) => same(item, input.scope) && item.id === input.id && item.status !== 'deleted'); if (!row) return undefined; row.status = 'deleted'; row.deletedAt = input.deletedAt; this.audit.push({ ...input.audit }); return clone(row); }
  async findDocument(scope: DocumentScope, id: string) { return clone(this.documents.find((item) => same(item, scope) && item.id === id)); }
  async createShare(share: DocumentShare, audit: DocumentAuditEvent) { this.shares.push(clone(share)!); this.audit.push({ ...audit }); return clone(share)!; }
  async findShare(scope: DocumentScope, id: string) { return clone(this.shares.find((item) => same(item, scope) && item.id === id)); }
  async findShareByTokenHash(tokenHash: string) { return clone(this.shares.find((item) => item.tokenHash === tokenHash)); }
  async revokeShare(input: Parameters<DocumentRepository['revokeShare']>[0]) { const row = this.shares.find((item) => same(item, input.scope) && item.id === input.id); if (!row) return undefined; if (!row.revokedAt) { row.revokedAt = input.revokedAt; this.audit.push({ ...input.audit }); } return clone(row); }
  async recordAudit(audit: DocumentAuditEvent) { this.audit.push({ ...audit }); }
  async listAudit(scope: DocumentScope) { return this.audit.filter((item) => same(item, scope)).map((item) => ({ ...item })); }
}

function same(value: DocumentScope, scope: DocumentScope) { return value.tenantId === scope.tenantId && value.companyId === scope.companyId; }
function clone<T>(value: T | undefined): T | undefined { return value ? structuredClone(value) : undefined; }
