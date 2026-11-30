import { index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const workspaceActivityEvents = pgTable('workspace_activity_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  resource: text('resource').notNull(),
  recordId: uuid('record_id').notNull(),
  action: text('action').notNull(),
  actorId: text('actor_id'),
  snapshot: jsonb('snapshot').notNull().default({}),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_workspace_activity_scope_time').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_workspace_activity_record_time').on(table.recordId, table.occurredAt),
]);

export type WorkspaceActivityEventRow = typeof workspaceActivityEvents.$inferSelect;
