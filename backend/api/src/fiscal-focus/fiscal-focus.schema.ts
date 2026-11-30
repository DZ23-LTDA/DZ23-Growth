import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const fiscalDocuments = pgTable('fiscal_documents', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  providerId: text('provider_id').notNull().default('focus_nfe'),
  type: text('type').notNull(),
  reference: text('reference').notNull(),
  issueIdempotencyKeyHash: text('issue_idempotency_key_hash').notNull(),
  issueRequestHash: text('issue_request_hash').notNull(),
  providerStatus: text('provider_status').notNull(),
  providerHttpStatus: integer('provider_http_status').notNull(),
  providerResponse: jsonb('provider_response').$type<Record<string, unknown>>().notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  cancelIdempotencyKeyHash: text('cancel_idempotency_key_hash'),
  cancelRequestHash: text('cancel_request_hash'),
  cancelledAt: timestamp('cancelled_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_fiscal_documents_scope_reference').on(
    table.tenantId, table.companyId, table.type, table.reference,
  ),
  uniqueIndex('uq_fiscal_documents_scope_issue_key').on(
    table.tenantId, table.companyId, table.issueIdempotencyKeyHash,
  ),
  index('idx_fiscal_documents_scope_created').on(table.tenantId, table.companyId, table.createdAt),
]);

export const fiscalAuditEvents = pgTable('fiscal_audit_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  actorId: text('actor_id').notNull(),
  requestId: text('request_id'),
  documentId: uuid('document_id'),
  providerId: text('provider_id').notNull().default('focus_nfe'),
  type: text('type').notNull(),
  reference: text('reference').notNull(),
  operation: text('operation').notNull(),
  outcome: text('outcome').notNull(),
  providerHttpStatus: integer('provider_http_status'),
  errorCode: text('error_code'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_fiscal_audit_scope_occurred').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_fiscal_audit_document').on(table.documentId),
]);

export const fiscalReceivedProductImports = pgTable('fiscal_received_product_imports', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  accessKey: text('access_key').notNull(),
  businessUnitId: uuid('business_unit_id'),
  providerId: text('provider_id').notNull(),
  result: jsonb('result').$type<{
    created: number;
    updated: number;
    businessUnitId?: string;
    products: Array<{ id: string; sku: string; name: string }>;
  }>().notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_fiscal_received_import_scope_key').on(
    table.tenantId, table.companyId, table.accessKey,
  ),
  index('idx_fiscal_received_import_scope_unit_key').on(
    table.tenantId, table.companyId, table.businessUnitId, table.accessKey,
  ),
  index('idx_fiscal_received_import_scope_created').on(
    table.tenantId, table.companyId, table.createdAt,
  ),
]);
