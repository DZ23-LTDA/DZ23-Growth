import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import type { EncryptedCredentialEnvelope } from './integration-connection.types.js';

export const integrationConnections = pgTable('integration_connections', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  providerId: text('provider_id').notNull(),
  credentialEnvelope: jsonb('credential_envelope').$type<EncryptedCredentialEnvelope>().notNull(),
  baseUrl: text('base_url'),
  managedAccountId: text('managed_account_id'),
  status: text('status').notNull(),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }).notNull(),
  lastErrorCode: text('last_error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_integration_connections_scope_provider').on(table.tenantId, table.companyId, table.providerId),
  index('idx_integration_connections_scope').on(table.tenantId, table.companyId),
]);

export const integrationConnectionAuditEvents = pgTable('integration_connection_audit_events', {
  id: uuid('id').defaultRandom().primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  actorId: text('actor_id').notNull(),
  providerId: text('provider_id').notNull(),
  operation: text('operation').notNull(),
  outcome: text('outcome').notNull(),
  connectionId: uuid('connection_id'),
  errorCode: text('error_code'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_integration_connection_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
]);
