import {
  integer,
  index,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const aiMemoryAuditEvents = pgTable('ai_memory_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  userId: text('user_id'),
  requestId: text('request_id'),
  action: text('action').notNull(),
  status: text('status').notNull(),
  module: text('module').notNull(),
  sensitivity: text('sensitivity').notNull(),
  collectionName: text('collection_name'),
  memoryDocumentId: text('memory_document_id'),
  sourceObjectKey: text('source_object_key'),
  queryHash: text('query_hash'),
  resultCount: integer('result_count'),
  topK: integer('top_k'),
  scoreThreshold: real('score_threshold'),
  errorCode: text('error_code'),
  metadataKeys: jsonb('metadata_keys').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_ai_memory_audit_events_tenant_id').on(table.tenantId),
  index('idx_ai_memory_audit_events_module').on(table.module),
  index('idx_ai_memory_audit_events_action').on(table.action),
  index('idx_ai_memory_audit_events_status').on(table.status),
  index('idx_ai_memory_audit_events_created_at').on(table.createdAt),
  index('idx_ai_memory_audit_events_memory_document_id').on(table.memoryDocumentId),
  index('idx_ai_memory_audit_events_source_object_key').on(table.sourceObjectKey),
]);

export type AiMemoryAuditEventRow = typeof aiMemoryAuditEvents.$inferSelect;
export type AiMemoryAuditEventInsert = typeof aiMemoryAuditEvents.$inferInsert;
