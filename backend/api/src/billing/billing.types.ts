export type BillingPlanCode = 'starter' | 'professional' | 'business' | 'enterprise';
export type BillingInterval = 'monthly' | 'sixMonth' | 'yearly';
export type BillingStatus = 'active' | 'inactive' | 'archived';
export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'unpaid'
  | 'incomplete'
  | 'incomplete_expired'
  | 'paused';
export type LicenseStatus =
  | 'active'
  | 'trialing'
  | 'grace_period'
  | 'past_due'
  | 'suspended'
  | 'expired'
  | 'canceled';
export type BillingEventType =
  | 'checkout_session_created'
  | 'public_checkout_session_created'
  | 'tenant_subscription_provisioned'
  | 'onboarding_completed'
  | 'subscription_unknown_at_provider'
  | 'portal_session_created'
  | 'plan_changed'
  | 'payment_reconciled'
  | 'subscription_canceled'
  | 'subscription_reactivated'
  | 'webhook_received'
  | 'webhook_processed'
  | 'webhook_duplicate'
  | 'webhook_failed'
  | 'license_validated'
  | 'license_denied'
  | 'license_admin_bypass'
  | 'feature_checked'
  | 'feature_denied'
  | 'subscription_scope_tag_failed'
  | 'subscription_snapshot_failed'
  | 'trial_longer_than_plan'
  | 'checkout_interval_unknown'
  | 'webhook_out_of_order_ignored'
  | 'checkout_stripe_id_conflict'
  | 'plan_limit_reached'
  | 'payment_movement_recorded'
  | 'payment_release_started'
  | 'payment_release_requested'
  | 'storage_quota_reconcile_needed';

export type BillingAuditContext = {
  requestId?: string;
  actorId?: string;
  actorRole?: string;
  tenantId: string;
  companyId?: string;
};

export type BillingCustomer = {
  id: string;
  tenantId: string;
  companyId: string;
  stripeCustomerId?: string;
  email?: string;
  name?: string;
  status: BillingStatus;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type BillingPlan = {
  id: string;
  code: BillingPlanCode;
  name: string;
  status: BillingStatus;
  stripeProductId?: string;
  stripeMonthlyPriceId?: string;
  stripeSixMonthPriceId?: string;
  stripeYearlyPriceId?: string;
  limits: Record<string, number>;
  permissions: string[];
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type PlanFeature = {
  id: string;
  planId: string;
  featureKey: string;
  enabled: boolean;
  limitValue?: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type FeatureFlag = {
  id: string;
  tenantId: string;
  companyId?: string;
  featureKey: string;
  enabled: boolean;
  source: 'plan' | 'override' | 'system';
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type BillingSubscription = {
  id: string;
  tenantId: string;
  companyId: string;
  billingCustomerId: string;
  planId: string;
  stripeSubscriptionId?: string;
  status: SubscriptionStatus;
  interval: BillingInterval;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  trialEndsAt?: string;
  canceledAt?: string;
  cancelAtPeriodEnd: boolean;
  gracePeriodEndsAt?: string;
  /**
   * F0-D6d: instante (event.created da Stripe) do último customer.subscription.*
   * aplicado. Evento mais antigo que este não muda mais a assinatura.
   */
  lastStripeEventAt?: string;
  /**
   * R-SEG-24: até quando há tempo pago, calculado das faturas que valem (plan-entitlement.ts) quando a diferença de uma troca foi devolvida ou
   * contestada alguma vez. No futuro = tem acesso, qualquer que seja o status: o que foi pago não some com a assinatura encerrada ou em atraso.
   */
  paidUntil?: string;
  /**
   * Calculado na leitura da licença (payment-movements.ts), nunca gravado na assinatura: estorno total ou
   * contestação em aberto. Presente = sem acesso, qualquer que seja o status.
   */
  paymentReversedAt?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
};

export type LicenseValidationInput = {
  tenantId: string;
  companyId: string;
  now?: Date;
};

export type LicenseValidationResult = {
  allowed: boolean;
  status: LicenseStatus;
  reasonCode: string;
  planCode?: BillingPlanCode;
  expiresAt?: string;
  gracePeriodEndsAt?: string;
};

export type FeatureCheckInput = {
  tenantId: string;
  companyId: string;
  featureKey: string;
  actorId?: string;
  actorRole?: string;
  requestId?: string;
  now?: Date;
};

export type FeatureCheckResult = {
  allowed: boolean;
  featureKey: string;
  enabled: boolean;
  source: 'plan' | 'override' | 'system' | 'admin_bypass' | 'none';
  license: LicenseValidationResult;
  reasonCode: string;
  limitValue?: number;
};

export type PlanLimitsResult = {
  allowed: boolean;
  limits: Record<string, number>;
  license: LicenseValidationResult;
  reasonCode: string;
};

export type CheckoutSessionInput = {
  tenantId: string;
  companyId: string;
  planCode: BillingPlanCode;
  interval: BillingInterval;
  successUrl: string;
  cancelUrl: string;
  audit?: BillingAuditContext;
};

export type CheckoutSessionResult = {
  checkoutSessionId: string;
  url: string;
  provider?: 'stripe';
  providerCorrelationId?: string;
};

export type PublicCheckoutSessionInput = {
  ownerEmail: string;
  ownerName: string;
  companyName: string;
  tenantSlug: string;
  companySlug: string;
  termsAcceptedAt: string;
  termsVersion: string;
  privacyAcceptedAt: string;
  privacyVersion: string;
  /** Quando o servidor recebeu o aceite (D6b). */
  consentReceivedAt?: string;
  planCode: BillingPlanCode;
  interval: BillingInterval;
  successUrl: string;
  cancelUrl: string;
  phone?: string | undefined;
  /** Reserva do teste grátis desta pessoa e empresa. Sem ela, a contratação é SEM teste. */
  trialClaimId?: string | undefined;
};

export type PublicCheckoutSessionResult = CheckoutSessionResult;

export type PortalSessionInput = {
  tenantId: string;
  companyId: string;
  returnUrl: string;
  audit?: BillingAuditContext;
};

export type PortalSessionResult = {
  portalSessionId: string;
  url: string;
};

export type StripeWebhookInput = {
  rawBody: string | Buffer;
  signatureHeader: string | undefined;
  receivedAt?: Date;
};

export type StripeWebhookResult = {
  processed: boolean;
  duplicate: boolean;
  eventId?: string;
  eventType?: string;
  status: 'processed' | 'duplicate' | 'failed';
  reasonCode?: string;
};
