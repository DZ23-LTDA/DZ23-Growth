import {
  boolean,
  integer,
  index,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const billingCustomers = pgTable('billing_customers', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  stripeCustomerId: text('stripe_customer_id'),
  email: text('email'),
  name: text('name'),
  status: text('status').notNull(),
  metadata: jsonb('metadata').notNull().default({}),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_billing_customers_tenant_id').on(table.tenantId),
  index('idx_billing_customers_company_id').on(table.companyId),
  uniqueIndex('uq_billing_customers_tenant_company_active').on(table.tenantId, table.companyId),
  uniqueIndex('uq_billing_customers_stripe_customer_id').on(table.stripeCustomerId),
]);

export const plans = pgTable('plans', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull(),
  name: text('name').notNull(),
  status: text('status').notNull(),
  stripeProductId: text('stripe_product_id'),
  stripeMonthlyPriceId: text('stripe_price_monthly_id'),
  stripeSixMonthPriceId: text('stripe_price_six_month_id'),
  stripeYearlyPriceId: text('stripe_price_yearly_id'),
  limits: jsonb('limits').notNull().default({}),
  permissions: jsonb('permissions').notNull().default([]),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_plans_code').on(table.code),
  index('idx_plans_status').on(table.status),
]);

export const planFeatures = pgTable('plan_features', {
  id: uuid('id').primaryKey(),
  planId: uuid('plan_id').notNull(),
  featureKey: text('feature_key').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  limitValue: integer('limit_value'),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_plan_features_plan_id').on(table.planId),
  index('idx_plan_features_feature_key').on(table.featureKey),
  uniqueIndex('uq_plan_features_plan_feature').on(table.planId, table.featureKey),
]);

export const featureFlags = pgTable('feature_flags', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  featureKey: text('feature_key').notNull(),
  enabled: boolean('enabled').notNull().default(false),
  source: text('source').notNull(),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_feature_flags_tenant_id').on(table.tenantId),
  index('idx_feature_flags_company_id').on(table.companyId),
  index('idx_feature_flags_feature_key').on(table.featureKey),
  uniqueIndex('uq_feature_flags_scope_feature').on(table.tenantId, table.companyId, table.featureKey),
]);

export const subscriptions = pgTable('subscriptions', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  billingCustomerId: uuid('billing_customer_id').notNull(),
  planId: uuid('plan_id').notNull(),
  stripeSubscriptionId: text('stripe_subscription_id'),
  status: text('status').notNull(),
  interval: text('interval').notNull(),
  currentPeriodStart: timestamp('current_period_start', { withTimezone: true }),
  currentPeriodEnd: timestamp('current_period_end', { withTimezone: true }),
  trialEndsAt: timestamp('trial_ends_at', { withTimezone: true }),
  canceledAt: timestamp('canceled_at', { withTimezone: true }),
  cancelAtPeriodEnd: boolean('cancel_at_period_end').notNull().default(false),
  gracePeriodEndsAt: timestamp('grace_period_ends_at', { withTimezone: true }),
  // F0-D6d (migração 20261128180000): event.created do último evento de assinatura aplicado.
  lastStripeEventAt: timestamp('last_stripe_event_at', { withTimezone: true }),
  paidUntil: timestamp('paid_until', { withTimezone: true }),
  metadata: jsonb('metadata').notNull().default({}),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_subscriptions_tenant_id').on(table.tenantId),
  index('idx_subscriptions_company_id').on(table.companyId),
  index('idx_subscriptions_customer_id').on(table.billingCustomerId),
  index('idx_subscriptions_plan_id').on(table.planId),
  index('idx_subscriptions_status').on(table.status),
  uniqueIndex('uq_subscriptions_stripe_subscription_id').on(table.stripeSubscriptionId),
]);

export const subscriptionItems = pgTable('subscription_items', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  subscriptionId: uuid('subscription_id').notNull(),
  stripeSubscriptionItemId: text('stripe_subscription_item_id'),
  stripePriceId: text('stripe_price_id').notNull(),
  quantity: integer('quantity').notNull().default(1),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_subscription_items_tenant_id').on(table.tenantId),
  index('idx_subscription_items_company_id').on(table.companyId),
  index('idx_subscription_items_subscription_id').on(table.subscriptionId),
  uniqueIndex('uq_subscription_items_stripe_item_id').on(table.stripeSubscriptionItemId),
]);

export const licenses = pgTable('licenses', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  subscriptionId: uuid('subscription_id'),
  status: text('status').notNull(),
  startsAt: timestamp('starts_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  gracePeriodEndsAt: timestamp('grace_period_ends_at', { withTimezone: true }),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_licenses_tenant_id').on(table.tenantId),
  index('idx_licenses_company_id').on(table.companyId),
  index('idx_licenses_subscription_id').on(table.subscriptionId),
  index('idx_licenses_status').on(table.status),
]);

export const invoiceHistory = pgTable('invoice_history', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  subscriptionId: uuid('subscription_id'),
  stripeInvoiceId: text('stripe_invoice_id'),
  status: text('status').notNull(),
  amountDue: numeric('amount_due', { precision: 12, scale: 2 }),
  amountPaid: numeric('amount_paid', { precision: 12, scale: 2 }),
  currency: text('currency'),
  invoiceUrl: text('invoice_url'),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_invoice_history_tenant_id').on(table.tenantId),
  index('idx_invoice_history_company_id').on(table.companyId),
  index('idx_invoice_history_subscription_id').on(table.subscriptionId),
  index('idx_invoice_history_status').on(table.status),
  uniqueIndex('uq_invoice_history_stripe_invoice_id').on(table.stripeInvoiceId),
]);

export const billingEvents = pgTable('billing_events', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  eventType: text('event_type').notNull(),
  status: text('status').notNull(),
  reasonCode: text('reason_code'),
  metadata: jsonb('metadata').notNull().default({}),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_billing_events_tenant_id').on(table.tenantId),
  index('idx_billing_events_company_id').on(table.companyId),
  index('idx_billing_events_event_type').on(table.eventType),
  index('idx_billing_events_status').on(table.status),
  index('idx_billing_events_created_at').on(table.createdAt),
]);

export const webhookEvents = pgTable('webhook_events', {
  id: uuid('id').primaryKey(),
  stripeEventId: text('stripe_event_id').notNull(),
  eventType: text('event_type').notNull(),
  status: text('status').notNull(),
  payloadHash: text('payload_hash').notNull(),
  errorCode: text('error_code'),
  processedAt: timestamp('processed_at', { withTimezone: true }),
  checkoutSessionId: text('checkout_session_id'),
  resolution: text('resolution'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('uq_webhook_events_stripe_event_id').on(table.stripeEventId),
  index('idx_webhook_events_event_type').on(table.eventType),
  index('idx_webhook_events_status').on(table.status),
  index('idx_webhook_events_created_at').on(table.createdAt),
]);

export const usageCounters = pgTable('usage_counters', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  featureKey: text('feature_key').notNull(),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  periodEnd: timestamp('period_end', { withTimezone: true }).notNull(),
  quantity: integer('quantity').notNull().default(0),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_usage_counters_tenant_id').on(table.tenantId),
  index('idx_usage_counters_company_id').on(table.companyId),
  index('idx_usage_counters_feature_key').on(table.featureKey),
  uniqueIndex('uq_usage_counters_scope_period_feature').on(
    table.tenantId,
    table.companyId,
    table.featureKey,
    table.periodStart,
    table.periodEnd,
  ),
]);

export const paymentAttempts = pgTable('payment_attempts', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id'),
  subscriptionId: uuid('subscription_id'),
  stripePaymentIntentId: text('stripe_payment_intent_id'),
  status: text('status').notNull(),
  failureCode: text('failure_code'),
  amount: numeric('amount', { precision: 12, scale: 2 }),
  currency: text('currency'),
  createdBy: text('created_by'),
  updatedBy: text('updated_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_payment_attempts_tenant_id').on(table.tenantId),
  index('idx_payment_attempts_company_id').on(table.companyId),
  index('idx_payment_attempts_subscription_id').on(table.subscriptionId),
  index('idx_payment_attempts_status').on(table.status),
  uniqueIndex('uq_payment_attempts_stripe_payment_intent_id').on(table.stripePaymentIntentId),
]);

export const subscriptionAudit = pgTable('subscription_audit', {
  id: uuid('id').primaryKey(),
  tenantId: text('tenant_id').notNull(),
  companyId: text('company_id').notNull(),
  subscriptionId: uuid('subscription_id'),
  action: text('action').notNull(),
  status: text('status').notNull(),
  reasonCode: text('reason_code'),
  metadata: jsonb('metadata').notNull().default({}),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (table) => [
  index('idx_subscription_audit_tenant_id').on(table.tenantId),
  index('idx_subscription_audit_company_id').on(table.companyId),
  index('idx_subscription_audit_subscription_id').on(table.subscriptionId),
  index('idx_subscription_audit_action').on(table.action),
  index('idx_subscription_audit_created_at').on(table.createdAt),
]);

export type BillingCustomerRow = typeof billingCustomers.$inferSelect;
export type BillingPlanRow = typeof plans.$inferSelect;
export type PlanFeatureRow = typeof planFeatures.$inferSelect;
export type FeatureFlagRow = typeof featureFlags.$inferSelect;
export type SubscriptionRow = typeof subscriptions.$inferSelect;
