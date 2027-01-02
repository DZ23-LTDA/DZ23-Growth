import { randomUUID } from 'node:crypto';

import { selectLicenseSubscription } from '../licenses/subscription-selection.js';

import { createBillingPlanFeatures } from '../plans/billing-plan.catalog.js';
import { movementReplaces, paymentReversedAt } from '../payment-movements.js';
import { markerReplaces } from '../subscription-marker.js';
import { PLAN_DISPLAY_NAMES, PLAN_LIMITS } from '../../../../shared/src/plan-matrix.js';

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

type StorageReservation = { kib: number; status: 'reserved' | 'confirmed' | 'released'; expiresAt: Date };

const nowIso = () => new Date().toISOString();

export type InMemoryBillingRepositoryData = {
  plans?: BillingPlan[];
  planFeatures?: PlanFeature[];
  customers?: BillingCustomer[];
  subscriptions?: BillingSubscription[];
  featureFlags?: FeatureFlag[];
  events?: BillingEventRecord[];
  webhookEvents?: WebhookEventRecord[];
};

export class InMemoryBillingRepository implements BillingRepository {
  private readonly plans = new Map<string, BillingPlan>();
  private readonly planFeatures: PlanFeature[];
  private readonly customers = new Map<string, BillingCustomer>();
  private readonly subscriptions = new Map<string, BillingSubscription>();
  private readonly featureFlags = new Map<string, FeatureFlag>();
  private readonly events = new Map<string, BillingEventRecord>();
  private readonly usage = new Map<string, number>();
  private readonly storage = new Map<string, Map<string, StorageReservation>>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly webhookEvents = new Map<string, WebhookEventRecord>();
  /** F0-D6f: instante da reserva de cada evento ainda em processamento. */
  private readonly webhookClaims = new Map<string, Date>();
  /** F0-D6g: token da reserva atual de cada evento (como webhook_events.claim_token). */
  private readonly webhookClaimTokens = new Map<string, string>();
  private readonly tombstones = new Map<string, SubscriptionTombstone>();
  private readonly movements = new Map<string, PaymentMovement>();
  private readonly planIntents = new Map<string, PlanIntent>();

  constructor(data: InMemoryBillingRepositoryData = {}) {
    for (const plan of data.plans ?? defaultPlans()) {
      this.plans.set(plan.id, plan);
    }
    this.planFeatures = data.planFeatures ?? defaultPlanFeatures([...this.plans.values()]);
    for (const customer of data.customers ?? []) {
      this.customers.set(customerKey(customer.tenantId, customer.companyId), customer);
    }
    for (const subscription of data.subscriptions ?? []) {
      this.subscriptions.set(subscription.id, subscription);
    }
    for (const flag of data.featureFlags ?? []) {
      this.featureFlags.set(featureKey(flag.tenantId, flag.companyId, flag.featureKey), flag);
    }
    for (const event of data.events ?? []) {
      this.events.set(event.id, event);
    }
    for (const event of data.webhookEvents ?? []) {
      this.webhookEvents.set(event.stripeEventId, event);
    }
  }

  async getPlanByCode(code: string): Promise<BillingPlan | undefined> {
    return [...this.plans.values()].find((plan) => plan.code === code && !plan.deletedAt);
  }

  async getPlanById(planId: string): Promise<BillingPlan | undefined> {
    const plan = this.plans.get(planId);
    return plan && !plan.deletedAt ? plan : undefined;
  }

  async listPlans(): Promise<BillingPlan[]> {
    return [...this.plans.values()].filter((plan) => !plan.deletedAt);
  }

  async upsertPlan(planItem: BillingPlan): Promise<BillingPlan> {
    const existing = [...this.plans.values()].find((item) => item.code === planItem.code);
    const saved = existing ? { ...planItem, id: existing.id, createdAt: existing.createdAt } : planItem;
    this.plans.set(saved.id, saved);
    return saved;
  }

  async listPlanFeatures(planId: string): Promise<PlanFeature[]> {
    return this.planFeatures.filter((feature) => feature.planId === planId && !feature.deletedAt);
  }

  async upsertPlanFeature(featureItem: PlanFeature): Promise<PlanFeature> {
    const index = this.planFeatures.findIndex((item) =>
      item.planId === featureItem.planId && item.featureKey === featureItem.featureKey);
    if (index >= 0) {
      const existing = this.planFeatures[index]!;
      const saved = { ...featureItem, id: existing.id, createdAt: existing.createdAt };
      this.planFeatures[index] = saved;
      return saved;
    }

    this.planFeatures.push(featureItem);
    return featureItem;
  }

  async getCustomerByCompany(tenantId: string, companyId: string): Promise<BillingCustomer | undefined> {
    return this.customers.get(customerKey(tenantId, companyId));
  }

  async saveCustomer(customer: BillingCustomer): Promise<BillingCustomer> {
    this.customers.set(customerKey(customer.tenantId, customer.companyId), customer);
    return customer;
  }

  async getActiveSubscription(input: LicenseValidationInput): Promise<BillingSubscription | undefined> {
    // F0-G (B4): mesma escolha do repositório Drizzle (selectLicenseSubscription).
    return selectLicenseSubscription([...this.subscriptions.values()]
      .filter((subscription) =>
        subscription.tenantId === input.tenantId
        && subscription.companyId === input.companyId
        && !subscription.deletedAt)
      .map((subscription) => {
        const reversedAt = paymentReversedAt([...this.movements.values()]
          .filter((item) => item.stripeSubscriptionId === subscription.stripeSubscriptionId));
        return reversedAt ? { ...subscription, paymentReversedAt: reversedAt } : subscription;
      }), input.now);
  }

  async listSubscriptions(input: { tenantId: string; companyId: string }): Promise<BillingSubscription[]> {
    return [...this.subscriptions.values()]
      .filter((item) => item.tenantId === input.tenantId && item.companyId === input.companyId && !item.deletedAt)
      .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  }

  async recordPaymentMovement(movement: PaymentMovement): Promise<void> {
    const key = `${movement.kind}|${movement.reference}`;
    if (movementReplaces(this.movements.get(key), movement)) this.movements.set(key, movement);
  }

  async listPaymentMovements(stripeSubscriptionId: string): Promise<PaymentMovement[]> {
    return [...this.movements.values()].filter((item) => item.stripeSubscriptionId === stripeSubscriptionId);
  }

  async getPlanIntent(stripeSubscriptionId: string): Promise<PlanIntent | undefined> {
    return this.planIntents.get(stripeSubscriptionId);
  }

  async savePlanIntent(intent: PlanIntent): Promise<void> {
    this.planIntents.set(intent.stripeSubscriptionId, intent);
  }

  /** A fila da rotina é do banco (list_companies_for_payment_check); em memória não há rotina. */
  async markPaymentChecked(): Promise<void> {}

  async recordPaymentRelease(trail: PaymentReleaseTrail): Promise<void> {
    await this.recordBillingEvent(trail);
  }

  /** Em memória não há empresas nem membros para contar; a soma do grupo é provada no Postgres. */
  async groupUsage(): Promise<number> {
    return 0;
  }

  async listSubscribedCompanyIds(input: { tenantId: string; companyId: string }): Promise<string[]> {
    return [...new Set([...this.subscriptions.values()]
      .filter((item) => item.tenantId === input.tenantId && !item.deletedAt).map((item) => item.companyId))].sort();
  }

  async getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<BillingSubscription | undefined> {
    return [...this.subscriptions.values()].find((subscription) =>
      subscription.stripeSubscriptionId === stripeSubscriptionId && !subscription.deletedAt);
  }

  async getSubscriptionById(input: { tenantId: string; companyId: string; subscriptionId: string }): Promise<BillingSubscription | undefined> {
    const subscription = this.subscriptions.get(input.subscriptionId);
    return subscription && subscription.tenantId === input.tenantId && subscription.companyId === input.companyId && !subscription.deletedAt
      ? subscription
      : undefined;
  }

  async recordSubscriptionTombstone(tombstone: SubscriptionTombstone): Promise<void> {
    const existing = this.tombstones.get(tombstone.stripeSubscriptionId);
    if (!markerReplaces(existing, tombstone)) return;
    this.tombstones.set(tombstone.stripeSubscriptionId, existing ? { ...tombstone, createdAt: existing.createdAt } : tombstone);
  }

  async getSubscriptionTombstone(stripeSubscriptionId: string): Promise<SubscriptionTombstone | undefined> {
    return this.tombstones.get(stripeSubscriptionId);
  }

  async saveSubscription(subscription: BillingSubscription): Promise<BillingSubscription> {
    // F0-D6g: como o índice único uq_subscriptions_stripe_subscription_id do Postgres.
    if (subscription.stripeSubscriptionId) {
      for (const other of this.subscriptions.values()) {
        if (other.id !== subscription.id && other.stripeSubscriptionId === subscription.stripeSubscriptionId) {
          throw new BillingSubscriptionStripeIdConflictError();
        }
      }
    }
    // F0-D6e: como no Postgres (GREATEST), o último instante aplicado nunca some nem volta.
    const lastStripeEventAt = latestIso(this.subscriptions.get(subscription.id)?.lastStripeEventAt, subscription.lastStripeEventAt);
    const { paymentReversedAt: _computed, ...stored } = subscription;
    const saved = { ...stored, ...(lastStripeEventAt ? { lastStripeEventAt } : {}) };
    this.subscriptions.set(subscription.id, saved);
    return saved;
  }

  async updateSubscriptionStatus(input: SubscriptionStatusUpdate): Promise<BillingSubscription | undefined> {
    const subscription = this.subscriptions.get(input.subscriptionId);
    if (
      !subscription
      || subscription.tenantId !== input.tenantId
      || subscription.companyId !== input.companyId
      || subscription.deletedAt
    ) {
      return undefined;
    }

    const now = nowIso();
    const { paidUntil, ...rest } = subscription;
    const updated = {
      ...rest,
      ...(paidUntil && !input.waivePaidTime ? { paidUntil } : {}),
      status: input.status,
      ...(input.cancelAtPeriodEnd === undefined ? {} : { cancelAtPeriodEnd: input.cancelAtPeriodEnd }),
      ...(input.status === 'canceled' ? { canceledAt: now } : {}),
      updatedAt: now,
    };
    this.subscriptions.set(input.subscriptionId, updated);
    return updated;
  }

  async enableFeature(flag: FeatureFlag): Promise<FeatureFlag> {
    this.featureFlags.set(featureKey(flag.tenantId, flag.companyId, flag.featureKey), flag);
    return flag;
  }

  async disableFeature(
    tenantId: string,
    companyId: string | undefined,
    feature: string,
  ): Promise<FeatureFlag | undefined> {
    const key = featureKey(tenantId, companyId, feature);
    const existing = this.featureFlags.get(key);
    if (!existing) {
      return undefined;
    }

    const updated = { ...existing, enabled: false, updatedAt: nowIso() };
    this.featureFlags.set(key, updated);
    return updated;
  }

  async hasFeature(tenantId: string, companyId: string | undefined, feature: string): Promise<boolean> {
    return this.featureFlags.get(featureKey(tenantId, companyId, feature))?.enabled === true;
  }

  async listFeatures(tenantId: string, companyId?: string): Promise<FeatureFlag[]> {
    return [...this.featureFlags.values()]
      .filter((flag) =>
        flag.tenantId === tenantId
        && !flag.deletedAt
        && (flag.companyId === undefined || flag.companyId === companyId))
      // A mesma ordem do banco. Aqui as chaves são únicas por construção (o
      // Map é indexado por tenant, empresa e feature) e no banco há índice
      // único equivalente, então isto nunca desempata nada hoje — existe para
      // que o repositório e o banco não divirjam se a restrição mudar.
      .sort((a, b) => {
        const recencia = (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '');
        if (recencia !== 0) return recencia;
        return Number(a.enabled) - Number(b.enabled);
      });
  }

  async consumeUsage(input: UsageConsumptionInput): Promise<UsageConsumptionResult> {
    const key = usageKey(input);
    const current = this.usage.get(key) ?? 0;
    const next = current + input.amount;
    if (input.limit >= 0 && next > input.limit) return { allowed: false, quantity: current };
    this.usage.set(key, next);
    return { allowed: true, quantity: next };
  }

  async releaseUsage(input: UsageCounterKey & { amount: number }): Promise<{ quantity: number }> {
    const key = usageKey(input);
    const current = this.usage.get(key);
    if (current === undefined) return { quantity: 0 };
    const next = Math.max(0, current - input.amount);
    this.usage.set(key, next);
    return { quantity: next };
  }

  async readUsage(input: UsageCounterKey): Promise<number> {
    return this.usage.get(usageKey(input)) ?? 0;
  }

  // Cada operação de armazenamento roda sem await no meio: no Node isso já é
  // atômico, como a trava por empresa no Postgres.
  async reserveStorage(input: StorageReservationInput & { expiresAt: Date }): Promise<StorageReservationResult> {
    const company = this.storageOf(input);
    const existing = company.get(input.resourceKey);
    if (existing && counts(existing, input.now)) {
      if (existing.status === 'reserved' && existing.expiresAt < input.expiresAt) existing.expiresAt = input.expiresAt;
      return { allowed: true, usedKib: usedKib(company, input.now) };
    }
    const used = usedKib(company, input.now);
    if (input.limitKib >= 0 && used + input.kib > input.limitKib) return { allowed: false, usedKib: used };
    company.set(input.resourceKey, { kib: input.kib, status: 'reserved', expiresAt: input.expiresAt });
    return { allowed: true, usedKib: used + input.kib };
  }

  // F0-D6f: confirmar e devolver com guarda (onlyIf/unless) esperam a guarda; a trava da
  // empresa (como no Postgres) impede que a guarda e a gravação intercalem com a outra.
  async confirmStorage(input: StorageConfirmInput): Promise<StorageConfirmResult> {
    return this.withStorageLock(input, async () => {
      const company = this.storageOf(input);
      // F0-D6g: barrado pela guarda = nada confirmado (`skipped`), não limite atingido.
      if (input.onlyIf && !(await input.onlyIf())) return { allowed: false, skipped: true, usedKib: usedKib(company, input.now) };
      const existing = company.get(input.resourceKey);
      if (existing && counts(existing, input.now)) {
        existing.status = 'confirmed';
        return { allowed: true, usedKib: usedKib(company, input.now) };
      }
      const used = usedKib(company, input.now);
      if (input.limitKib >= 0 && used + input.kib > input.limitKib) return { allowed: false, usedKib: used };
      company.set(input.resourceKey, { kib: input.kib, status: 'confirmed', expiresAt: input.now });
      return { allowed: true, usedKib: used + input.kib };
    });
  }

  async releaseStorage(input: StorageReleaseInput): Promise<{ usedKib: number }> {
    return this.withStorageLock(input, async () => {
      const company = this.storageOf(input);
      if (input.unless && await input.unless()) return { usedKib: usedKib(company, input.now) };
      const existing = company.get(input.resourceKey);
      if (existing) existing.status = 'released';
      return { usedKib: usedKib(company, input.now) };
    });
  }

  private withStorageLock<T>(scope: { tenantId: string; companyId: string }, fn: () => Promise<T>): Promise<T> {
    return this.withMemoryLock(['storage', scope.tenantId, scope.companyId].join('|'), fn);
  }

  async storageUsage(input: { tenantId: string; companyId: string; now: Date }): Promise<number> {
    return usedKib(this.storageOf(input), input.now);
  }

  async withUsageLock<T>(input: { tenantId: string; companyId: string; lockKey: string }, fn: () => Promise<T>): Promise<T> {
    return this.withMemoryLock([input.tenantId, input.companyId, input.lockKey].join('|'), fn);
  }

  private async withMemoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(() => undefined, () => undefined);
    this.locks.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    }
  }

  /** F0-D6f: a chave é só o id Stripe (como no Postgres): com ou sem escopo, a mesma trava. */
  async withSubscriptionLock<T>(input: SubscriptionLockKey, fn: () => Promise<T>): Promise<T> {
    return this.withMemoryLock(`stripe-subscription|${input.stripeSubscriptionId}`, fn);
  }

  private storageOf(scope: { tenantId: string; companyId: string }): Map<string, StorageReservation> {
    const key = customerKey(scope.tenantId, scope.companyId);
    let company = this.storage.get(key);
    if (!company) {
      company = new Map();
      this.storage.set(key, company);
    }
    return company;
  }

  async recordBillingEvent(event: BillingEventRecord): Promise<BillingEventRecord> {
    this.events.set(event.id, event);
    return event;
  }

  async getCheckoutEvent(checkoutSessionId: string): Promise<BillingEventRecord | undefined> {
    return [...this.events.values()]
      .filter((event) => (
        event.eventType === 'checkout_session_created'
        || event.eventType === 'public_checkout_session_created'
        ) && (event.metadata.checkoutSessionId === checkoutSessionId
          || event.metadata.providerCorrelationId === checkoutSessionId))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
    }

    async getLatestCheckoutEvent(tenantId: string, companyId: string): Promise<BillingEventRecord | undefined> {
      return this.latestCheckout((event) => event.eventType === 'checkout_session_created' && event.tenantId === tenantId && event.companyId === companyId);
    }

  async getLatestPublicCheckout(ownerEmail: string): Promise<OpenedCheckout | undefined> {
    const latest = this.latestCheckout((event) => event.eventType === 'public_checkout_session_created' && event.metadata.ownerEmail === ownerEmail);
    return latest && { checkoutSessionId: String(latest.metadata.checkoutSessionId), createdAt: latest.createdAt };
  }

  /** Como a transação do Postgres: sem await entre comparar e gravar. */
  async recordCurrentCheckout(event: BillingEventRecord, previous: string | undefined): Promise<boolean> {
    const latest = event.companyId
      ? this.latestCheckout((item) => item.eventType === 'checkout_session_created' && item.tenantId === event.tenantId && item.companyId === event.companyId)
      : this.latestCheckout((item) => item.eventType === 'public_checkout_session_created' && item.metadata.ownerEmail === event.metadata.ownerEmail);
    if (latest?.metadata.checkoutSessionId !== previous) return false;
    this.events.set(event.id, event);
    return true;
  }

  private latestCheckout(wanted: (event: BillingEventRecord) => boolean): BillingEventRecord | undefined {
    return [...this.events.values()].filter(wanted).reverse().sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  }

  async getWebhookEvent(stripeEventId: string): Promise<WebhookEventRecord | undefined> {
    return this.webhookEvents.get(stripeEventId);
  }

  async recordWebhookEvent(event: WebhookEventRecord): Promise<WebhookEventRecord> {
    this.webhookEvents.set(event.stripeEventId, event);
    if (event.status !== 'received') this.clearClaim(event.stripeEventId);
    return event;
  }

  /** F0-D6g: como o UPDATE ... WHERE claim_token do Postgres; sem await no meio, atômico no Node. */
  async completeWebhookEvent(input: WebhookEventCompletion): Promise<boolean> {
    const { stripeEventId } = input.record;
    const reserved = this.webhookEvents.get(stripeEventId);
    if (reserved?.status !== 'received' || this.webhookClaimTokens.get(stripeEventId) !== input.token) {
      return false;
    }
    if (input.trail) await this.recordPaymentRelease(input.trail);
    // F0-D6h: como o UPDATE do Postgres, a conclusão mantém o id e a criação da linha reservada.
    this.webhookEvents.set(stripeEventId, { ...input.record, id: reserved.id, createdAt: reserved.createdAt, ...(reserved.checkoutSessionId ? { checkoutSessionId: reserved.checkoutSessionId } : {}) });
    this.clearClaim(stripeEventId);
    return true;
  }

  private clearClaim(stripeEventId: string): void {
    this.webhookClaims.delete(stripeEventId);
    this.webhookClaimTokens.delete(stripeEventId);
  }

  /** F0-D6f: como o INSERT ... ON CONFLICT do Postgres; sem await no meio, atômico no Node. */
  async claimWebhookEvent(input: WebhookEventClaimInput): Promise<WebhookEventClaim> {
    const existing = this.webhookEvents.get(input.stripeEventId);
    if (existing && existing.status !== 'received' && !(input.retryFailed && existing.status === 'failed')) return { claimed: false, existing };
    if (existing?.resolution) return { claimed: false, existing };
    const claimedAt = this.webhookClaims.get(input.stripeEventId);
    if (existing && claimedAt && claimedAt.getTime() > input.now.getTime() - input.staleAfterSeconds * 1000) {
      return { claimed: false, existing };
    }
    this.webhookEvents.set(input.stripeEventId, {
      id: existing?.id ?? randomUUID(),
      stripeEventId: input.stripeEventId,
      eventType: input.eventType,
      status: 'received',
      payloadHash: input.payloadHash,
      createdAt: existing?.createdAt ?? input.now.toISOString(),
      ...(existing?.checkoutSessionId ?? input.checkoutSessionId ? { checkoutSessionId: existing?.checkoutSessionId ?? input.checkoutSessionId! } : {}),
    });
    const token = randomUUID();
    if (input.trail) this.events.set(input.trail.id, input.trail);
    this.webhookClaims.set(input.stripeEventId, input.now);
    this.webhookClaimTokens.set(input.stripeEventId, token);
    return { claimed: true, token };
  }

  async releaseWebhookEventClaim(stripeEventId: string, token: string): Promise<void> {
    if (this.webhookEvents.get(stripeEventId)?.status === 'received' && this.webhookClaimTokens.get(stripeEventId) === token) {
      this.clearClaim(stripeEventId);
    }
  }

  async closeUnreleasedPayment(input: ClosePaymentInput): Promise<boolean> {
    const event = this.webhookEvents.get(input.stripeEventId);
    if (!event || event.status === 'processed' || event.resolution) return false;
    await this.recordPaymentRelease(input.trail);
    for (const item of this.webhookEvents.values()) {
      const same = item === event || (event.checkoutSessionId !== undefined && item.checkoutSessionId === event.checkoutSessionId);
      if (same && item.status !== 'processed' && !item.resolution) this.webhookEvents.set(item.stripeEventId, { ...item, resolution: input.resolution });
    }
    return true;
  }
}

function usageKey(input: UsageCounterKey): string {
  return [input.tenantId, input.companyId, input.featureKey, input.periodStart, input.periodEnd].join('|');
}

function counts(reservation: StorageReservation, now: Date): boolean {
  return reservation.status === 'confirmed' || (reservation.status === 'reserved' && reservation.expiresAt > now);
}

function usedKib(company: Map<string, StorageReservation>, now: Date): number {
  let total = 0;
  for (const reservation of company.values()) if (counts(reservation, now)) total += reservation.kib;
  return total;
}

function latestIso(left: string | undefined, right: string | undefined): string | undefined {
  if (!left) return right;
  if (!right) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
}

function customerKey(tenantId: string, companyId: string): string {
  return `${tenantId}:${companyId}`;
}

function featureKey(tenantId: string, companyId: string | undefined, feature: string): string {
  return `${tenantId}:${companyId ?? '*'}:${feature}`;
}

function defaultPlans(): BillingPlan[] {
  const createdAt = nowIso();
  // Os limites vêm da matriz comercial (D18); antes eram escritos à mão aqui.
  return [
    plan('starter', PLAN_DISPLAY_NAMES.starter, createdAt, { ...PLAN_LIMITS.starter }),
    plan('professional', PLAN_DISPLAY_NAMES.professional, createdAt, { ...PLAN_LIMITS.professional }),
    plan('business', PLAN_DISPLAY_NAMES.business, createdAt, { ...PLAN_LIMITS.business }),
    plan('enterprise', PLAN_DISPLAY_NAMES.enterprise, createdAt, { ...PLAN_LIMITS.enterprise }),
  ];
}

function plan(code: BillingPlan['code'], name: string, createdAt: string, limits: Record<string, number>): BillingPlan {
  return {
    id: randomUUID(),
    code,
    name,
    status: 'active',
    limits,
    permissions: [],
    createdAt,
    updatedAt: createdAt,
  };
}

/**
 * Delegates to the one place the entitlement rules live.
 *
 * This used to restate all fifteen of them — a second, independent copy that
 * had to be kept in step by hand with billing-plan.catalog.ts. Two lists of the
 * same rules is how a plan ends up granting one thing in memory and another in
 * production.
 */
function defaultPlanFeatures(plans: BillingPlan[]): PlanFeature[] {
  return plans.flatMap((planItem) => createBillingPlanFeatures(planItem));
}

