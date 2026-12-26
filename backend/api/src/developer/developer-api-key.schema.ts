import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const developerApiKeys = pgTable('developer_api_keys', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  environment: text('environment').notNull(),
  prefix: text('prefix').notNull(),
  maskedToken: text('masked_token').notNull(),
  tokenDigest: text('token_digest').notNull(),
  permissions: jsonb('permissions').notNull(),
  ipAllowlist: jsonb('ip_allowlist').notNull(),
  active: boolean('active').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdBy: text('created_by').notNull(),
  secretHeldBy: text('secret_held_by').notNull(),
  usageKind: text('usage_kind').notNull(),
  updatedBy: text('updated_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_developer_api_keys_digest').on(table.tokenDigest),
  index('idx_developer_api_keys_scope').on(table.tenantId, table.companyId, table.createdAt),
]);

export const developerApiKeyAuditEvents = pgTable('developer_api_key_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id'),
  companyId: text('company_id'),
  apiKeyId: uuid('api_key_id'),
  actorId: text('actor_id'),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  reasonCode: text('reason_code'),
  requestId: text('request_id').notNull(),
  permission: text('permission'),
  sourceIpHash: text('source_ip_hash'),
  channelKeyHash: text('channel_key_hash'),
  routeTenantId: text('route_tenant_id'),
  routeCompanyId: text('route_company_id'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_developer_api_key_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_developer_api_key_audit_key').on(table.apiKeyId, table.occurredAt),
  index('idx_developer_api_key_audit_outcome').on(table.outcome, table.occurredAt),
]);
