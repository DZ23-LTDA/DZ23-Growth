import {
  bigint,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const storageAuditEvents = pgTable('storage_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  userId: text('user_id'),
  requestId: text('request_id'),
  action: text('action').notNull(),
  status: text('status').notNull(),
  module: text('module').notNull(),
  bucket: text('bucket'),
  objectKey: text('object_key'),
  filename: text('filename'),
  mimeType: text('mime_type'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  sha256: text('sha256'),
  errorCode: text('error_code'),
  metadataKeys: jsonb('metadata_keys').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_storage_audit_events_tenant_id').on(table.tenantId),
  index('idx_storage_audit_events_company_id').on(table.companyId),
  index('idx_storage_audit_events_object_key').on(table.objectKey),
  index('idx_storage_audit_events_action').on(table.action),
  index('idx_storage_audit_events_created_at').on(table.createdAt),
]);

export type StorageAuditEventRow = typeof storageAuditEvents.$inferSelect;
export type StorageAuditEventInsert = typeof storageAuditEvents.$inferInsert;
