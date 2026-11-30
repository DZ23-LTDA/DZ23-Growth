import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { DeploymentPlan } from './deployment-plan.js';

export const deploymentPlans = pgTable('deployment_plans', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  planId: text('plan_id').notNull(),
  rulesVersion: text('rules_version').notNull(),
  inputHash: text('input_hash').notNull(),
  status: text('status').notNull(),
  plan: jsonb('plan').$type<DeploymentPlan>().notNull(),
  createdBy: text('created_by').notNull(),
  reviewedBy: text('reviewed_by'),
  applyingBy: text('applying_by'),
  appliedBy: text('applied_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  applyingAt: timestamp('applying_at', { withTimezone: true }),
  appliedAt: timestamp('applied_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_deployment_plans_scope_plan').on(table.tenantId, table.companyId, table.planId),
  index('idx_deployment_plans_scope_status').on(table.tenantId, table.companyId, table.status),
]);
