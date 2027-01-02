import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const authSessions = pgTable('auth_sessions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  allowedBusinessUnitIds: jsonb('allowed_business_unit_ids').$type<string[]>().notNull().default([]),
  role: text('role').notNull(),
  status: text('status').notNull(),
  refreshTokenHash: text('refresh_token_hash'),
  previousRefreshTokenHash: text('previous_refresh_token_hash'),
  refreshTokenVersion: integer('refresh_token_version').notNull(),
  deviceLabel: text('device_label'),
  ipHash: text('ip_hash'),
  userAgentHash: text('user_agent_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  secondFactorAt: timestamp('second_factor_at', { withTimezone: true }),
}, (table) => [
  index('idx_auth_sessions_user_id').on(table.userId),
  index('idx_auth_sessions_tenant_id').on(table.tenantId),
  index('idx_auth_sessions_company_id').on(table.companyId),
  index('idx_auth_sessions_status').on(table.status),
  index('idx_auth_sessions_expires_at').on(table.expiresAt),
  index('idx_auth_sessions_created_at').on(table.createdAt),
  uniqueIndex('uq_auth_sessions_refresh_token_hash').on(table.refreshTokenHash),
]);

export type AuthSessionRow = typeof authSessions.$inferSelect;
export type AuthSessionInsert = typeof authSessions.$inferInsert;
