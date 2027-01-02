import { FeatureFlagService } from './plans/feature-flag.service.js';
import { InvoiceService } from './invoices/invoice.service.js';
import { LicenseService } from './licenses/license.service.js';
import { type PublicCheckoutSteps, StripeCheckoutService } from './checkout/stripe-checkout.service.js';
import { StripeCustomerService } from './customers/stripe-customer.service.js';
import { StripePortalService } from './portal/stripe-portal.service.js';
import { StripeWebhookService } from './webhooks/stripe-webhook.service.js';
import { SubscriptionService } from './subscriptions/subscription.service.js';
import { PlanChangeService } from './subscriptions/plan-change.service.js';
import { PaymentCheckService } from './payments/payment-check.service.js';
import { UnconfiguredBillingCheckoutGateway } from './billing.gateway.js';
import { StripeConnectWebhookService } from './webhooks/stripe-connect-webhook.service.js';
import { PlanLimitService } from './usage/plan-limit.service.js';

import type {
  BillingPlan,
  CheckoutSessionInput,
  PublicCheckoutSessionInput,
  PortalSessionInput,
} from './billing.types.js';
import type { PaymentCheckResult } from './payments/payment-check.service.js';
import type { BillingProvisioningService } from './provisioning/index.js';
import type { BillingRepository, SubscriptionLockKey } from './repositories/index.js';
import type { BillingHealthStatus, BillingRepositoryFactory } from './repositories/index.js';
import type { PaymentMovement } from './payment-movements.js';
import type { BillingCheckoutGateway } from './billing.gateway.js';
import type { AnalyticsService } from '../analytics/index.js';

export type BillingServiceOptions = {
  checkoutGateway?: BillingCheckoutGateway;
  stripeGateway?: BillingCheckoutGateway;
  stripeWebhookSecret?: string;
  stripeConnectWebhookSecret?: string;
  provisioning?: BillingProvisioningService;
  analytics?: AnalyticsService;
};

export class BillingService {
  readonly customers: StripeCustomerService;
  readonly subscriptions: SubscriptionService;
  readonly planChanges: PlanChangeService;
  readonly licenses: LicenseService;
  readonly checkout: StripeCheckoutService;
  readonly portal: StripePortalService;
  readonly invoices: InvoiceService;
  readonly webhooks: StripeWebhookService;
  readonly payments: PaymentCheckService;
  readonly portalAllowsPlanChange: (() => Promise<boolean>) | undefined;
  readonly connectWebhooks: StripeConnectWebhookService;
  readonly features: FeatureFlagService;
  readonly limits: PlanLimitService;
  private readonly repository: BillingRepository;
  private analytics: AnalyticsService | undefined;

  constructor(
    source: BillingRepository | BillingRepositoryFactory,
    options: BillingServiceOptions = {},
  ) {
    this.repository = 'create' in source ? new BillingRepositoryProxy(source) : source;
    this.analytics = options.analytics;
    const gateway: BillingCheckoutGateway = options.checkoutGateway ?? options.stripeGateway ?? new UnconfiguredBillingCheckoutGateway();
    this.customers = new StripeCustomerService(this.repository);
    this.planChanges = new PlanChangeService(this.repository, gateway);
    this.subscriptions = new SubscriptionService(this.repository, gateway, this.planChanges);
    this.licenses = new LicenseService(this.repository);
    this.checkout = new StripeCheckoutService(this.repository, gateway, this.planChanges);
    this.portal = new StripePortalService(this.repository, gateway);
    this.invoices = new InvoiceService(this.repository);
    this.webhooks = new StripeWebhookService(
      this.repository,
      options.stripeWebhookSecret,
      options.provisioning,
      options.analytics,
      gateway.tagSubscriptionScope
        ? { tagSubscriptionScope: (input) => gateway.tagSubscriptionScope!(input) }
        : undefined,
      gateway.retrieveSubscriptionSnapshot
        ? { retrieveSubscriptionSnapshot: (id, input) => gateway.retrieveSubscriptionSnapshot!(id, input) }
        : undefined,
      gateway.resolvePaymentSubscription
        ? {
          resolvePaymentSubscription: (payment) => gateway.resolvePaymentSubscription!(payment),
          ...(gateway.stopSubscriptionRenewal ? { stopSubscriptionRenewal: (id: string) => gateway.stopSubscriptionRenewal!(id) } : {}),
          ...(gateway.listMissingReversals ? { listMissingReversals: (ids: readonly string[], known: readonly PaymentMovement[]) => gateway.listMissingReversals!(ids, known) } : {}),
          ...(gateway.resumeSubscriptionRenewal ? { resumeSubscriptionRenewal: (id: string) => gateway.resumeSubscriptionRenewal!(id) } : {}),
        }
        : undefined,
      gateway.retrieveCheckoutEvent
        ? {
          retrieveCheckoutEvent: (id, sessionId) => gateway.retrieveCheckoutEvent!(id, sessionId),
          ...(gateway.retrieveCheckoutSession ? { retrieveCheckoutSession: (sessionId: string, id: string) => gateway.retrieveCheckoutSession!(sessionId, id) } : {}),
          ...(gateway.undoCheckout ? { undoCheckout: (checkout: { checkoutSessionId: string; stripeSubscriptionId: string }) => gateway.undoCheckout!(checkout) } : {}),
        }
        : undefined,
      gateway.planChange ? this.planChanges : undefined,
      gateway.retrieveEvent ? { retrieveEvent: (id) => gateway.retrieveEvent!(id) } : undefined,
    );
    this.portalAllowsPlanChange = gateway.portalAllowsPlanChange?.bind(gateway);
    this.payments = new PaymentCheckService(this.repository, gateway, this.planChanges, this.webhooks);
    this.connectWebhooks = new StripeConnectWebhookService(
      this.repository,
      options.stripeConnectWebhookSecret,
    );
    this.features = new FeatureFlagService(this.repository);
    this.limits = new PlanLimitService(this.repository);
  }

  /**
   * O serviço de cobrança é construído antes do de analytics existir. Ligar
   * depois evita inserir um parâmetro no meio da lista posicional de
   * `buildApp` — o que deslocaria silenciosamente todos os argumentos
   * seguintes nos chamadores, inclusive nos testes.
   */
  setAnalytics(analytics: AnalyticsService): void {
    this.analytics = analytics;
    this.webhooks.setAnalytics(analytics);
  }

  listPlans(): Promise<BillingPlan[]> {
    return this.repository.listPlans();
  }

  async createCheckoutSession(input: CheckoutSessionInput) {
    const result = await this.checkout.createCheckoutSession(input);

    // Depois de criada: uma sessão que o provedor recusou não é checkout iniciado.
    this.analytics?.capture({
      name: 'checkout_started',
      identity: { tenantId: input.tenantId, companyId: input.companyId },
      properties: {
        plan_code: input.planCode,
        interval: input.interval,
        billing_provider: result.provider ?? 'stripe',
        checkout_scope: 'tenant',
        checkout_session_id: result.checkoutSessionId,
      },
      dedupeKey: `checkout:${result.checkoutSessionId}`,
    });

    return result;
  }

  async createPublicCheckoutSession(input: PublicCheckoutSessionInput, steps?: PublicCheckoutSteps) {
    const result = await this.checkout.createPublicCheckoutSession(input, steps);

    // Ainda não existe tenant. A sessão de checkout é a identidade do fluxo, e
    // é a mesma chave que reaparece em tenant_provisioned — é assim que o funil
    // liga o visitante ao cliente sem carregar e-mail ou nome para o PostHog.
    this.analytics?.capture({
      name: 'checkout_started',
      identity: { anonymousId: result.checkoutSessionId },
      properties: {
        plan_code: input.planCode,
        interval: input.interval,
        billing_provider: result.provider ?? 'stripe',
        checkout_scope: 'public',
        checkout_session_id: result.checkoutSessionId,
      },
      dedupeKey: `checkout:${result.checkoutSessionId}`,
    });

    return result;
  }

  createPortalSession(input: PortalSessionInput) {
    return this.portal.createPortalSession(input);
  }

  /** O aviso da Stripe confirma o pagamento; esta conferência é para quando ele demora ou se perde. */
  reconcilePayment(input: { tenantId: string; companyId: string }, audit?: { requestId?: string; actorId?: string }): Promise<PaymentCheckResult> {
    return this.payments.check({ tenantId: input.tenantId, companyId: input.companyId }, audit);
  }

  async health(): Promise<BillingHealthStatus | {
    status: 'ready';
    repository: 'direct';
    databaseStatus: 'disconnected';
    checkoutProvider: 'none';
    checkoutEnvironment: 'unknown';
    checkoutGateway: 'not_configured';
    stripeGateway: 'configured' | 'not_configured';
    stripeEnvironment: 'test' | 'live' | 'unknown';
    checkedAt: string;
  }> {
    if (this.repository instanceof BillingRepositoryProxy) {
      return this.repository.health();
    }

    return {
      status: 'ready',
      repository: 'direct',
      databaseStatus: 'disconnected',
      checkoutProvider: 'none',
      checkoutEnvironment: 'unknown',
      checkoutGateway: 'not_configured',
      stripeGateway: 'not_configured',
      stripeEnvironment: 'unknown',
      checkedAt: new Date().toISOString(),
    };
  }
}

export class BillingRepositoryProxy implements BillingRepository {
  constructor(private readonly factory: BillingRepositoryFactory) {}

  health(): Promise<BillingHealthStatus> {
    return this.factory.health();
  }

  async getPlanByCode(...args: Parameters<BillingRepository['getPlanByCode']>) {
    return (await this.repository()).getPlanByCode(...args);
  }

  async getPlanById(...args: Parameters<BillingRepository['getPlanById']>) {
    return (await this.repository()).getPlanById(...args);
  }

  async listPlans(...args: Parameters<BillingRepository['listPlans']>) {
    return (await this.repository()).listPlans(...args);
  }

  async upsertPlan(...args: Parameters<BillingRepository['upsertPlan']>) {
    return (await this.repository()).upsertPlan(...args);
  }

  async listPlanFeatures(...args: Parameters<BillingRepository['listPlanFeatures']>) {
    return (await this.repository()).listPlanFeatures(...args);
  }

  async upsertPlanFeature(...args: Parameters<BillingRepository['upsertPlanFeature']>) {
    return (await this.repository()).upsertPlanFeature(...args);
  }

  async getCustomerByCompany(...args: Parameters<BillingRepository['getCustomerByCompany']>) {
    return (await this.repository()).getCustomerByCompany(...args);
  }

  async saveCustomer(...args: Parameters<BillingRepository['saveCustomer']>) {
    return (await this.repository()).saveCustomer(...args);
  }

  async getActiveSubscription(...args: Parameters<BillingRepository['getActiveSubscription']>) {
    return (await this.repository()).getActiveSubscription(...args);
  }

  async getSubscriptionByStripeId(...args: Parameters<BillingRepository['getSubscriptionByStripeId']>) {
    return (await this.repository()).getSubscriptionByStripeId(...args);
  }

  async listSubscriptions(...args: Parameters<BillingRepository['listSubscriptions']>) {
    return (await this.repository()).listSubscriptions(...args);
  }

  async getSubscriptionById(...args: Parameters<BillingRepository['getSubscriptionById']>) {
    return (await this.repository()).getSubscriptionById(...args);
  }

  async recordSubscriptionTombstone(...args: Parameters<BillingRepository['recordSubscriptionTombstone']>) {
    return (await this.repository()).recordSubscriptionTombstone(...args);
  }

  async getSubscriptionTombstone(...args: Parameters<BillingRepository['getSubscriptionTombstone']>) {
    return (await this.repository()).getSubscriptionTombstone(...args);
  }

  async recordPaymentMovement(...args: Parameters<BillingRepository['recordPaymentMovement']>) {
    return (await this.repository()).recordPaymentMovement(...args);
  }

  async listPaymentMovements(...args: Parameters<BillingRepository['listPaymentMovements']>) {
    return (await this.repository()).listPaymentMovements(...args);
  }

  async getPlanIntent(...args: Parameters<BillingRepository['getPlanIntent']>) {
    return (await this.repository()).getPlanIntent(...args);
  }

  async savePlanIntent(...args: Parameters<BillingRepository['savePlanIntent']>) {
    return (await this.repository()).savePlanIntent(...args);
  }

  async markPaymentChecked(...args: Parameters<BillingRepository['markPaymentChecked']>) {
    return (await this.repository()).markPaymentChecked(...args);
  }

  async recordPaymentRelease(...args: Parameters<BillingRepository['recordPaymentRelease']>) {
    return (await this.repository()).recordPaymentRelease(...args);
  }

  async groupUsage(...args: Parameters<BillingRepository['groupUsage']>) {
    return (await this.repository()).groupUsage(...args);
  }

  async listSubscribedCompanyIds(...args: Parameters<BillingRepository['listSubscribedCompanyIds']>) {
    return (await this.repository()).listSubscribedCompanyIds(...args);
  }

  async saveSubscription(...args: Parameters<BillingRepository['saveSubscription']>) {
    return (await this.repository()).saveSubscription(...args);
  }

  async updateSubscriptionStatus(...args: Parameters<BillingRepository['updateSubscriptionStatus']>) {
    return (await this.repository()).updateSubscriptionStatus(...args);
  }

  async enableFeature(...args: Parameters<BillingRepository['enableFeature']>) {
    return (await this.repository()).enableFeature(...args);
  }

  async disableFeature(...args: Parameters<BillingRepository['disableFeature']>) {
    return (await this.repository()).disableFeature(...args);
  }

  async hasFeature(...args: Parameters<BillingRepository['hasFeature']>) {
    return (await this.repository()).hasFeature(...args);
  }

  async listFeatures(...args: Parameters<BillingRepository['listFeatures']>) {
    return (await this.repository()).listFeatures(...args);
  }

  async recordBillingEvent(...args: Parameters<BillingRepository['recordBillingEvent']>) {
    return (await this.repository()).recordBillingEvent(...args);
  }

  async getCheckoutEvent(...args: Parameters<BillingRepository['getCheckoutEvent']>) {
    return (await this.repository()).getCheckoutEvent(...args);
  }

  async getLatestCheckoutEvent(...args: Parameters<BillingRepository['getLatestCheckoutEvent']>) {
    return (await this.repository()).getLatestCheckoutEvent(...args);
  }

  async getLatestPublicCheckout(...args: Parameters<BillingRepository['getLatestPublicCheckout']>) {
    return (await this.repository()).getLatestPublicCheckout(...args);
  }

  async recordCurrentCheckout(...args: Parameters<BillingRepository['recordCurrentCheckout']>) {
    return (await this.repository()).recordCurrentCheckout(...args);
  }

  async getWebhookEvent(...args: Parameters<BillingRepository['getWebhookEvent']>) {
    return (await this.repository()).getWebhookEvent(...args);
  }

  async recordWebhookEvent(...args: Parameters<BillingRepository['recordWebhookEvent']>) {
    return (await this.repository()).recordWebhookEvent(...args);
  }

  async claimWebhookEvent(...args: Parameters<BillingRepository['claimWebhookEvent']>) {
    return (await this.repository()).claimWebhookEvent(...args);
  }

  async completeWebhookEvent(...args: Parameters<BillingRepository['completeWebhookEvent']>) {
    return (await this.repository()).completeWebhookEvent(...args);
  }

  async releaseWebhookEventClaim(...args: Parameters<BillingRepository['releaseWebhookEventClaim']>) {
    return (await this.repository()).releaseWebhookEventClaim(...args);
  }

  async closeUnreleasedPayment(...args: Parameters<BillingRepository['closeUnreleasedPayment']>) {
    return (await this.repository()).closeUnreleasedPayment(...args);
  }

  async consumeUsage(...args: Parameters<BillingRepository['consumeUsage']>) {
    return (await this.repository()).consumeUsage(...args);
  }

  async releaseUsage(...args: Parameters<BillingRepository['releaseUsage']>) {
    return (await this.repository()).releaseUsage(...args);
  }

  async readUsage(...args: Parameters<BillingRepository['readUsage']>) {
    return (await this.repository()).readUsage(...args);
  }

  async reserveStorage(...args: Parameters<BillingRepository['reserveStorage']>) {
    return (await this.repository()).reserveStorage(...args);
  }

  async confirmStorage(...args: Parameters<BillingRepository['confirmStorage']>) {
    return (await this.repository()).confirmStorage(...args);
  }

  async releaseStorage(...args: Parameters<BillingRepository['releaseStorage']>) {
    return (await this.repository()).releaseStorage(...args);
  }

  async storageUsage(...args: Parameters<BillingRepository['storageUsage']>) {
    return (await this.repository()).storageUsage(...args);
  }

  async withUsageLock<T>(input: { tenantId: string; companyId: string; lockKey: string }, fn: () => Promise<T>): Promise<T> {
    return (await this.repository()).withUsageLock(input, fn);
  }

  async withSubscriptionLock<T>(input: SubscriptionLockKey, fn: () => Promise<T>): Promise<T> {
    return (await this.repository()).withSubscriptionLock(input, fn);
  }

  private resolvedRepository?: BillingRepository;
  /** F0-D6e: chamadas simultâneas na partida esperam a mesma criação (um só portão de travas). */
  private pendingRepository: Promise<{ repository: BillingRepository; health: BillingHealthStatus }> | undefined;

  /**
   * Resolved once. The factory pings the database with `select 1` on every
   * create(), so this paid two round trips for every billing operation to answer
   * a question the next query answers by itself. Success only, so an outage does
   * not pin the service as unavailable after the database returns.
   */
  private async repository(): Promise<BillingRepository> {
    if (this.resolvedRepository) {
      return this.resolvedRepository;
    }

    this.pendingRepository ??= this.factory.create();
    let created;
    try {
      created = await this.pendingRepository;
    } finally {
      this.pendingRepository = undefined;
    }
    if (created.health.status === 'unavailable') {
      return created.repository;
    }
    this.resolvedRepository = created.repository;

    return this.resolvedRepository;
  }
}
