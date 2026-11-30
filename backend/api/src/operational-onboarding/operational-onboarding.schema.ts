import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
export const operationalOnboardingAuditEvents = pgTable('operational_onboarding_audit_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  onboardingRequestId: uuid('onboarding_request_id').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  activationStatus: text('activation_status').notNull(),
  businessType: text('business_type'),
  activatedModules: jsonb('activated_modules').$type<string[]>(),
  unavailableModules: jsonb('unavailable_modules').$type<Array<{ moduleId: string; featureKey: string; reasonCode: string }>>(),
  nichePackage: jsonb('niche_package').$type<{ id: string; version: number; familyName: string; variationName: string }>(),
  requestId: text('request_id').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_operational_onboarding_completion').on(table.onboardingRequestId, table.action),
  index('idx_operational_onboarding_audit_scope').on(table.tenantId, table.companyId, table.occurredAt),
]);
