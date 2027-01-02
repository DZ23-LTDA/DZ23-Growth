import { and, desc, eq, isNull, ne } from 'drizzle-orm';

import { documentAuditEvents, documentShares, documentUploadSessions, tenantDocuments } from './document.schema.js';

import type { DocumentRepository } from './document.repository.js';
import type { DocumentAuditEvent, DocumentScope, DocumentShare, DocumentUploadSession, TenantDocument } from './document.types.js';
import type { RowWindow } from '../core/list-page.js';
import type { DatabaseService } from '../database/index.js';
import type { EncryptedCredentialEnvelope } from '../integration-connections/index.js';

export class DrizzleDocumentRepository implements DocumentRepository {
  constructor(private readonly database: DatabaseService) {}

  async findUploadByIdempotency(scope: DocumentScope, keyHash: string) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(documentUploadSessions).where(and(eq(documentUploadSessions.tenantId, scope.tenantId), eq(documentUploadSessions.companyId, scope.companyId), eq(documentUploadSessions.idempotencyKeyHash, keyHash))).limit(1));
    return rows[0] ? uploadFromRow(rows[0]) : undefined;
  }

  async findUpload(scope: DocumentScope, id: string) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(documentUploadSessions).where(and(eq(documentUploadSessions.id, id), eq(documentUploadSessions.tenantId, scope.tenantId), eq(documentUploadSessions.companyId, scope.companyId))).limit(1));
    return rows[0] ? uploadFromRow(rows[0]) : undefined;
  }

  async reserveUpload(session: DocumentUploadSession, audit: DocumentAuditEvent) {
    return this.database.withTenantScope(session, async (tx) => {
      const rows = await tx.insert(documentUploadSessions).values(uploadInsert(session)).returning();
      await tx.insert(documentAuditEvents).values(audit);
      if (!rows[0]) throw new Error('DOCUMENT_UPLOAD_RESERVE_FAILED');
      return uploadFromRow(rows[0]);
    });
  }

  async issueUploadUrl(input: Parameters<DocumentRepository['issueUploadUrl']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.update(documentUploadSessions).set({ status: 'url_issued', uploadUrlEnvelope: input.envelope, uploadUrlExpiresAt: input.expiresAt, updatedAt: input.updatedAt }).where(and(eq(documentUploadSessions.id, input.id), eq(documentUploadSessions.tenantId, input.scope.tenantId), eq(documentUploadSessions.companyId, input.scope.companyId))).returning();
      if (!rows[0]) return undefined;
      await tx.insert(documentAuditEvents).values(input.audit);
      return uploadFromRow(rows[0]);
    });
  }

  async completeUpload(input: Parameters<DocumentRepository['completeUpload']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const existingRows = await tx.select().from(tenantDocuments).where(and(eq(tenantDocuments.uploadSessionId, input.uploadId), eq(tenantDocuments.tenantId, input.scope.tenantId), eq(tenantDocuments.companyId, input.scope.companyId))).limit(1);
      if (existingRows[0]) return documentFromRow(existingRows[0]);
      const uploadRows = await tx.update(documentUploadSessions).set({ status: 'completed', documentId: input.document.id, updatedAt: input.updatedAt }).where(and(eq(documentUploadSessions.id, input.uploadId), eq(documentUploadSessions.tenantId, input.scope.tenantId), eq(documentUploadSessions.companyId, input.scope.companyId), eq(documentUploadSessions.status, 'url_issued'))).returning();
      if (!uploadRows[0]) return undefined;
      const rows = await tx.insert(tenantDocuments).values(documentInsert(input.document)).returning();
      await tx.insert(documentAuditEvents).values(input.audit);
      if (!rows[0]) throw new Error('DOCUMENT_CREATE_FAILED');
      return documentFromRow(rows[0]);
    });
  }

  async findDocument(scope: DocumentScope, id: string) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(tenantDocuments).where(and(eq(tenantDocuments.id, id), eq(tenantDocuments.tenantId, scope.tenantId), eq(tenantDocuments.companyId, scope.companyId))).limit(1));
    return rows[0] ? documentFromRow(rows[0]) : undefined;
  }

  async listDocuments(scope: DocumentScope, { ownerId, window }: { ownerId?: string | undefined; window?: RowWindow | undefined } = {}) {
    const rows = await this.database.withTenantScope(scope, (tx) => {
      const documents = tx.select().from(tenantDocuments).where(and(eq(tenantDocuments.tenantId, scope.tenantId), eq(tenantDocuments.companyId, scope.companyId), ne(tenantDocuments.status, 'deleted'), ...(ownerId === undefined ? [] : [eq(tenantDocuments.createdBy, ownerId)]))).orderBy(desc(tenantDocuments.createdAt), desc(tenantDocuments.id));
      return window ? documents.limit(window.limit).offset(window.offset) : documents;
    });
    return rows.filter((row) => row.status !== 'deleted').map(documentFromRow);
  }

  async markDocumentDeleted(input: Parameters<DocumentRepository['markDocumentDeleted']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.update(tenantDocuments).set({ status: 'deleted', deletedAt: input.deletedAt }).where(and(eq(tenantDocuments.id, input.id), eq(tenantDocuments.tenantId, input.scope.tenantId), eq(tenantDocuments.companyId, input.scope.companyId), eq(tenantDocuments.status, 'ready'))).returning();
      if (!rows[0]) return undefined;
      await tx.insert(documentAuditEvents).values(input.audit);
      return documentFromRow(rows[0]);
    });
  }

  async createShare(share: DocumentShare, audit: DocumentAuditEvent) {
    return this.database.withTenantScope(share, async (tx) => {
      const rows = await tx.insert(documentShares).values(shareInsert(share)).returning();
      await tx.insert(documentAuditEvents).values(audit);
      if (!rows[0]) throw new Error('DOCUMENT_SHARE_CREATE_FAILED');
      return shareFromRow(rows[0]);
    });
  }

  async findShare(scope: DocumentScope, id: string) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(documentShares).where(and(eq(documentShares.id, id), eq(documentShares.tenantId, scope.tenantId), eq(documentShares.companyId, scope.companyId))).limit(1));
    return rows[0] ? shareFromRow(rows[0]) : undefined;
  }

  async findShareByTokenHash(tokenHash: string) {
    const rows = await this.database.withRlsContext({ keys: { 'dz23.document_share_token_hash': tokenHash } }, (tx) => tx.select().from(documentShares).where(eq(documentShares.tokenHash, tokenHash)).limit(1));
    return rows[0] ? shareFromRow(rows[0]) : undefined;
  }

  async revokeShare(input: Parameters<DocumentRepository['revokeShare']>[0]) {
    return this.database.withTenantScope(input.scope, async (tx) => {
      const rows = await tx.update(documentShares).set({ revokedAt: input.revokedAt }).where(and(eq(documentShares.id, input.id), eq(documentShares.tenantId, input.scope.tenantId), eq(documentShares.companyId, input.scope.companyId), isNull(documentShares.revokedAt))).returning();
      if (!rows[0]) return undefined;
      await tx.insert(documentAuditEvents).values(input.audit);
      return shareFromRow(rows[0]);
    });
  }

  async listAudit(scope: DocumentScope) {
    const rows = await this.database.withTenantScope(scope, (tx) => tx.select().from(documentAuditEvents).where(and(eq(documentAuditEvents.tenantId, scope.tenantId), eq(documentAuditEvents.companyId, scope.companyId))).orderBy(desc(documentAuditEvents.occurredAt)));
    return rows.map((row) => ({ ...row, targetType: row.targetType as DocumentAuditEvent['targetType'], action: row.action as DocumentAuditEvent['action'] }));
  }

  async recordAudit(audit: DocumentAuditEvent) {
    await this.database.withTenantScope(audit, (tx) => tx.insert(documentAuditEvents).values(audit));
  }
}

function uploadInsert(value: DocumentUploadSession): typeof documentUploadSessions.$inferInsert { return { ...value, uploadUrlEnvelope: value.uploadUrlEnvelope ?? null, uploadUrlExpiresAt: value.uploadUrlExpiresAt ?? null, documentId: value.documentId ?? null }; }
function uploadFromRow(row: typeof documentUploadSessions.$inferSelect): DocumentUploadSession { return { id: row.id, tenantId: row.tenantId, companyId: row.companyId, idempotencyKeyHash: row.idempotencyKeyHash, requestFingerprint: row.requestFingerprint, objectKey: row.objectKey, filename: row.filename, mimeType: row.mimeType, sizeBytes: row.sizeBytes, sha256: row.sha256, status: row.status as DocumentUploadSession['status'], ...(row.uploadUrlEnvelope ? { uploadUrlEnvelope: row.uploadUrlEnvelope as EncryptedCredentialEnvelope } : {}), ...(row.uploadUrlExpiresAt ? { uploadUrlExpiresAt: row.uploadUrlExpiresAt } : {}), ...(row.documentId ? { documentId: row.documentId } : {}), createdBy: row.createdBy, createdAt: row.createdAt, updatedAt: row.updatedAt }; }
function documentInsert(value: TenantDocument): typeof tenantDocuments.$inferInsert { return { ...value, deletedAt: value.deletedAt ?? null }; }
function documentFromRow(row: typeof tenantDocuments.$inferSelect): TenantDocument { return { id: row.id, tenantId: row.tenantId, companyId: row.companyId, uploadSessionId: row.uploadSessionId, objectKey: row.objectKey, filename: row.filename, mimeType: row.mimeType, sizeBytes: row.sizeBytes, sha256: row.sha256, status: row.status as TenantDocument['status'], createdBy: row.createdBy, createdAt: row.createdAt, ...(row.deletedAt ? { deletedAt: row.deletedAt } : {}) }; }
function shareInsert(value: DocumentShare): typeof documentShares.$inferInsert { return { ...value, revokedAt: value.revokedAt ?? null }; }
function shareFromRow(row: typeof documentShares.$inferSelect): DocumentShare { return { id: row.id, tenantId: row.tenantId, companyId: row.companyId, documentId: row.documentId, tokenHash: row.tokenHash, expiresAt: row.expiresAt, ...(row.revokedAt ? { revokedAt: row.revokedAt } : {}), createdBy: row.createdBy, createdAt: row.createdAt }; }
