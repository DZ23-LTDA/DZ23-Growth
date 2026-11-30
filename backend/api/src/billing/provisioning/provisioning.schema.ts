import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_workspaces_tenant_company_active').on(table.tenantId, table.companyId),
  uniqueIndex('uq_workspaces_tenant_slug_active').on(table.tenantId, table.slug),
  index('idx_workspaces_tenant_id').on(table.tenantId),
  index('idx_workspaces_company_id').on(table.companyId),
  index('idx_workspaces_status').on(table.status),
]);

export const billingOnboardingRequests = pgTable('billing_onboarding_requests', {
  id: uuid('id').primaryKey(),
  checkoutSessionId: text('checkout_session_id').notNull(),
  stripeCustomerId: text('stripe_customer_id'),
  stripeSubscriptionId: text('stripe_subscription_id'),
  ownerEmail: text('owner_email').notNull(),
  ownerName: text('owner_name').notNull(),
  companyName: text('company_name').notNull(),
  tenantSlug: text('tenant_slug').notNull(),
  companySlug: text('company_slug').notNull(),
  planCode: text('plan_code').notNull(),
  interval: text('interval').notNull(),
  status: text('status').notNull(),
  tenantId: text('tenant_id'),
  companyId: text('company_id'),
  userId: text('user_id'),
  workspaceId: text('workspace_id'),
  setupTokenHash: text('setup_token_hash'),
  setupTokenExpiresAt: timestamp('setup_token_expires_at', { withTimezone: true }),
  setupTokenConsumedAt: timestamp('setup_token_consumed_at', { withTimezone: true }),
  profileOnboardingCompletedAt: timestamp('profile_onboarding_completed_at', { withTimezone: true }),
  profileOnboardingCompletedBy: text('profile_onboarding_completed_by'),
  emailStatus: text('email_status'),
  errorCode: text('error_code'),
  errorMessage: text('error_message'),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uq_billing_onboarding_checkout_session').on(table.checkoutSessionId),
  uniqueIndex('uq_billing_onboarding_setup_token_hash').on(table.setupTokenHash),
  index('idx_billing_onboarding_owner_email').on(table.ownerEmail),
  index('idx_billing_onboarding_status').on(table.status),
  index('idx_billing_onboarding_tenant_id').on(table.tenantId),
  index('idx_billing_onboarding_company_id').on(table.companyId),
]);

export type WorkspaceRow = typeof workspaces.$inferSelect;
export type BillingOnboardingRequestRow = typeof billingOnboardingRequests.$inferSelect;
