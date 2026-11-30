import {
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const authSessionAuditEvents = pgTable('auth_session_audit_events', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id'),
  tenantId: text('tenant_id'),
  companyId: text('company_id'),
  sessionId: uuid('session_id'),
  action: text('action').notNull(),
  status: text('status').notNull(),
  reasonCode: text('reason_code'),
  requestId: text('request_id'),
  ipHash: text('ip_hash'),
  userAgentHash: text('user_agent_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_auth_session_audit_session_id').on(table.sessionId),
  index('idx_auth_session_audit_user_id').on(table.userId),
  index('idx_auth_session_audit_tenant_id').on(table.tenantId),
  index('idx_auth_session_audit_action').on(table.action),
  index('idx_auth_session_audit_status').on(table.status),
  index('idx_auth_session_audit_created_at').on(table.createdAt),
]);

export type AuthSessionAuditRow = typeof authSessionAuditEvents.$inferSelect;
export type AuthSessionAuditInsert = typeof authSessionAuditEvents.$inferInsert;
