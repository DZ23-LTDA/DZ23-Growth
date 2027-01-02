import type {
  BillingCustomer,
  BillingPlan,
  BillingSubscription,
  FeatureFlag,
  LicenseValidationInput,
  PlanFeature,
} from '../billing.types.js';
import type { PaymentMovement } from '../payment-movements.js';
import type { PlanIntent } from '../subscriptions/plan-entitlement.js';
import type {
  BillingEventRecord,
  BillingRepository,
  StorageConfirmInput,
  StorageConfirmResult,
  StorageReleaseInput,
  StorageReservationInput,
  StorageReservationResult,
  SubscriptionLockKey,
  SubscriptionStatusUpdate,
  SubscriptionTombstone,
  UsageConsumptionInput,
  GroupUsageInput,
  UsageConsumptionResult,
  UsageCounterKey,
  ClosePaymentInput,
  OpenedCheckout,
  PaymentReleaseTrail,
  WebhookEventClaim,
  WebhookEventClaimInput,
  WebhookEventCompletion,
  WebhookEventRecord,
} from './billing.repository.js';
import { BillingSubscriptionStripeIdConflictError } from './billing.repository.js';

export class BillingUnavailableError extends Error {
  readonly code = 'BILLING_UNAVAILABLE';
  readonly statusCode = 503;

  constructor(message = 'Não foi possível ler os dados da assinatura agora. Tente de novo em instantes.') {
    super(message);
    this.name = 'BillingUnavailableError';
  }
}

export type BillingPersistenceClient = BillingRepository;

export class DrizzleBillingRepository implements BillingRepository {
  constructor(private readonly client: BillingPersistenceClient) {}

  async getPlanById(planId: string): Promise<BillingPlan | undefined> {
    try {
      return await this.client.getPlanById(planId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getPlanByCode(code: string): Promise<BillingPlan | undefined> {
    try {
      return await this.client.getPlanByCode(code);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listPlans(): Promise<BillingPlan[]> {
    try {
      return await this.client.listPlans();
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async upsertPlan(plan: BillingPlan): Promise<BillingPlan> {
    try {
      return await this.client.upsertPlan(plan);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listPlanFeatures(planId: string): Promise<PlanFeature[]> {
    try {
      return await this.client.listPlanFeatures(planId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async upsertPlanFeature(feature: PlanFeature): Promise<PlanFeature> {
    try {
      return await this.client.upsertPlanFeature(feature);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getCustomerByCompany(tenantId: string, companyId: string): Promise<BillingCustomer | undefined> {
    try {
      return await this.client.getCustomerByCompany(tenantId, companyId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async saveCustomer(customer: BillingCustomer): Promise<BillingCustomer> {
    try {
      return await this.client.saveCustomer(customer);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listSubscriptions(input: { tenantId: string; companyId: string }): Promise<BillingSubscription[]> {
    try {
      return await this.client.listSubscriptions(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getActiveSubscription(input: LicenseValidationInput): Promise<BillingSubscription | undefined> {
    try {
      return await this.client.getActiveSubscription(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async consumeUsage(input: UsageConsumptionInput): Promise<UsageConsumptionResult> {
    try {
      return await this.client.consumeUsage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async releaseUsage(input: UsageCounterKey & { amount: number }): Promise<{ quantity: number }> {
    try {
      return await this.client.releaseUsage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async readUsage(input: UsageCounterKey): Promise<number> {
    try {
      return await this.client.readUsage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async reserveStorage(input: StorageReservationInput & { expiresAt: Date }): Promise<StorageReservationResult> {
    try {
      return await this.client.reserveStorage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async confirmStorage(input: StorageConfirmInput): Promise<StorageConfirmResult> {
    try {
      return await this.client.confirmStorage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async releaseStorage(input: StorageReleaseInput): Promise<{ usedKib: number }> {
    try {
      return await this.client.releaseStorage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async storageUsage(input: { tenantId: string; companyId: string; now: Date }): Promise<number> {
    try {
      return await this.client.storageUsage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  /** Erro de dentro de `fn` (402 do limite, erro da rota) sobe como veio; só o do banco vira 503. */
  async withUsageLock<T>(input: { tenantId: string; companyId: string; lockKey: string }, fn: () => Promise<T>): Promise<T> {
    const fromCallback = new WeakSet<object>();
    try {
      return await this.client.withUsageLock(input, async () => {
        try {
          return await fn();
        } catch (error) {
          if (typeof error === 'object' && error !== null) fromCallback.add(error);
          throw error;
        }
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && fromCallback.has(error)) throw error;
      throw normalizeBillingError(error);
    }
  }

  /** F0-D6e: como withUsageLock — erro de dentro de `fn` sobe como veio; só o do banco vira 503. */
  async withSubscriptionLock<T>(input: SubscriptionLockKey, fn: () => Promise<T>): Promise<T> {
    const fromCallback = new WeakSet<object>();
    try {
      return await this.client.withSubscriptionLock(input, async () => {
        try {
          return await fn();
        } catch (error) {
          if (typeof error === 'object' && error !== null) fromCallback.add(error);
          throw error;
        }
      });
    } catch (error) {
      if (typeof error === 'object' && error !== null && fromCallback.has(error)) throw error;
      throw normalizeBillingError(error);
    }
  }

  async getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<BillingSubscription | undefined> {
    try {
      return await this.client.getSubscriptionByStripeId(stripeSubscriptionId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getSubscriptionById(input: { tenantId: string; companyId: string; subscriptionId: string }): Promise<BillingSubscription | undefined> {
    try {
      return await this.client.getSubscriptionById(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordSubscriptionTombstone(tombstone: SubscriptionTombstone): Promise<void> {
    try {
      await this.client.recordSubscriptionTombstone(tombstone);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getSubscriptionTombstone(stripeSubscriptionId: string): Promise<SubscriptionTombstone | undefined> {
    try {
      return await this.client.getSubscriptionTombstone(stripeSubscriptionId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordPaymentMovement(movement: PaymentMovement): Promise<void> {
    try {
      await this.client.recordPaymentMovement(movement);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listPaymentMovements(stripeSubscriptionId: string): Promise<PaymentMovement[]> {
    try {
      return await this.client.listPaymentMovements(stripeSubscriptionId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getPlanIntent(stripeSubscriptionId: string): Promise<PlanIntent | undefined> {
    try {
      return await this.client.getPlanIntent(stripeSubscriptionId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async savePlanIntent(intent: PlanIntent): Promise<void> {
    try {
      return await this.client.savePlanIntent(intent);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async markPaymentChecked(input: { tenantId: string; companyId: string; confirmed?: boolean }): Promise<void> {
    try {
      return await this.client.markPaymentChecked(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordPaymentRelease(trail: PaymentReleaseTrail): Promise<void> {
    try {
      return await this.client.recordPaymentRelease(trail);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async groupUsage(input: GroupUsageInput): Promise<number> {
    try {
      return await this.client.groupUsage(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listSubscribedCompanyIds(input: { tenantId: string; companyId: string }): Promise<string[]> {
    try {
      return await this.client.listSubscribedCompanyIds(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async saveSubscription(subscription: BillingSubscription): Promise<BillingSubscription> {
    try {
      return await this.client.saveSubscription(subscription);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async updateSubscriptionStatus(input: SubscriptionStatusUpdate): Promise<BillingSubscription | undefined> {
    try {
      return await this.client.updateSubscriptionStatus(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async enableFeature(flag: FeatureFlag): Promise<FeatureFlag> {
    try {
      return await this.client.enableFeature(flag);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async disableFeature(
    tenantId: string,
    companyId: string | undefined,
    featureKey: string,
  ): Promise<FeatureFlag | undefined> {
    try {
      return await this.client.disableFeature(tenantId, companyId, featureKey);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async hasFeature(tenantId: string, companyId: string | undefined, featureKey: string): Promise<boolean> {
    try {
      return await this.client.hasFeature(tenantId, companyId, featureKey);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async listFeatures(tenantId: string, companyId?: string): Promise<FeatureFlag[]> {
    try {
      return await this.client.listFeatures(tenantId, companyId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordBillingEvent(event: BillingEventRecord): Promise<BillingEventRecord> {
    try {
      return await this.client.recordBillingEvent(event);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getCheckoutEvent(checkoutSessionId: string): Promise<BillingEventRecord | undefined> {
    try {
      return await this.client.getCheckoutEvent(checkoutSessionId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getLatestCheckoutEvent(tenantId: string, companyId: string): Promise<BillingEventRecord | undefined> {
    try {
      return await this.client.getLatestCheckoutEvent(tenantId, companyId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getLatestPublicCheckout(ownerEmail: string): Promise<OpenedCheckout | undefined> {
    try {
      return await this.client.getLatestPublicCheckout(ownerEmail);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordCurrentCheckout(event: BillingEventRecord, previous: string | undefined): Promise<boolean> {
    try {
      return await this.client.recordCurrentCheckout(event, previous);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async getWebhookEvent(stripeEventId: string): Promise<WebhookEventRecord | undefined> {
    try {
      return await this.client.getWebhookEvent(stripeEventId);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async recordWebhookEvent(event: WebhookEventRecord): Promise<WebhookEventRecord> {
    try {
      return await this.client.recordWebhookEvent(event);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async claimWebhookEvent(input: WebhookEventClaimInput): Promise<WebhookEventClaim> {
    try {
      return await this.client.claimWebhookEvent(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async completeWebhookEvent(input: WebhookEventCompletion): Promise<boolean> {
    try {
      return await this.client.completeWebhookEvent(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async releaseWebhookEventClaim(stripeEventId: string, token: string): Promise<void> {
    try {
      await this.client.releaseWebhookEventClaim(stripeEventId, token);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }

  async closeUnreleasedPayment(input: ClosePaymentInput): Promise<boolean> {
    try {
      return await this.client.closeUnreleasedPayment(input);
    } catch (error) {
      throw normalizeBillingError(error);
    }
  }
}

function normalizeBillingError(error: unknown): Error {
  if (error instanceof BillingUnavailableError || error instanceof BillingSubscriptionStripeIdConflictError) {
    return error;
  }
  // F0-D6g: id Stripe já usado por outra assinatura (índice único) não é falha temporária.
  if (isUniqueViolation(error, 'uq_subscriptions_stripe_subscription_id')) {
    return new BillingSubscriptionStripeIdConflictError();
  }

  return new BillingUnavailableError();
}

/** Violação de índice único (23505) de `constraint`, no erro do driver ou na causa (Drizzle). */
function isUniqueViolation(error: unknown, constraint: string): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const record = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (record.code === '23505' && record.constraint === constraint) return true;
    current = record.cause;
  }
  return false;
}
