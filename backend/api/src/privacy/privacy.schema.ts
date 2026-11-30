import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const privacyErasureRequests = pgTable('privacy_erasure_requests', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  status: text('status').notNull(),
  reason: text('reason'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  reviewDueAt: timestamp('review_due_at', { withTimezone: true }).notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
}, (table) => [
  index('idx_privacy_erasure_user_tenant').on(table.userId, table.tenantId, table.requestedAt),
  index('idx_privacy_erasure_status_due').on(table.status, table.reviewDueAt),
]);

export const privacyAuditEvents = pgTable('privacy_audit_events', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  action: text('action').notNull(),
  status: text('status').notNull(),
  metadata: jsonb('metadata').$type<Record<string, string | number | boolean | null>>().notNull().default({}),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_privacy_audit_user_tenant').on(table.userId, table.tenantId, table.occurredAt),
]);

