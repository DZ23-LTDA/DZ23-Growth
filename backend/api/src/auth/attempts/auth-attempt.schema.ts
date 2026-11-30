import {
  index,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

export const authLoginAttempts = pgTable('auth_login_attempts', {
  id: uuid('id').primaryKey(),
  emailHash: text('email_hash').notNull(),
  tenantId: text('tenant_id'),
  userId: text('user_id'),
  ipHash: text('ip_hash'),
  userAgentHash: text('user_agent_hash'),
  status: text('status').notNull(),
  reasonCode: text('reason_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_auth_login_attempts_email_hash').on(table.emailHash),
  index('idx_auth_login_attempts_tenant_id').on(table.tenantId),
  index('idx_auth_login_attempts_user_id').on(table.userId),
  index('idx_auth_login_attempts_status').on(table.status),
  index('idx_auth_login_attempts_created_at').on(table.createdAt),
]);

export type AuthLoginAttemptRow = typeof authLoginAttempts.$inferSelect;
export type AuthLoginAttemptInsert = typeof authLoginAttempts.$inferInsert;
