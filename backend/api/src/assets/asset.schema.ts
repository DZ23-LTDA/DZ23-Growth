import { bigint, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const tenantAssets = pgTable('tenant_assets', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  purpose: text('purpose').notNull(), objectKey: text('object_key').notNull(), filename: text('filename').notNull(),
  mimeType: text('mime_type').notNull(), sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(), sha256: text('sha256').notNull(),
  status: text('status').notNull(), createdBy: text('created_by').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  completedAt: timestamp('completed_at', { withTimezone: true }), deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_tenant_assets_scope').on(table.tenantId, table.companyId, table.createdAt),
  index('idx_tenant_assets_object_key').on(table.objectKey),
]);

export const tenantAssetAuditEvents = pgTable('tenant_asset_audit_events', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(),
  assetId: uuid('asset_id').notNull(), actorId: text('actor_id').notNull(), action: text('action').notNull(),
  requestId: text('request_id').notNull(), occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [index('idx_tenant_asset_audit_scope').on(table.tenantId, table.companyId, table.occurredAt)]);
