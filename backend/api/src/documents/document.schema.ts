import { bigint, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const documentUploadSessions = pgTable('document_upload_sessions', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  idempotencyKeyHash: text('idempotency_key_hash').notNull(), requestFingerprint: text('request_fingerprint').notNull(),
  objectKey: text('object_key').notNull(), filename: text('filename').notNull(), mimeType: text('mime_type').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(), sha256: text('sha256').notNull(), status: text('status').notNull(),
  uploadUrlEnvelope: jsonb('upload_url_envelope'), uploadUrlExpiresAt: timestamp('upload_url_expires_at', { withTimezone: true }),
  documentId: uuid('document_id'), createdBy: text('created_by').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [uniqueIndex('uq_document_upload_idempotency').on(table.tenantId, table.companyId, table.idempotencyKeyHash), uniqueIndex('uq_document_upload_object_key').on(table.objectKey), index('idx_document_upload_scope').on(table.tenantId, table.companyId, table.createdAt)]);

export const tenantDocuments = pgTable('tenant_documents', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), uploadSessionId: uuid('upload_session_id').notNull(), objectKey: text('object_key').notNull(), filename: text('filename').notNull(), mimeType: text('mime_type').notNull(), sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(), sha256: text('sha256').notNull(), status: text('status').notNull(), createdBy: text('created_by').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(), deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [uniqueIndex('uq_tenant_document_upload').on(table.uploadSessionId), uniqueIndex('uq_tenant_document_object_key').on(table.objectKey), index('idx_tenant_document_scope').on(table.tenantId, table.companyId, table.createdAt)]);

export const documentShares = pgTable('document_shares', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), documentId: uuid('document_id').notNull(), tokenHash: text('token_hash').notNull(), expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(), revokedAt: timestamp('revoked_at', { withTimezone: true }), createdBy: text('created_by').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [uniqueIndex('uq_document_share_token_hash').on(table.tokenHash), index('idx_document_share_scope').on(table.tenantId, table.companyId, table.documentId)]);

export const documentAuditEvents = pgTable('document_audit_events', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), targetType: text('target_type').notNull(), targetId: uuid('target_id').notNull(), actorId: text('actor_id').notNull(), action: text('action').notNull(), requestId: text('request_id').notNull(), occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [index('idx_document_audit_scope').on(table.tenantId, table.companyId, table.occurredAt)]);
