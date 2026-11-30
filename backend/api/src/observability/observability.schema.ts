import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';

export const observabilityIncidents = pgTable('observability_incidents', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  service: text('service').notNull(),
  severity: text('severity').notNull(),
  message: text('message').notNull(),
  source: text('source').notNull(),
  status: text('status').notNull(),
  openedAt: timestamp('opened_at', { withTimezone: true }).notNull(),
  openedBy: text('opened_by').notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  resolvedBy: text('resolved_by'),
}, (table) => [
  index('idx_observability_incidents_scope_status').on(table.tenantId, table.companyId, table.status, table.openedAt),
]);

export const observabilityAuditEvents = pgTable('observability_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  incidentId: uuid('incident_id').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  requestId: text('request_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_observability_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_observability_audit_incident').on(table.incidentId, table.occurredAt),
]);

export const observabilityIntegrations = pgTable('observability_integrations', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  provider: text('provider').notNull(),
  label: text('label').notNull(),
  endpoint: text('endpoint').notNull(),
  credentialEnvelope: jsonb('credential_envelope').$type<EncryptedCredentialEnvelope>(),
  enabled: boolean('enabled').notNull(),
  status: text('status').notNull(),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }).notNull(),
  lastErrorCode: text('last_error_code'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_observability_integrations_scope').on(table.tenantId, table.companyId, table.createdAt),
]);

export const observabilityIntegrationAuditEvents = pgTable('observability_integration_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  integrationId: uuid('integration_id').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  outcome: text('outcome').notNull(),
  requestId: text('request_id').notNull(),
  errorCode: text('error_code'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('idx_observability_integration_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_observability_integration_audit_target').on(table.integrationId, table.occurredAt),
]);

export const observabilityMetricSnapshots = pgTable('observability_metric_snapshots', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  source: text('source').notNull(),
  services: jsonb('services').notNull(),
  queues: jsonb('queues').notNull(),
  jobs: jsonb('jobs').notNull(),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull(),
  ingestedAt: timestamp('ingested_at', { withTimezone: true }).notNull(),
  ingestedBy: text('ingested_by').notNull(),
  requestId: text('request_id').notNull(),
}, (table) => [
  index('idx_observability_metrics_scope_time').on(table.tenantId, table.companyId, table.observedAt),
  uniqueIndex('uq_observability_metrics_scope_request').on(table.tenantId, table.companyId, table.requestId),
]);

export const sofiaResponseEvaluations = pgTable('sofia_response_evaluations', {
  id: uuid('id').primaryKey(),
  tenantId: uuid('tenant_id').notNull(),
  companyId: uuid('company_id').notNull(),
  messageId: text('message_id').notNull(),
  contactId: text('contact_id'),
  channel: text('channel').notNull(),
  score: integer('score').notNull(),
  note: text('note'),
  evaluatorId: text('evaluator_id').notNull(),
  requestId: text('request_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_sofia_response_evaluation_actor').on(table.tenantId, table.companyId, table.messageId, table.evaluatorId),
  index('idx_sofia_response_evaluation_scope_time').on(table.tenantId, table.companyId, table.createdAt),
]);
