import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const authPasswordResetTokens = pgTable('auth_password_reset_tokens', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull(),
  maxAttempts: integer('max_attempts').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_auth_password_reset_tokens_token_hash').on(table.tokenHash),
  index('idx_auth_password_reset_tokens_user_id').on(table.userId),
  index('idx_auth_password_reset_tokens_status').on(table.status),
  index('idx_auth_password_reset_tokens_expires_at').on(table.expiresAt),
  index('idx_auth_password_reset_tokens_created_at').on(table.createdAt),
]);

export const authOtpChallenges = pgTable('auth_otp_challenges', {
  id: uuid('id').primaryKey(),
  emailHash: text('email_hash').notNull(),
  purpose: text('purpose').notNull(),
  otpHash: text('otp_hash').notNull(),
  status: text('status').notNull(),
  attempts: integer('attempts').notNull(),
  maxAttempts: integer('max_attempts').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  index('idx_auth_otp_challenges_email_hash').on(table.emailHash),
  index('idx_auth_otp_challenges_purpose').on(table.purpose),
  index('idx_auth_otp_challenges_status').on(table.status),
  index('idx_auth_otp_challenges_expires_at').on(table.expiresAt),
  index('idx_auth_otp_challenges_created_at').on(table.createdAt),
]);

export const authClaimTokens = pgTable('auth_claim_tokens', {
  id: uuid('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  companyName: text('company_name').notNull(),
  status: text('status').notNull(),
  acceptedByEmailHash: text('accepted_by_email_hash'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_auth_claim_tokens_token_hash').on(table.tokenHash),
  index('idx_auth_claim_tokens_tenant_id').on(table.tenantId),
  index('idx_auth_claim_tokens_company_id').on(table.companyId),
  index('idx_auth_claim_tokens_status').on(table.status),
  index('idx_auth_claim_tokens_expires_at').on(table.expiresAt),
  index('idx_auth_claim_tokens_created_at').on(table.createdAt),
]);

export const authTeamInvitations = pgTable('auth_team_invitations', {
  id: uuid('id').primaryKey(),
  tokenHash: text('token_hash').notNull(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  userId: uuid('user_id').notNull(),
  invitedEmailHash: text('invited_email_hash').notNull(),
  invitedByUserId: uuid('invited_by_user_id').notNull(),
  role: text('role').notNull(),
  status: text('status').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_auth_team_invitations_token_hash').on(table.tokenHash),
  index('idx_auth_team_invitations_tenant_company').on(table.tenantId, table.companyId),
  index('idx_auth_team_invitations_user_id').on(table.userId),
  index('idx_auth_team_invitations_status').on(table.status),
  index('idx_auth_team_invitations_expires_at').on(table.expiresAt),
  index('idx_auth_team_invitations_created_at').on(table.createdAt),
]);

export type AuthPasswordResetTokenRow = typeof authPasswordResetTokens.$inferSelect;
export type AuthPasswordResetTokenInsert = typeof authPasswordResetTokens.$inferInsert;
export type AuthOtpChallengeRow = typeof authOtpChallenges.$inferSelect;
export type AuthOtpChallengeInsert = typeof authOtpChallenges.$inferInsert;
export type AuthClaimTokenRow = typeof authClaimTokens.$inferSelect;
export type AuthClaimTokenInsert = typeof authClaimTokens.$inferInsert;
export type AuthTeamInvitationRow = typeof authTeamInvitations.$inferSelect;
export type AuthTeamInvitationInsert = typeof authTeamInvitations.$inferInsert;
