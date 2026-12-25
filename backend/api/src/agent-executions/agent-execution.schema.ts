import { bigint, boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

import type { EncryptedCredentialEnvelope } from '../integration-connections/integration-connection.types.js';

export const agentExecutionAudit = pgTable('agent_execution_audit', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  agentId: uuid('agent_id'),
  attemptedAgentIdHash: text('attempted_agent_id_hash').notNull(),
  actorId: text('actor_id').notNull(),
  requestId: text('request_id').notNull(),
  status: text('status').notNull(),
  inputHash: text('input_hash').notNull(),
  outputHash: text('output_hash'),
  provider: text('provider'),
  model: text('model'),
  inputTokens: integer('input_tokens'),
  outputTokens: integer('output_tokens'),
  totalTokens: integer('total_tokens'),
  reportedCostUsdMicros: integer('reported_cost_usd_micros'),
  errorCode: text('error_code'),
  durationMs: integer('duration_ms').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('idx_agent_execution_audit_scope_time').on(table.tenantId, table.companyId, table.occurredAt),
  index('idx_agent_execution_audit_agent_time').on(table.agentId, table.occurredAt),
]);

export const agentToolGrants = pgTable('agent_tool_grants', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), agentId: uuid('agent_id').notNull(),
  toolName: text('tool_name').notNull(), enabled: boolean('enabled').notNull().default(false), grantedBy: text('granted_by').notNull(), grantedAt: timestamp('granted_at', { withTimezone: true }).notNull(),
  revokedBy: text('revoked_by'), revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, (table) => [uniqueIndex('uq_agent_tool_grants_scope').on(table.tenantId, table.companyId, table.agentId, table.toolName)]);

export const agentToolLimits = pgTable('agent_tool_limits', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), agentId: uuid('agent_id'),
  executionsPerHour: integer('executions_per_hour').notNull(), costUnitsPerHour: integer('cost_units_per_hour').notNull(), concurrentTools: integer('concurrent_tools').notNull(),
  updatedBy: text('updated_by').notNull(), updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
}, (table) => [uniqueIndex('uq_agent_tool_limits_scope').on(table.tenantId, table.companyId, table.agentId)]);

export const agentToolKillSwitches = pgTable('agent_tool_kill_switches', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), disabled: boolean('disabled').notNull().default(false),
  reason: text('reason').notNull(), changedBy: text('changed_by').notNull(), changedAt: timestamp('changed_at', { withTimezone: true }).notNull(),
}, (table) => [uniqueIndex('uq_agent_tool_kill_switch_scope').on(table.tenantId, table.companyId)]);

export const agentToolOperations = pgTable('agent_tool_operations', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), agentId: uuid('agent_id').notNull(), toolName: text('tool_name').notNull(),
  requestedBy: text('requested_by').notNull(), requestId: text('request_id').notNull(), idempotencyKey: text('idempotency_key').notNull(), approvalClass: text('approval_class').notNull(), status: text('status').notNull(),
  explanation: text('explanation').notNull(), payloadHash: text('payload_hash').notNull(), payloadEnvelope: jsonb('payload_envelope').$type<EncryptedCredentialEnvelope>().notNull(),
  previewHash: text('preview_hash'), previewEnvelope: jsonb('preview_envelope').$type<EncryptedCredentialEnvelope>(),
  outputHash: text('output_hash'), outputEnvelope: jsonb('output_envelope').$type<EncryptedCredentialEnvelope>(), approvedBy: text('approved_by'), approvedAt: timestamp('approved_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }), errorCode: text('error_code'), costUnits: integer('cost_units').notNull(), createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }), completedAt: timestamp('completed_at', { withTimezone: true }),
  // F7-K4: preenchidas = pedido de uma conexão de IA, de `function-catalog/connection-operation.repository.ts`. Aqui a C5 só lê e muda as sem conexão.
  connectionId: uuid('connection_id'), functionKey: text('function_key'), recordFingerprint: text('record_fingerprint'), amountCents: bigint('amount_cents', { mode: 'number' }),
  needsScreen: boolean('needs_screen').notNull().default(false), touchReason: text('touch_reason'),
}, (table) => [
  uniqueIndex('uq_agent_tool_operations_idempotency').on(table.tenantId, table.companyId, table.idempotencyKey),
  index('idx_agent_tool_operations_queue').on(table.tenantId, table.companyId, table.status, table.createdAt),
  index('idx_agent_tool_operations_agent_time').on(table.agentId, table.createdAt),
]);

export const agentToolAuditEvents = pgTable('agent_tool_audit_events', {
  id: uuid('id').primaryKey(), tenantId: text('tenant_id').notNull(), companyId: text('company_id').notNull(), operationId: uuid('operation_id'), agentId: uuid('agent_id'),
  actorId: text('actor_id').notNull(), requestId: text('request_id').notNull(), action: text('action').notNull(), outcome: text('outcome').notNull(), contentHash: text('content_hash'), errorCode: text('error_code'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [index('idx_agent_tool_audit_scope_time').on(table.tenantId, table.companyId, table.occurredAt)]);
