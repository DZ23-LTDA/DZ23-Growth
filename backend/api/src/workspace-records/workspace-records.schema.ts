import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const workspaceRecords = pgTable('workspace_records', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  resource: text('resource').notNull(),
  data: jsonb('data').notNull().default({}),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_workspace_records_scope_resource_id_active')
    .on(table.tenantId, table.companyId, table.resource, table.id),
  index('idx_workspace_records_tenant_company_resource')
    .on(table.tenantId, table.companyId, table.resource),
  index('idx_workspace_records_updated_at').on(table.updatedAt),
  index('idx_workspace_records_created_by').on(table.createdBy),
  uniqueIndex('uq_workspace_health_score_settings')
    .on(table.tenantId, table.companyId, table.resource)
    .where(sql`${table.deletedAt} IS NULL AND ${table.resource} = 'health-score-settings'`),
  uniqueIndex('uq_workspace_module_state')
    .on(table.tenantId, table.companyId, sql`(${table.data}->>'moduleId')`)
    .where(sql`${table.resource} = 'modules' AND ${table.deletedAt} IS NULL AND ${table.data}->>'recordType' = 'module_state'`),
]);

export type WorkspaceRecordRow = typeof workspaceRecords.$inferSelect;
