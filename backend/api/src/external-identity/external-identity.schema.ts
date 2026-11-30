import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const externalIdentities = pgTable('external_identities', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  kind: text('kind').notNull(),
  subjectRef: text('subject_ref').notNull(),
  emailHash: text('email_hash').notNull(),
  status: text('status').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_external_identities_scope_subject').on(table.tenantId, table.companyId, table.kind, table.subjectRef),
  index('idx_external_identities_scope').on(table.tenantId, table.companyId),
  index('idx_external_identities_email_hash').on(table.emailHash),
]);

export const externalAccessGrants = pgTable('external_access_grants', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  identityId: uuid('identity_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  scopes: jsonb('scopes').$type<string[]>().notNull(),
  status: text('status').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdByUserId: uuid('created_by_user_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_external_access_grants_token_hash').on(table.tokenHash),
  index('idx_external_access_grants_scope').on(table.tenantId, table.companyId),
  index('idx_external_access_grants_identity').on(table.identityId),
  index('idx_external_access_grants_expiry').on(table.status, table.expiresAt),
]);

export const externalSessions = pgTable('external_sessions', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  identityId: uuid('identity_id').notNull(),
  tokenHash: text('token_hash').notNull(),
  scopes: jsonb('scopes').$type<string[]>().notNull(),
  status: text('status').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_external_sessions_token_hash').on(table.tokenHash),
  index('idx_external_sessions_scope').on(table.tenantId, table.companyId),
  index('idx_external_sessions_identity').on(table.identityId),
  index('idx_external_sessions_expiry').on(table.status, table.expiresAt),
]);

export const externalIdentityAuditEvents = pgTable('external_identity_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  identityId: uuid('identity_id').notNull(),
  actorType: text('actor_type').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_external_identity_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_external_identity_audit_identity').on(table.identityId, table.occurredAt),
]);
