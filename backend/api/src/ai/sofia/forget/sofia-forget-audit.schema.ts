import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const sofiaForgetAuditEvents = pgTable('sofia_forget_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  userId: text('user_id'),
  requestId: text('request_id'),
  scope: text('scope').notNull(),
  status: text('status').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  module: text('module'),
  sensitivity: text('sensitivity'),
  explicitAllowTenantWide: boolean('explicit_allow_tenant_wide').notNull().default(false),
  physicalDeleteRequested: boolean('physical_delete_requested').notNull().default(false),
  physicalDeleteExecuted: boolean('physical_delete_executed').notNull().default(false),
  reasonCode: text('reason_code'),
  errorCode: text('error_code'),
  metadataKeys: jsonb('metadata_keys').$type<string[]>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_sofia_forget_audit_events_tenant_id').on(table.tenantId),
  index('idx_sofia_forget_audit_events_company_id').on(table.companyId),
  index('idx_sofia_forget_audit_events_user_id').on(table.userId),
  index('idx_sofia_forget_audit_events_scope').on(table.scope),
  index('idx_sofia_forget_audit_events_status').on(table.status),
  index('idx_sofia_forget_audit_events_target_id').on(table.targetId),
  index('idx_sofia_forget_audit_events_module').on(table.module),
  index('idx_sofia_forget_audit_events_created_at').on(table.createdAt),
]);

export type SofiaForgetAuditEventRow = typeof sofiaForgetAuditEvents.$inferSelect;
export type SofiaForgetAuditEventInsert = typeof sofiaForgetAuditEvents.$inferInsert;
