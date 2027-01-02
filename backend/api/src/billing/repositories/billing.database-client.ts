import { randomUUID } from 'node:crypto';

import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';

import {
  billingCustomers,
  billingEvents,
  featureFlags,
  planFeatures,
  plans,
  subscriptions,
  webhookEvents,
} from './billing.schema.js';
import { UsageLockGate } from './usage-lock-gate.js';
import { MARKER_CREATING_STATUSES, RESTRICTION } from '../subscription-marker.js';
import { selectLicenseSubscription } from '../licenses/subscription-selection.js';
import { paymentReversedAt } from '../payment-movements.js';

import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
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
import type { BillingInterval } from '../billing.types.js';
import type {
  BillingEventRecord,
  BillingRepository,
  StorageConfirmInput,
  StorageReleaseInput,
  StorageReservationInput,
  StorageReservationKey,
  StorageConfirmResult,
  StorageReservationResult,
  SubscriptionLockKey,
  SubscriptionStatusUpdate,
  SubscriptionTombstone,
  UsageConsumptionInput,
  GroupUsageInput,
  UsageConsumptionResult,
  UsageCounterKey,
  ClosePaymentInput,
  PaymentClosure,
  OpenedCheckout,
  PaymentReleaseTrail,
  WebhookEventClaim,
  WebhookEventClaimInput,
  WebhookEventCompletion,
  WebhookEventRecord,
} from './billing.repository.js';
import type {
  BillingCustomerRow,
  BillingPlanRow,
  FeatureFlagRow,
  PlanFeatureRow,
  SubscriptionRow,
} from './billing.schema.js';

type ExecuteRows<TRow> = {
  execute(): Promise<TRow[]>;
};

type SelectQueryBuilder<TRow> = ExecuteRows<TRow> & {
  orderBy(condition: unknown): ExecuteRows<TRow> & { limit(count: number): ExecuteRows<TRow> };
};

type SelectFromBuilder<TRow> = {
  where(condition: unknown): SelectQueryBuilder<TRow>;
  orderBy(condition: unknown): ExecuteRows<TRow>;
};

type SelectBuilder = {
  from(table: unknown): SelectFromBuilder<Record<string, unknown>>;
};

type ReturningExecutor<TRow> = {
  returning(): ExecuteRows<TRow>;
};

type InsertBuilder<TRow> = {
  values(value: Record<string, unknown>): {
    onConflictDoUpdate(value: {
      target: unknown;
      set: Record<string, unknown>;
      setWhere?: unknown;
    }): ReturningExecutor<TRow>;
    returning(): ExecuteRows<TRow>;
  };
};

type UpdateBuilder<TRow> = {
  set(value: Record<string, unknown>): {
    where(condition: unknown): ReturningExecutor<TRow>;
  };
};

type BillingDrizzleClient = {
  select(): SelectBuilder;
  insert(table: unknown): InsertBuilder<Record<string, unknown>>;
  update(table: unknown): UpdateBuilder<Record<string, unknown>>;
};

type BillingEventRow = {
  id: string;
  tenantId: string;
  companyId?: string | null;
  eventType: string;
  status: string;
  reasonCode?: string | null;
  metadata: Record<string, unknown>;
  createdAt: Date;
};

type RawBillingEventRow = {
  id: string;
  tenant_id: string;
  company_id?: string | null;
  event_type: string;
  status: string;
  reason_code?: string | null;
  metadata: Record<string, unknown>;
  created_at: Date | string;
};

export class DrizzleBillingPersistenceClient implements BillingRepository {
  /** F0-D6d: fila por chave e teto de travas abaixo do pool (ver usage-lock-gate.ts). */
  private readonly lockGate: UsageLockGate;

  constructor(private readonly database: DatabaseService, options: { lockGate?: UsageLockGate } = {}) {
    this.lockGate = options.lockGate ?? UsageLockGate.forPool(
      typeof database.poolMax === 'function' ? database.poolMax() : 2,
    );
  }

  async getPlanByCode(code: string): Promise<BillingPlan | undefined> {
    const rows = await this.client().select()
      .from(plans)
      .where(and(eq(plans.code, code), isNull(plans.deletedAt)))
      .execute() as BillingPlanRow[];

    return rows[0] ? planFromRow(rows[0]) : undefined;
  }

  async getPlanById(planId: string): Promise<BillingPlan | undefined> {
    const rows = await this.client().select()
      .from(plans)
      .where(and(eq(plans.id, planId), isNull(plans.deletedAt)))
      .execute() as BillingPlanRow[];

    return rows[0] ? planFromRow(rows[0]) : undefined;
  }

  async listPlans(): Promise<BillingPlan[]> {
    const rows = await this.client().select()
      .from(plans)
      .where(isNull(plans.deletedAt))
      .execute() as BillingPlanRow[];

    return rows.map(planFromRow);
  }

  async upsertPlan(plan: BillingPlan): Promise<BillingPlan> {
    const now = new Date();
    const rows = await this.client()
      .insert(plans)
      .values({
        id: plan.id,
        code: plan.code,
        name: plan.name,
        status: plan.status,
        stripeProductId: plan.stripeProductId ?? null,
        stripeMonthlyPriceId: plan.stripeMonthlyPriceId ?? null,
        stripeSixMonthPriceId: plan.stripeSixMonthPriceId ?? null,
        stripeYearlyPriceId: plan.stripeYearlyPriceId ?? null,
        limits: plan.limits,
        permissions: plan.permissions,
        createdAt: new Date(plan.createdAt),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: plans.code,
        set: {
          name: plan.name,
          status: plan.status,
          stripeProductId: plan.stripeProductId ?? null,
        stripeMonthlyPriceId: plan.stripeMonthlyPriceId ?? null,
        stripeSixMonthPriceId: plan.stripeSixMonthPriceId ?? null,
        stripeYearlyPriceId: plan.stripeYearlyPriceId ?? null,
          limits: plan.limits,
          permissions: plan.permissions,
          updatedAt: now,
          deletedAt: null,
        },
      })
      .returning()
      .execute() as BillingPlanRow[];

    return planFromRow(requiredRow(rows));
  }

  async listPlanFeatures(planId: string): Promise<PlanFeature[]> {
    const rows = await this.client().select()
      .from(planFeatures)
      .where(and(eq(planFeatures.planId, planId), isNull(planFeatures.deletedAt)))
      .execute() as PlanFeatureRow[];

    return rows.map(planFeatureFromRow);
  }

  async upsertPlanFeature(feature: PlanFeature): Promise<PlanFeature> {
    const now = new Date();
    const existing = await this.client().select()
      .from(planFeatures)
      .where(and(
        eq(planFeatures.planId, feature.planId),
        eq(planFeatures.featureKey, feature.featureKey),
        isNull(planFeatures.deletedAt),
      ))
      .execute() as PlanFeatureRow[];

    if (existing[0]) {
      const rows = await this.client()
        .update(planFeatures)
        .set({
          enabled: feature.enabled,
          limitValue: feature.limitValue ?? null,
          updatedAt: now,
          deletedAt: null,
        })
        .where(eq(planFeatures.id, existing[0].id))
        .returning()
        .execute() as PlanFeatureRow[];

      return planFeatureFromRow(requiredRow(rows));
    }

    const rows = await this.client()
      .insert(planFeatures)
      .values({
        id: feature.id,
        planId: feature.planId,
        featureKey: feature.featureKey,
        enabled: feature.enabled,
        limitValue: feature.limitValue ?? null,
        createdAt: new Date(feature.createdAt),
        updatedAt: now,
      })
      .returning()
      .execute() as PlanFeatureRow[];

    return planFeatureFromRow(requiredRow(rows));
  }

  async getCustomerByCompany(tenantId: string, companyId: string): Promise<BillingCustomer | undefined> {
    const rows = await this.database.withTenantScope({ tenantId, companyId }, async (transaction) => (
      this.client(transaction).select()
        .from(billingCustomers)
        .where(and(
          eq(billingCustomers.tenantId, tenantId),
          eq(billingCustomers.companyId, companyId),
          isNull(billingCustomers.deletedAt),
        ))
        .execute() as Promise<BillingCustomerRow[]>
    ));

    return rows[0] ? customerFromRow(rows[0]) : undefined;
  }

  async saveCustomer(customer: BillingCustomer): Promise<BillingCustomer> {
    return this.database.withTenantScope(customer, async (transaction) => {
      const client = this.client(transaction);
      const now = new Date();
      const existingRows = await client.select()
        .from(billingCustomers)
        .where(and(
          eq(billingCustomers.tenantId, customer.tenantId),
          eq(billingCustomers.companyId, customer.companyId),
          isNull(billingCustomers.deletedAt),
        ))
        .execute() as BillingCustomerRow[];
      const existing = existingRows[0];

      if (existing) {
        const rows = await client
          .update(billingCustomers)
          .set({
            stripeCustomerId: customer.stripeCustomerId ?? null,
            email: customer.email ?? null,
            name: customer.name ?? null,
            status: customer.status,
            metadata: customer.metadata,
            updatedAt: now,
            deletedAt: null,
          })
          .where(and(
            eq(billingCustomers.id, existing.id),
            eq(billingCustomers.tenantId, customer.tenantId),
            eq(billingCustomers.companyId, customer.companyId),
          ))
          .returning()
          .execute() as BillingCustomerRow[];

        return customerFromRow(requiredRow(rows));
      }

      const rows = await client
        .insert(billingCustomers)
        .values({
          id: customer.id,
          tenantId: customer.tenantId,
          companyId: customer.companyId,
          stripeCustomerId: customer.stripeCustomerId ?? null,
          email: customer.email ?? null,
          name: customer.name ?? null,
          status: customer.status,
          metadata: customer.metadata,
          createdAt: new Date(customer.createdAt),
          updatedAt: now,
        })
        .returning()
        .execute() as BillingCustomerRow[];

      return customerFromRow(requiredRow(rows));
    });
  }

  async getActiveSubscription(input: LicenseValidationInput): Promise<BillingSubscription | undefined> {
    const { rows, movements } = await this.database.withTenantScope(input, async (transaction) => {
      const found = await (this.client(transaction).select()
        .from(subscriptions)
        .where(and(
          eq(subscriptions.tenantId, input.tenantId),
          eq(subscriptions.companyId, input.companyId),
          isNull(subscriptions.deletedAt),
        ))
        .orderBy(desc(subscriptions.createdAt))
        .execute() as Promise<SubscriptionRow[]>);
      if (!found.some((row) => row.stripeSubscriptionId)) return { rows: found, movements: [] as PaymentMovement[] };
      // A RLS da tabela só mostra os movimentos das assinaturas desta empresa.
      const recorded = await transaction.execute(sql`SELECT * FROM public.billing_payment_movements`);
      return { rows: found, movements: recorded.rows.map((row) => paymentMovementFromRow(row as PaymentMovementRow)) };
    });

    // F0-G (B4): vale a que concede acesso agora (a mais recente entre elas), não só a mais recente.
    return selectLicenseSubscription(rows.map((row) => {
      const subscription = subscriptionFromRow(row);
      const reversedAt = paymentReversedAt(movements.filter((item) => item.stripeSubscriptionId === subscription.stripeSubscriptionId));
      return reversedAt ? { ...subscription, paymentReversedAt: reversedAt } : subscription;
    }), input.now);
  }

  async listSubscriptions(input: { tenantId: string; companyId: string }): Promise<BillingSubscription[]> {
    const rows = await this.database.withTenantScope(input, (transaction) => this.client(transaction).select()
      .from(subscriptions)
      .where(and(eq(subscriptions.tenantId, input.tenantId), eq(subscriptions.companyId, input.companyId), isNull(subscriptions.deletedAt)))
      .orderBy(desc(subscriptions.createdAt))
      .execute() as Promise<SubscriptionRow[]>);
    return rows.map(subscriptionFromRow);
  }

  /** Numa instrução só; a regra de substituição é a de movementReplaces. */
  async recordPaymentMovement(movement: PaymentMovement): Promise<void> {
    await this.withTombstoneKey(movement.stripeSubscriptionId, (transaction) => transaction.execute(sql`
      INSERT INTO public.billing_payment_movements AS movement
        (kind, reference, stripe_subscription_id, blocks, amount_cents, charge_amount_cents, invoice_id, period_end,
          billing_reason, previous_period_end, opened_at, occurred_at, stripe_event_id, settled)
      VALUES (${movement.kind}, ${movement.reference}, ${movement.stripeSubscriptionId}, ${movement.blocks},
        ${movement.amountCents}::bigint, ${movement.chargeAmountCents}::bigint, ${movement.invoiceId ?? null},
        ${movement.periodEnd ?? null}::timestamptz, ${movement.billingReason ?? null},
        ${movement.previousPeriodEnd ?? null}::timestamptz, ${movement.openedAt ?? null}::timestamptz, ${movement.occurredAt}::timestamptz,
        ${movement.stripeEventId}, ${movement.settled ?? false})
      ON CONFLICT (kind, reference) DO UPDATE
        SET blocks = EXCLUDED.blocks, settled = EXCLUDED.settled, amount_cents = EXCLUDED.amount_cents, charge_amount_cents = EXCLUDED.charge_amount_cents,
            invoice_id = EXCLUDED.invoice_id, period_end = EXCLUDED.period_end, billing_reason = EXCLUDED.billing_reason,
            previous_period_end = EXCLUDED.previous_period_end, opened_at = EXCLUDED.opened_at,
            occurred_at = EXCLUDED.occurred_at, stripe_event_id = EXCLUDED.stripe_event_id, updated_at = now()
        WHERE CASE WHEN movement.settled AND EXCLUDED.settled AND movement.blocks = EXCLUDED.blocks
            THEN EXCLUDED.occurred_at > EXCLUDED.opened_at AND (movement.occurred_at <= EXCLUDED.opened_at OR EXCLUDED.occurred_at < movement.occurred_at)
            ELSE movement.occurred_at < EXCLUDED.occurred_at END
          OR (movement.occurred_at = EXCLUDED.occurred_at
            AND (EXCLUDED.settled AND NOT movement.settled
              OR EXCLUDED.settled = movement.settled
                AND (EXCLUDED.blocks AND NOT movement.blocks
                  OR EXCLUDED.blocks = movement.blocks AND EXCLUDED.amount_cents >= movement.amount_cents)))
    `));
  }

  async listPaymentMovements(stripeSubscriptionId: string): Promise<PaymentMovement[]> {
    const result = await this.withTombstoneKey(stripeSubscriptionId, (transaction) => transaction.execute(sql`
      SELECT * FROM public.billing_payment_movements WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `));
    return result.rows.map((row) => paymentMovementFromRow(row as PaymentMovementRow));
  }

  async getPlanIntent(stripeSubscriptionId: string): Promise<PlanIntent | undefined> {
    const result = await this.withTombstoneKey(stripeSubscriptionId, (transaction) => transaction.execute(sql`
      SELECT * FROM public.billing_plan_intents WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `));
    const row = result.rows[0] as PlanIntentRow | undefined;
    if (!row) return undefined;
    const iso = (value: Date | string) => new Date(value).toISOString();
    return {
      stripeSubscriptionId,
      ...(row.next_price_id && row.next_interval && row.next_marked_at
        ? { next: { priceId: row.next_price_id, interval: row.next_interval, markedAt: iso(row.next_marked_at) } }
        : {}),
      ...(row.now_price_id && row.now_requested_at ? { now: { priceId: row.now_price_id, requestedAt: iso(row.now_requested_at) } } : {}),
      open: row.open,
    };
  }

  async savePlanIntent(intent: PlanIntent): Promise<void> {
    const { next, now } = intent;
    await this.withTombstoneKey(intent.stripeSubscriptionId, (transaction) => transaction.execute(sql`
      INSERT INTO public.billing_plan_intents
        (stripe_subscription_id, next_price_id, next_interval, next_marked_at, now_price_id, now_requested_at, open)
      VALUES (${intent.stripeSubscriptionId}, ${next?.priceId ?? null}, ${next?.interval ?? null}, ${next?.markedAt ?? null}::timestamptz,
        ${now?.priceId ?? null}, ${now?.requestedAt ?? null}::timestamptz, ${intent.open})
      ON CONFLICT (stripe_subscription_id) DO UPDATE
        SET next_price_id = EXCLUDED.next_price_id, next_interval = EXCLUDED.next_interval, next_marked_at = EXCLUDED.next_marked_at,
            now_price_id = EXCLUDED.now_price_id, now_requested_at = EXCLUDED.now_requested_at,
            open = EXCLUDED.open, updated_at = now()
    `));
  }

  async markPaymentChecked({ confirmed = true, ...scope }: { tenantId: string; companyId: string; confirmed?: boolean }): Promise<void> {
    await this.database.withTenantScope(scope, (transaction) => transaction.execute(sql`
      INSERT INTO public.billing_payment_checks AS checks (tenant_id, company_id, checked_at, confirmed_at)
      VALUES (${scope.tenantId}, ${scope.companyId}, now(), CASE WHEN ${confirmed}::boolean THEN now() END)
      ON CONFLICT (tenant_id, company_id) DO UPDATE
         SET checked_at = EXCLUDED.checked_at, confirmed_at = COALESCE(EXCLUDED.confirmed_at, checks.confirmed_at)
    `));
  }

  async recordPaymentRelease(trail: PaymentReleaseTrail): Promise<void> {
    await this.database.withRlsContext({ keys: {} }, (transaction) => recordReleaseTrail(transaction, trail));
  }

  /** Só os ids das empresas do grupo com assinatura (a função confere o inquilino da transação). */
  async listSubscribedCompanyIds(input: { tenantId: string; companyId: string }): Promise<string[]> {
    const result = await this.database.withTenantScope(input, (transaction) => transaction.execute(sql`
      SELECT company_id FROM public.billing_subscribed_company_ids()
    `));
    return result.rows.map((row) => String((row as { company_id: string }).company_id));
  }

  /** A função só conta empresas do inquilino da transação e devolve só o número (a RLS mostra uma empresa por vez). */
  async groupUsage(input: GroupUsageInput): Promise<number> {
    const result = await this.database.withTenantScope({ tenantId: input.tenantId, companyId: input.companyId }, (transaction) => transaction.execute(sql`
      SELECT public.billing_group_usage(${input.payerCompanyId}, ${input.kind}, ${`{${input.exemptRoles.join(',')}}`}::text[]) AS used
    `));
    return Number((result.rows[0] as { used: number | string }).used);
  }

  /**
   * D6b: soma no contador de uso sem passar do limite, numa instrução só (sem
   * corrida entre duas requisições). RLS de usage_counters restringe ao escopo.
   */
  async consumeUsage(input: UsageConsumptionInput): Promise<UsageConsumptionResult> {
    return this.database.withTenantScope(input, async (transaction) => {
      const limit = input.limit < 0 ? null : input.limit;
      const inserted = await transaction.execute(sql`
        INSERT INTO public.usage_counters
          (id, tenant_id, company_id, feature_key, period_start, period_end, quantity, created_at, updated_at)
        SELECT gen_random_uuid(), ${input.tenantId}, ${input.companyId}, ${input.featureKey},
          ${input.periodStart}::timestamptz, ${input.periodEnd}::timestamptz, ${input.amount}, now(), now()
        WHERE ${limit}::integer IS NULL OR ${input.amount}::integer <= ${limit}::integer
        ON CONFLICT (tenant_id, company_id, feature_key, period_start, period_end) WHERE deleted_at IS NULL
        DO UPDATE SET quantity = public.usage_counters.quantity + EXCLUDED.quantity, updated_at = now()
          WHERE ${limit}::integer IS NULL OR public.usage_counters.quantity + EXCLUDED.quantity <= ${limit}::integer
        RETURNING quantity
      `);
      const row = inserted.rows[0] as { quantity?: number | string } | undefined;
      if (row?.quantity !== undefined) return { allowed: true, quantity: Number(row.quantity) };
      const current = await transaction.execute(sql`
        SELECT quantity FROM public.usage_counters
        WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
          AND feature_key = ${input.featureKey}
          AND period_start = ${input.periodStart}::timestamptz AND period_end = ${input.periodEnd}::timestamptz
          AND deleted_at IS NULL
      `);
      const currentRow = current.rows[0] as { quantity?: number | string } | undefined;
      return { allowed: false, quantity: Number(currentRow?.quantity ?? 0) };
    });
  }

  async releaseUsage(input: UsageCounterKey & { amount: number }): Promise<{ quantity: number }> {
    return this.database.withTenantScope(input, async (transaction) => {
      const updated = await transaction.execute(sql`
        UPDATE public.usage_counters
        SET quantity = GREATEST(public.usage_counters.quantity - ${input.amount}::integer, 0), updated_at = now()
        WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
          AND feature_key = ${input.featureKey}
          AND period_start = ${input.periodStart}::timestamptz AND period_end = ${input.periodEnd}::timestamptz
          AND deleted_at IS NULL
        RETURNING quantity
      `);
      const row = updated.rows[0] as { quantity?: number | string } | undefined;
      return { quantity: Number(row?.quantity ?? 0) };
    });
  }

  async readUsage(input: UsageCounterKey): Promise<number> {
    return this.database.withTenantScope(input, async (transaction) => {
      const current = await transaction.execute(sql`
        SELECT quantity FROM public.usage_counters
        WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
          AND feature_key = ${input.featureKey}
          AND period_start = ${input.periodStart}::timestamptz AND period_end = ${input.periodEnd}::timestamptz
          AND deleted_at IS NULL
      `);
      const row = current.rows[0] as { quantity?: number | string } | undefined;
      return Number(row?.quantity ?? 0);
    });
  }

  /**
   * Reserva de armazenamento (F0-D6c). Reserva, confirmação e devolução da mesma
   * empresa passam por pg_advisory_xact_lock: duas reservas simultâneas não
   * somam além do limite. O uso é a soma das linhas que contam (confirmadas ou
   * reservadas e não vencidas); nunca fica negativo.
   */
  async reserveStorage(input: StorageReservationInput & { expiresAt: Date }): Promise<StorageReservationResult> {
    return this.withStorageLock(input, async (transaction) => {
      const existing = await storageRow(transaction, input);
      if (existing && storageRowCounts(existing, input.now)) {
        await transaction.execute(sql`
          UPDATE public.storage_quota_reservations
          SET expires_at = GREATEST(expires_at, ${input.expiresAt.toISOString()}::timestamptz), updated_at = now()
          WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
            AND resource_key = ${input.resourceKey} AND status = 'reserved'
        `);
        return { allowed: true, usedKib: await storageUsed(transaction, input) };
      }
      return upsertStorage(transaction, input, 'reserved', input.expiresAt);
    });
  }

  async confirmStorage(input: StorageConfirmInput): Promise<StorageConfirmResult> {
    return this.withStorageLock(input, async (transaction): Promise<StorageConfirmResult> => {
      // F0-D6f: a guarda roda com a trava da empresa já tomada; a exclusão devolve pela mesma
      // trava, então "continua pronto?" e reconfirmar não intercalam com a devolução dela.
      // F0-D6g: barrado pela guarda = nada confirmado (`skipped`), não limite atingido.
      if (input.onlyIf && !(await input.onlyIf())) return { allowed: false, skipped: true, usedKib: await storageUsed(transaction, input) };
      const existing = await storageRow(transaction, input);
      if (existing && storageRowCounts(existing, input.now)) {
        await transaction.execute(sql`
          UPDATE public.storage_quota_reservations SET status = 'confirmed', updated_at = now()
          WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
            AND resource_key = ${input.resourceKey}
        `);
        return { allowed: true, usedKib: await storageUsed(transaction, input) };
      }
      return upsertStorage(transaction, input, 'confirmed', input.now);
    });
  }

  async releaseStorage(input: StorageReleaseInput): Promise<{ usedKib: number }> {
    return this.withStorageLock(input, async (transaction) => {
      // F0-D6e: a guarda roda com a trava da empresa já tomada; a reconfirmação do
      // recurso pronto pega a mesma trava, então checar e devolver não intercalam com ela.
      if (input.unless && await input.unless()) return { usedKib: await storageUsed(transaction, input) };
      await transaction.execute(sql`
        UPDATE public.storage_quota_reservations
        SET status = 'released', released_at = now(), updated_at = now()
        WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
          AND resource_key = ${input.resourceKey} AND status <> 'released'
      `);
      return { usedKib: await storageUsed(transaction, input) };
    });
  }

  async storageUsage(input: { tenantId: string; companyId: string; now: Date }): Promise<number> {
    return this.database.withTenantScope(input, (transaction) => storageUsed(transaction, input));
  }

  /**
   * F0-D6d (Codex D6c): a trava segura uma conexão enquanto `fn` usa outras do
   * mesmo pool (membros, usuários). O portão põe a mesma chave em fila sem
   * conexão e limita as travas simultâneas abaixo do pool; assim o corpo de
   * quem tem a trava sempre acha conexão livre e o pool não esgota. A trava não abre transação: a contratação fala com a Stripe com ela na mão.
   */
  async withUsageLock<T>(input: { tenantId: string; companyId: string; lockKey: string }, fn: () => Promise<T>): Promise<T> {
    const key = `dz23:usage:${input.lockKey}:${input.tenantId}:${input.companyId}`;
    return this.lockGate.run(key, () => this.database.withSessionLock(key, fn));
  }

  /**
   * F0-D6e: trava por assinatura Stripe. A chave é o id da assinatura (único no banco);
   * o portão põe a mesma chave em fila sem conexão, como em withUsageLock. `fn` relê e
   * grava pelas transações dele, e chama a Stripe entre elas, com a trava na mão e nenhuma transação aberta. Se cair no meio, a intenção já
   * gravada e a chave de repetição da Stripe deixam o próximo terminar sem cobrar de novo.
   */
  async withSubscriptionLock<T>(input: SubscriptionLockKey, fn: () => Promise<T>): Promise<T> {
    const key = `dz23:billing:stripe-subscription:${input.stripeSubscriptionId}`;
    return this.lockGate.run(key, () => this.database.withSessionLock(key, fn));
  }

  /**
   * F0-D6g: o marcador guarda o último status conhecido (regras em subscription-marker.ts). As
   * mesmas regras aqui em SQL, numa instrução só (sob a chave da transação, RLS do marcador):
   * encerrado não sai; encerrado substitui não encerrado; entre não encerrados vence o
   * event.created mais novo. active/trialing só atualizam marcador existente.
   * F0-D6h: no empate de instante vence o mais restritivo (restrição igual aplica), como
   * markerReplaces; a escala vem de RESTRICTION (restrictionRankSql).
   */
  async recordSubscriptionTombstone(tombstone: SubscriptionTombstone): Promise<void> {
    const createdAt = tombstone.stripeEventCreatedAt ?? null;
    const incomingRank = RESTRICTION[tombstone.status];
    if (!MARKER_CREATING_STATUSES.has(tombstone.status)) {
      await this.withTombstoneKey(tombstone.stripeSubscriptionId, (transaction) => transaction.execute(sql`
        UPDATE public.billing_subscription_tombstones
          SET status = ${tombstone.status}, stripe_event_id = ${tombstone.stripeEventId},
              stripe_event_created_at = ${createdAt}::timestamptz
        WHERE stripe_subscription_id = ${tombstone.stripeSubscriptionId}
          AND status NOT IN ('canceled', 'incomplete_expired')
          AND ${createdAt}::timestamptz IS NOT NULL
          AND (stripe_event_created_at IS NULL OR stripe_event_created_at < ${createdAt}::timestamptz
            OR (stripe_event_created_at = ${createdAt}::timestamptz AND ${restrictionRankSql('status')} <= ${incomingRank}::integer))
      `));
      return;
    }
    await this.withTombstoneKey(tombstone.stripeSubscriptionId, (transaction) => transaction.execute(sql`
      INSERT INTO public.billing_subscription_tombstones AS marker
        (stripe_subscription_id, status, stripe_event_id, stripe_event_created_at, created_at)
      VALUES (${tombstone.stripeSubscriptionId}, ${tombstone.status}, ${tombstone.stripeEventId},
        ${createdAt}::timestamptz, ${tombstone.createdAt}::timestamptz)
      ON CONFLICT (stripe_subscription_id) DO UPDATE
        SET status = EXCLUDED.status, stripe_event_id = EXCLUDED.stripe_event_id,
            stripe_event_created_at = EXCLUDED.stripe_event_created_at
        WHERE marker.status NOT IN ('canceled', 'incomplete_expired')
          AND (EXCLUDED.status IN ('canceled', 'incomplete_expired')
            OR (EXCLUDED.stripe_event_created_at IS NOT NULL
              AND (marker.stripe_event_created_at IS NULL OR marker.stripe_event_created_at < EXCLUDED.stripe_event_created_at
                OR (marker.stripe_event_created_at = EXCLUDED.stripe_event_created_at
                  AND ${restrictionRankSql('marker.status')} <= ${restrictionRankSql('EXCLUDED.status')}))))
    `));
  }

  async getSubscriptionTombstone(stripeSubscriptionId: string): Promise<SubscriptionTombstone | undefined> {
    const result = await this.withTombstoneKey(stripeSubscriptionId, (transaction) => transaction.execute(sql`
      SELECT stripe_subscription_id, status, stripe_event_id, stripe_event_created_at, created_at
      FROM public.billing_subscription_tombstones
      WHERE stripe_subscription_id = ${stripeSubscriptionId}
    `));
    const row = result.rows[0] as {
      stripe_subscription_id: string;
      status: SubscriptionTombstone['status'];
      stripe_event_id: string;
      stripe_event_created_at?: Date | string | null;
      created_at: Date | string;
    } | undefined;
    if (!row) return undefined;
    return {
      stripeSubscriptionId: row.stripe_subscription_id,
      status: row.status,
      stripeEventId: row.stripe_event_id,
      ...(row.stripe_event_created_at ? { stripeEventCreatedAt: new Date(row.stripe_event_created_at).toISOString() } : {}),
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  /** RLS do marcador: a linha só aparece com o id Stripe na transação (como webhook_events). */
  private withTombstoneKey<T>(stripeSubscriptionId: string, fn: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.database.withRlsContext({ keys: { 'dz23.stripe_subscription_id': stripeSubscriptionId } }, fn);
  }

  private withStorageLock<T>(
    scope: { tenantId: string; companyId: string },
    fn: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    const key = `dz23:usage:storage:${scope.tenantId}:${scope.companyId}`;
    // Aqui tudo roda na mesma transação; o portão só evita várias conexões
    // presas esperando a mesma trava.
    return this.lockGate.run(key, () => this.database.withTenantScope(scope, async (transaction) => {
      await advisoryLock(transaction, key);
      return fn(transaction);
    }));
  }

  async getSubscriptionByStripeId(stripeSubscriptionId: string): Promise<BillingSubscription | undefined> {
    const resolved = await this.database.getClient().execute(sql`
      SELECT tenant_id, company_id
      FROM resolve_billing_subscription_scope(${stripeSubscriptionId})
    `);
    const scopes = resolved.rows as Array<{ tenant_id?: string | null; company_id?: string | null }>;
    if (scopes.length === 0) return undefined;
    if (scopes.length !== 1 || !scopes[0]?.tenant_id || !scopes[0]?.company_id) {
      throw new Error('BILLING_SUBSCRIPTION_SCOPE_INVALID');
    }

    const scope = { tenantId: scopes[0].tenant_id, companyId: scopes[0].company_id };
    const rows = await this.database.withTenantScope(scope, async (transaction) => (
      this.client(transaction).select()
        .from(subscriptions)
        .where(and(
          eq(subscriptions.stripeSubscriptionId, stripeSubscriptionId),
          eq(subscriptions.tenantId, scope.tenantId),
          eq(subscriptions.companyId, scope.companyId),
          isNull(subscriptions.deletedAt),
        ))
        .execute() as Promise<SubscriptionRow[]>
    ));

    return rows[0] ? subscriptionFromRow(rows[0]) : undefined;
  }

  async getSubscriptionById(input: { tenantId: string; companyId: string; subscriptionId: string }): Promise<BillingSubscription | undefined> {
    const rows = await this.database.withTenantScope(input, async (transaction) => (
      this.client(transaction).select()
        .from(subscriptions)
        .where(and(
          eq(subscriptions.id, input.subscriptionId),
          eq(subscriptions.tenantId, input.tenantId),
          eq(subscriptions.companyId, input.companyId),
          isNull(subscriptions.deletedAt),
        ))
        .execute() as Promise<SubscriptionRow[]>
    ));

    return rows[0] ? subscriptionFromRow(rows[0]) : undefined;
  }

  async saveSubscription(subscription: BillingSubscription): Promise<BillingSubscription> {
    const rows = await this.database.withTenantScope(subscription, async (transaction) => {
      const now = new Date();
      return this.client(transaction)
        .insert(subscriptions)
        .values(subscriptionToRow(subscription, now))
        .onConflictDoUpdate({
          target: subscriptions.id,
          set: {
            billingCustomerId: subscription.billingCustomerId,
            planId: subscription.planId,
            status: subscription.status,
            stripeSubscriptionId: subscription.stripeSubscriptionId ?? null,
            interval: subscription.interval,
            currentPeriodStart: subscription.currentPeriodStart ? new Date(subscription.currentPeriodStart) : null,
            currentPeriodEnd: subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null,
            trialEndsAt: subscription.trialEndsAt ? new Date(subscription.trialEndsAt) : null,
            canceledAt: subscription.canceledAt ? new Date(subscription.canceledAt) : null,
            cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
            gracePeriodEndsAt: subscription.gracePeriodEndsAt ? new Date(subscription.gracePeriodEndsAt) : null,
            // F0-D6e: nunca zera nem volta (GREATEST ignora nulo): o campo ausente mantém o atual.
            paidUntil: subscription.paidUntil ? new Date(subscription.paidUntil) : null,
            lastStripeEventAt: sql`GREATEST(${subscriptions.lastStripeEventAt}, excluded.last_stripe_event_at)`,
            updatedAt: now,
            deletedAt: null,
          },
          setWhere: and(
            eq(subscriptions.tenantId, subscription.tenantId),
            eq(subscriptions.companyId, subscription.companyId),
          ),
        })
        .returning()
        .execute() as Promise<SubscriptionRow[]>;
    });

    return subscriptionFromRow(requiredRow(rows));
  }

  async updateSubscriptionStatus(input: SubscriptionStatusUpdate): Promise<BillingSubscription | undefined> {
    const rows = await this.database.withTenantScope(input, async (transaction) => {
      const now = new Date();
      return this.client(transaction)
        .update(subscriptions)
        .set({
          status: input.status,
          ...(input.cancelAtPeriodEnd === undefined ? {} : { cancelAtPeriodEnd: input.cancelAtPeriodEnd }),
          ...(input.waivePaidTime ? { paidUntil: null } : {}),
          updatedAt: now,
          ...(input.status === 'canceled' ? { canceledAt: now } : {}),
        })
        .where(and(
          eq(subscriptions.id, input.subscriptionId),
          eq(subscriptions.tenantId, input.tenantId),
          eq(subscriptions.companyId, input.companyId),
          isNull(subscriptions.deletedAt),
        ))
        .returning()
        .execute() as Promise<SubscriptionRow[]>;
    });

    return rows[0] ? subscriptionFromRow(rows[0]) : undefined;
  }

  async enableFeature(flag: FeatureFlag): Promise<FeatureFlag> {
    return this.withFeatureScope(flag.tenantId, flag.companyId, async (transaction) => {
      const client = this.client(transaction);
      const now = new Date();
      const existing = await client.select()
        .from(featureFlags)
        .where(and(
          eq(featureFlags.tenantId, flag.tenantId),
          flag.companyId ? eq(featureFlags.companyId, flag.companyId) : isNull(featureFlags.companyId),
          eq(featureFlags.featureKey, flag.featureKey),
          isNull(featureFlags.deletedAt),
        ))
        .execute() as FeatureFlagRow[];

      if (existing[0]) {
        const rows = await client
          .update(featureFlags)
          .set({
            enabled: flag.enabled,
            source: flag.source,
            updatedAt: now,
            deletedAt: null,
          })
          .where(and(
            eq(featureFlags.id, existing[0].id),
            eq(featureFlags.tenantId, flag.tenantId),
            flag.companyId ? eq(featureFlags.companyId, flag.companyId) : isNull(featureFlags.companyId),
          ))
          .returning()
          .execute() as FeatureFlagRow[];

        return featureFlagFromRow(requiredRow(rows));
      }

      const rows = await client
        .insert(featureFlags)
        .values({
          id: flag.id,
          tenantId: flag.tenantId,
          companyId: flag.companyId ?? null,
          featureKey: flag.featureKey,
          enabled: flag.enabled,
          source: flag.source,
          createdAt: new Date(flag.createdAt),
          updatedAt: now,
        })
        .returning()
        .execute() as FeatureFlagRow[];

      return featureFlagFromRow(requiredRow(rows));
    });
  }

  async disableFeature(
    tenantId: string,
    companyId: string | undefined,
    featureKey: string,
  ): Promise<FeatureFlag | undefined> {
    const rows = await this.withFeatureScope(tenantId, companyId, async (transaction) => (
      this.client(transaction)
        .update(featureFlags)
        .set({
          enabled: false,
          updatedAt: new Date(),
        })
        .where(and(
          eq(featureFlags.tenantId, tenantId),
          companyId ? eq(featureFlags.companyId, companyId) : isNull(featureFlags.companyId),
          eq(featureFlags.featureKey, featureKey),
        ))
        .returning()
        .execute() as Promise<FeatureFlagRow[]>
    ));

    return rows[0] ? featureFlagFromRow(rows[0]) : undefined;
  }

  async hasFeature(tenantId: string, companyId: string | undefined, featureKey: string): Promise<boolean> {
    const rows = await this.withFeatureScope(tenantId, companyId, async (transaction) => (
      this.client(transaction).select()
        .from(featureFlags)
        .where(and(
          eq(featureFlags.tenantId, tenantId),
          companyId
            ? or(eq(featureFlags.companyId, companyId), isNull(featureFlags.companyId))
            : isNull(featureFlags.companyId),
          eq(featureFlags.featureKey, featureKey),
          eq(featureFlags.enabled, true),
          isNull(featureFlags.deletedAt),
        ))
        .execute() as Promise<FeatureFlagRow[]>
    ));

    return rows.length > 0;
  }

  async listFeatures(tenantId: string, companyId?: string): Promise<FeatureFlag[]> {
    const rows = await this.withFeatureScope(tenantId, companyId, async (transaction) => (
      this.client(transaction).select()
        .from(featureFlags)
        .where(and(
          eq(featureFlags.tenantId, tenantId),
          companyId
            ? or(eq(featureFlags.companyId, companyId), isNull(featureFlags.companyId))
            : isNull(featureFlags.companyId),
          isNull(featureFlags.deletedAt),
        ))
        // Ordem determinística por precaução, não por defeito conhecido.
        //
        // `uq_feature_flags_scope_feature` já impede duas exceções ativas para o
        // mesmo tenant, empresa e chave, então hoje não há ambiguidade a resolver.
        // Mas isto decide autorização, e uma consulta sem ordem depende do plano
        // do Postgres — se a restrição um dia for afrouxada, o resultado deixaria
        // de ser previsível em silêncio. A mais recente vence; em empate, a
        // negação vence, porque fechar é mais seguro do que abrir.
        .orderBy(sql`${featureFlags.updatedAt} desc, ${featureFlags.enabled} asc`)
        .execute() as Promise<FeatureFlagRow[]>
    ));

    return rows.map(featureFlagFromRow);
  }

  async recordBillingEvent(event: BillingEventRecord): Promise<BillingEventRecord> {
    const { companyId } = event;
    return companyId
      ? this.database.withTenantScope({ tenantId: event.tenantId, companyId }, (transaction) => this.insertBillingEvent(transaction, { ...event, companyId }))
      : this.insertUnscopedEvent(this.database.getClient(), event);
  }

  private async insertUnscopedEvent(client: Pick<DatabaseTransaction, 'execute'>, event: BillingEventRecord): Promise<BillingEventRecord> {
    const result = await client.execute(sql`
      SELECT record_unscoped_billing_event(
        ${event.id}::uuid,
        ${event.tenantId},
        ${event.eventType},
        ${event.status},
        ${event.reasonCode ?? null},
        ${JSON.stringify(event.metadata)}::jsonb,
        ${new Date(event.createdAt)}::timestamptz
      ) AS id
    `);
    const row = result.rows[0] as { id?: string } | undefined;
    if (row?.id !== event.id) throw new Error('BILLING_WRITE_FAILED');
    return event;
  }

  private async insertBillingEvent(transaction: DatabaseTransaction, event: BillingEventRecord & { companyId: string }): Promise<BillingEventRecord> {
    const rows = await (this.client(transaction)
      .insert(billingEvents)
      .values({
        id: event.id,
        tenantId: event.tenantId,
        companyId: event.companyId,
        eventType: event.eventType,
        status: event.status,
        reasonCode: event.reasonCode ?? null,
        metadata: event.metadata,
        createdAt: new Date(event.createdAt),
      })
      .returning()
      .execute() as Promise<BillingEventRow[]>);
    return billingEventFromRow(requiredRow(rows));
  }

  /** Comparar e gravar na mesma transação, com a empresa (ou o e-mail) travada: dois pedidos juntos entram um de cada vez, e o segundo lê o primeiro. */
  async recordCurrentCheckout(event: BillingEventRecord, previous: string | undefined): Promise<boolean> {
    const { companyId } = event;
    const ownerEmail = String(event.metadata.ownerEmail ?? '');
    const write = async (transaction: DatabaseTransaction): Promise<boolean> => {
      const key = `dz23:billing:checkout-vigente:${companyId ? `${event.tenantId}:${companyId}` : ownerEmail.toLowerCase()}`;
      await advisoryLock(transaction, key);
      const current = companyId
        ? (await this.latestCheckoutEvent(transaction, event.tenantId, companyId))?.metadata.checkoutSessionId
        : (await this.latestPublicCheckout(transaction, ownerEmail))?.checkoutSessionId;
      if (current !== previous) return false;
      await (companyId ? this.insertBillingEvent(transaction, { ...event, companyId }) : this.insertUnscopedEvent(transaction, event));
      return true;
    };
    return companyId ? this.database.withTenantScope({ tenantId: event.tenantId, companyId }, write) : this.database.getClient().transaction(write);
  }

  async getCheckoutEvent(checkoutSessionId: string): Promise<BillingEventRecord | undefined> {
    const resolved = await this.database.getClient().execute(sql`
      SELECT id, tenant_id, company_id, event_type
      FROM resolve_billing_checkout_event_scope(${checkoutSessionId})
    `);
    const scopes = resolved.rows as Array<{
      id?: string | null;
      tenant_id?: string | null;
      company_id?: string | null;
      event_type?: string | null;
    }>;
    if (scopes.length === 0) return undefined;
    const scope = scopes[0];
    if (scopes.length !== 1 || !scope?.id || !scope.tenant_id || !scope.event_type) {
      throw new Error('BILLING_CHECKOUT_SCOPE_INVALID');
    }

    if (scope.event_type === 'public_checkout_session_created') {
      if (scope.tenant_id !== 'public_checkout' || scope.company_id) {
        throw new Error('BILLING_CHECKOUT_SCOPE_INVALID');
      }
      const result = await this.database.getClient().execute(sql`
        SELECT * FROM get_public_billing_checkout_event(${scope.id}::uuid)
      `);
      const rows = result.rows as RawBillingEventRow[];
      if (rows.length > 1) throw new Error('BILLING_CHECKOUT_SCOPE_INVALID');
      return rows[0] ? billingEventFromSqlRow(rows[0]) : undefined;
    }

    if (scope.event_type !== 'checkout_session_created' || !scope.company_id) {
      throw new Error('BILLING_CHECKOUT_SCOPE_INVALID');
    }
    const tenantScope = { tenantId: scope.tenant_id, companyId: scope.company_id };
    const rows = await this.database.withTenantScope(tenantScope, async (transaction) => (
      this.client(transaction).select()
        .from(billingEvents)
        .where(and(
          eq(billingEvents.id, scope.id as string),
          eq(billingEvents.tenantId, tenantScope.tenantId),
          eq(billingEvents.companyId, tenantScope.companyId),
          eq(billingEvents.eventType, 'checkout_session_created'),
          isNull(billingEvents.deletedAt),
        ))
        .execute() as Promise<Array<{
          id: string;
          tenantId: string;
          companyId?: string | null;
          eventType: string;
          status: string;
          reasonCode?: string | null;
          metadata: Record<string, unknown>;
          createdAt: Date;
        }>>
    ));
    if (rows.length > 1) throw new Error('BILLING_CHECKOUT_SCOPE_INVALID');
    return rows[0] ? billingEventFromRow(rows[0]) : undefined;
  }

  async getLatestCheckoutEvent(tenantId: string, companyId: string): Promise<BillingEventRecord | undefined> {
    return this.database.withTenantScope({ tenantId, companyId }, (transaction) => this.latestCheckoutEvent(transaction, tenantId, companyId));
  }

  private async latestCheckoutEvent(transaction: DatabaseTransaction, tenantId: string, companyId: string): Promise<BillingEventRecord | undefined> {
    const rows = await (this.client(transaction).select()
      .from(billingEvents)
      .where(and(
        eq(billingEvents.eventType, 'checkout_session_created'),
        eq(billingEvents.tenantId, tenantId),
        eq(billingEvents.companyId, companyId),
        isNull(billingEvents.deletedAt),
      ))
      .orderBy(desc(billingEvents.createdAt))
      .limit(1)
      .execute() as Promise<BillingEventRow[]>);
    return rows[0] && billingEventFromRow(rows[0]);
  }

  async getLatestPublicCheckout(ownerEmail: string): Promise<OpenedCheckout | undefined> {
    return this.latestPublicCheckout(this.database.getClient(), ownerEmail);
  }

  private async latestPublicCheckout(client: Pick<DatabaseTransaction, 'execute'>, ownerEmail: string): Promise<OpenedCheckout | undefined> {
    const result = await client.execute(sql`
      SELECT checkout_session_id, created_at FROM public.get_latest_public_billing_checkout(${ownerEmail})
    `);
    const row = result.rows[0] as { checkout_session_id: string; created_at: Date | string } | undefined;
    return row ? { checkoutSessionId: row.checkout_session_id, createdAt: new Date(row.created_at).toISOString() } : undefined;
  }

  async getWebhookEvent(stripeEventId: string): Promise<WebhookEventRecord | undefined> {
    const rows = await this.database.withWebhookEventId(stripeEventId, async (transaction) => (
      this.client(transaction).select()
        .from(webhookEvents)
        .where(eq(webhookEvents.stripeEventId, stripeEventId))
        .execute() as Promise<Array<{
          id: string;
          stripeEventId: string;
          eventType: string;
          status: string;
          payloadHash: string;
          errorCode?: string | null;
          processedAt?: Date | null;
          createdAt: Date;
        }>>
    ));

    return rows[0] ? webhookEventFromRow(rows[0]) : undefined;
  }

  /**
   * F0-D6f: reserva atômica. INSERT ... ON CONFLICT numa instrução só: quem chega junto espera
   * a linha do primeiro e não reserva (a condição do DO UPDATE falha). Reserva de evento ainda
   * 'received' é retomada se foi liberada (claimed_at nulo) ou se venceu (processo caiu).
   */
  async claimWebhookEvent(input: WebhookEventClaimInput): Promise<WebhookEventClaim> {
    // F0-D6g: cada reserva leva um token próprio; concluir e liberar conferem o token.
    const token = randomUUID();
    return this.database.withWebhookEventId(input.stripeEventId, async (transaction) => {
      const claimed = await transaction.execute(sql`
        INSERT INTO public.webhook_events (id, stripe_event_id, event_type, status, payload_hash, created_at, claimed_at, claim_token, checkout_session_id)
        VALUES (gen_random_uuid(), ${input.stripeEventId}, ${input.eventType}, 'received', ${input.payloadHash},
          ${input.now.toISOString()}::timestamptz, ${input.now.toISOString()}::timestamptz, ${token}::uuid, ${input.checkoutSessionId ?? null})
        ON CONFLICT (stripe_event_id) DO UPDATE
          SET claimed_at = EXCLUDED.claimed_at, claim_token = EXCLUDED.claim_token,
              event_type = EXCLUDED.event_type, payload_hash = EXCLUDED.payload_hash, status = 'received',
              checkout_session_id = COALESCE(public.webhook_events.checkout_session_id, EXCLUDED.checkout_session_id)
          WHERE public.webhook_events.resolution IS NULL AND ((public.webhook_events.status = 'failed' AND ${input.retryFailed === true}::boolean) OR (public.webhook_events.status = 'received'
            AND (public.webhook_events.claimed_at IS NULL
              OR public.webhook_events.claimed_at <= ${input.now.toISOString()}::timestamptz - make_interval(secs => ${input.staleAfterSeconds}::double precision))))
        RETURNING id
      `);
      if (claimed.rows.length > 0) {
        if (input.trail) await recordReleaseTrail(transaction, input.trail);
        return { claimed: true, token };
      }
      const rows = await this.client(transaction).select()
        .from(webhookEvents)
        .where(eq(webhookEvents.stripeEventId, input.stripeEventId))
        .execute() as Array<{
          id: string;
          stripeEventId: string;
          eventType: string;
          status: string;
          payloadHash: string;
          errorCode?: string | null;
          processedAt?: Date | null;
          createdAt: Date;
        }>;
      return rows[0] ? { claimed: false, existing: webhookEventFromRow(rows[0]) } : { claimed: false };
    });
  }

  /** F0-D6g: conclui só a reserva deste token (outra que retomou o evento vencido não é tocada). */
  async completeWebhookEvent(input: WebhookEventCompletion): Promise<boolean> {
    const { record } = input;
    return this.database.withWebhookEventId(record.stripeEventId, async (transaction) => {
      const result = await transaction.execute(sql`
      UPDATE public.webhook_events
        SET status = ${record.status}, event_type = ${record.eventType}, payload_hash = ${record.payloadHash},
            error_code = ${record.errorCode ?? null}, processed_at = ${record.processedAt ?? null}::timestamptz,
            claimed_at = NULL, claim_token = NULL
      WHERE stripe_event_id = ${record.stripeEventId} AND status = 'received' AND claim_token = ${input.token}::uuid
      RETURNING id
      `);
      if (result.rows.length > 0 && input.trail) await recordReleaseTrail(transaction, input.trail);
      return result.rows.length > 0;
    });
  }

  async releaseWebhookEventClaim(stripeEventId: string, token: string): Promise<void> {
    await this.database.withWebhookEventId(stripeEventId, (transaction) => transaction.execute(sql`
      UPDATE public.webhook_events SET claimed_at = NULL, claim_token = NULL
      WHERE stripe_event_id = ${stripeEventId} AND status = 'received' AND claim_token = ${token}::uuid
    `));
  }

  /** A função do banco só aceita o escopo de plataforma e grava nas linhas da mesma sessão que ainda não têm desfecho. */
  async closeUnreleasedPayment(input: ClosePaymentInput): Promise<boolean> {
    return this.database.withPlatformScope(input.actorId, async (transaction) => {
      const result = await transaction.execute(sql`
        SELECT public.billing_close_unreleased_payment(${input.stripeEventId}, ${input.resolution}, ${input.reason}) AS closed
      `);
      const closed = (result.rows[0] as { closed?: unknown } | undefined)?.closed === true;
      if (closed) await recordReleaseTrail(transaction, input.trail);
      return closed;
    });
  }

  async recordWebhookEvent(event: WebhookEventRecord): Promise<WebhookEventRecord> {
    const rows = await this.database.withWebhookEventId(event.stripeEventId, async (transaction) => (
      this.client(transaction)
        .insert(webhookEvents)
        .values({
          id: event.id,
          stripeEventId: event.stripeEventId,
          eventType: event.eventType,
          status: event.status,
          payloadHash: event.payloadHash,
          errorCode: event.errorCode,
          processedAt: event.processedAt ? new Date(event.processedAt) : null,
          createdAt: new Date(event.createdAt),
        })
        .onConflictDoUpdate({
          target: webhookEvents.stripeEventId,
          set: {
            eventType: event.eventType,
            status: event.status,
            payloadHash: event.payloadHash,
            errorCode: event.errorCode,
            processedAt: event.processedAt ? new Date(event.processedAt) : null,
          },
        })
        .returning()
        .execute() as Promise<Array<{
          id: string;
          stripeEventId: string;
          eventType: string;
          status: string;
          payloadHash: string;
          errorCode?: string | null;
          processedAt?: Date | null;
          createdAt: Date;
        }>>
    ));

    return webhookEventFromRow(requiredRow(rows));
  }

  private withFeatureScope<T>(
    tenantId: string,
    companyId: string | undefined,
    handler: (transaction: DatabaseTransaction) => Promise<T>,
  ): Promise<T> {
    return companyId
      ? this.database.withTenantScope({ tenantId, companyId }, handler)
      : this.database.withTenantReadScope(tenantId, handler);
  }

  private client(transaction?: DatabaseTransaction): BillingDrizzleClient {
    return (transaction ?? this.database.getClient()) as unknown as BillingDrizzleClient;
  }
}

function requiredRow<TRow>(rows: TRow[]): TRow {
  if (!rows[0]) {
    throw new Error('BILLING_WRITE_FAILED');
  }

  return rows[0];
}

function planFromRow(row: BillingPlanRow): BillingPlan {
  return {
    id: row.id,
    code: row.code as BillingPlan['code'],
    name: row.name,
    status: row.status as BillingPlan['status'],
    ...(row.stripeProductId ? { stripeProductId: row.stripeProductId } : {}),
    ...(row.stripeMonthlyPriceId ? { stripeMonthlyPriceId: row.stripeMonthlyPriceId } : {}),
    ...(row.stripeSixMonthPriceId ? { stripeSixMonthPriceId: row.stripeSixMonthPriceId } : {}),
    ...(row.stripeYearlyPriceId ? { stripeYearlyPriceId: row.stripeYearlyPriceId } : {}),
    limits: row.limits as Record<string, number>,
    permissions: Array.isArray(row.permissions) ? row.permissions.map(String) : [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function planFeatureFromRow(row: PlanFeatureRow): PlanFeature {
  return {
    id: row.id,
    planId: row.planId,
    featureKey: row.featureKey,
    enabled: row.enabled,
    ...(row.limitValue === null ? {} : { limitValue: row.limitValue }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function customerFromRow(row: BillingCustomerRow): BillingCustomer {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    ...(row.stripeCustomerId ? { stripeCustomerId: row.stripeCustomerId } : {}),
    ...(row.email ? { email: row.email } : {}),
    ...(row.name ? { name: row.name } : {}),
    status: row.status as BillingCustomer['status'],
    metadata: row.metadata as Record<string, unknown>,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function subscriptionFromRow(row: SubscriptionRow): BillingSubscription {
  return {
    id: row.id,
    tenantId: row.tenantId,
    companyId: row.companyId,
    billingCustomerId: row.billingCustomerId,
    planId: row.planId,
    ...(row.stripeSubscriptionId ? { stripeSubscriptionId: row.stripeSubscriptionId } : {}),
    status: row.status as BillingSubscription['status'],
    interval: row.interval as BillingSubscription['interval'],
    ...(row.currentPeriodStart ? { currentPeriodStart: row.currentPeriodStart.toISOString() } : {}),
    ...(row.currentPeriodEnd ? { currentPeriodEnd: row.currentPeriodEnd.toISOString() } : {}),
    ...(row.trialEndsAt ? { trialEndsAt: row.trialEndsAt.toISOString() } : {}),
    ...(row.canceledAt ? { canceledAt: row.canceledAt.toISOString() } : {}),
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    ...(row.gracePeriodEndsAt ? { gracePeriodEndsAt: row.gracePeriodEndsAt.toISOString() } : {}),
    ...(row.lastStripeEventAt ? { lastStripeEventAt: row.lastStripeEventAt.toISOString() } : {}),
    ...(row.paidUntil ? { paidUntil: row.paidUntil.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

type PlanIntentRow = {
  next_price_id: string | null;
  next_interval: BillingInterval | null;
  next_marked_at: Date | string | null;
  now_price_id: string | null;
  now_requested_at: Date | string | null;
  open: boolean;
};

/** Na transação de quem chama. A função aceita também o pagamento que ainda não tem empresa. */
async function recordReleaseTrail(transaction: DatabaseTransaction, trail: PaymentReleaseTrail): Promise<void> {
  await transaction.execute(sql`
    SELECT public.record_billing_payment_release(${trail.id}::uuid, ${trail.tenantId}, ${trail.companyId ?? null}, ${trail.eventType},
      ${JSON.stringify(trail.metadata)}::jsonb, ${trail.createdAt}::timestamptz)
  `);
}

type PaymentMovementRow = {
  kind: PaymentMovement['kind'];
  reference: string;
  stripe_subscription_id: string;
  blocks: boolean;
  settled: boolean;
  amount_cents: string | number;
  charge_amount_cents: string | number;
  invoice_id: string | null;
  period_end: Date | string | null;
  billing_reason: string | null;
  previous_period_end: Date | string | null;
  opened_at: Date | string | null;
  occurred_at: Date | string;
  stripe_event_id: string;
};

function paymentMovementFromRow(row: PaymentMovementRow): PaymentMovement {
  return {
    kind: row.kind,
    reference: row.reference,
    stripeSubscriptionId: row.stripe_subscription_id,
    blocks: row.blocks,
    ...(row.settled ? { settled: true } : {}),
    amountCents: Number(row.amount_cents),
    chargeAmountCents: Number(row.charge_amount_cents),
    ...(row.invoice_id ? { invoiceId: row.invoice_id } : {}),
    ...(row.period_end ? { periodEnd: new Date(row.period_end).toISOString() } : {}),
    ...(row.billing_reason ? { billingReason: row.billing_reason } : {}),
    ...(row.previous_period_end ? { previousPeriodEnd: new Date(row.previous_period_end).toISOString() } : {}),
    ...(row.opened_at ? { openedAt: new Date(row.opened_at).toISOString() } : {}),
    occurredAt: new Date(row.occurred_at).toISOString(),
    stripeEventId: row.stripe_event_id,
  };
}

function subscriptionToRow(subscription: BillingSubscription, now: Date): Record<string, unknown> {
  return {
    id: subscription.id,
    tenantId: subscription.tenantId,
    companyId: subscription.companyId,
    billingCustomerId: subscription.billingCustomerId,
    planId: subscription.planId,
    stripeSubscriptionId: subscription.stripeSubscriptionId ?? null,
    status: subscription.status,
    interval: subscription.interval,
    currentPeriodStart: subscription.currentPeriodStart ? new Date(subscription.currentPeriodStart) : null,
    currentPeriodEnd: subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd) : null,
    trialEndsAt: subscription.trialEndsAt ? new Date(subscription.trialEndsAt) : null,
    canceledAt: subscription.canceledAt ? new Date(subscription.canceledAt) : null,
    cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
    gracePeriodEndsAt: subscription.gracePeriodEndsAt ? new Date(subscription.gracePeriodEndsAt) : null,
    lastStripeEventAt: subscription.lastStripeEventAt ? new Date(subscription.lastStripeEventAt) : null,
    paidUntil: subscription.paidUntil ? new Date(subscription.paidUntil) : null,
    createdAt: new Date(subscription.createdAt),
    updatedAt: now,
  };
}

function featureFlagFromRow(row: FeatureFlagRow): FeatureFlag {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ...(row.companyId ? { companyId: row.companyId } : {}),
    featureKey: row.featureKey,
    enabled: row.enabled,
    source: row.source as FeatureFlag['source'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    ...(row.deletedAt ? { deletedAt: row.deletedAt.toISOString() } : {}),
  };
}

function billingEventFromRow(row: BillingEventRow): BillingEventRecord {
  return {
    id: row.id,
    tenantId: row.tenantId,
    ...(row.companyId ? { companyId: row.companyId } : {}),
    eventType: row.eventType as BillingEventRecord['eventType'],
    status: row.status as BillingEventRecord['status'],
    ...(row.reasonCode ? { reasonCode: row.reasonCode } : {}),
    metadata: row.metadata,
    createdAt: row.createdAt.toISOString(),
  };
}

function billingEventFromSqlRow(row: RawBillingEventRow): BillingEventRecord {
  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  if (Number.isNaN(createdAt.getTime())) throw new Error('BILLING_EVENT_TIMESTAMP_INVALID');
  return billingEventFromRow({
    id: row.id,
    tenantId: row.tenant_id,
    ...(row.company_id ? { companyId: row.company_id } : {}),
    eventType: row.event_type,
    status: row.status,
    ...(row.reason_code ? { reasonCode: row.reason_code } : {}),
    metadata: row.metadata,
    createdAt,
  });
}

function webhookEventFromRow(row: {
  id: string;
  stripeEventId: string;
  eventType: string;
  status: string;
  payloadHash: string;
  errorCode?: string | null;
  processedAt?: Date | null;
  createdAt: Date;
  checkoutSessionId?: string | null;
  resolution?: string | null;
}): WebhookEventRecord {
  return {
    id: row.id,
    stripeEventId: row.stripeEventId,
    eventType: row.eventType,
    status: row.status as WebhookEventRecord['status'],
    payloadHash: row.payloadHash,
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.processedAt ? { processedAt: row.processedAt.toISOString() } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(row.checkoutSessionId ? { checkoutSessionId: row.checkoutSessionId } : {}),
    ...(row.resolution ? { resolution: row.resolution as PaymentClosure } : {}),
  };
}

type StorageRow = { status: string; expires_at: string | Date };

async function advisoryLock(transaction: DatabaseTransaction, key: string): Promise<void> {
  await transaction.execute(sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`);
}

async function storageRow(transaction: DatabaseTransaction, input: StorageReservationKey): Promise<StorageRow | undefined> {
  const result = await transaction.execute(sql`
    SELECT status, expires_at FROM public.storage_quota_reservations
    WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId} AND resource_key = ${input.resourceKey}
    FOR UPDATE
  `);
  return result.rows[0] as StorageRow | undefined;
}

function storageRowCounts(row: StorageRow, now: Date): boolean {
  return row.status === 'confirmed' || (row.status === 'reserved' && new Date(row.expires_at) > now);
}

async function storageUsed(
  transaction: DatabaseTransaction,
  input: { tenantId: string; companyId: string; now: Date },
): Promise<number> {
  const result = await transaction.execute(sql`
    SELECT COALESCE(SUM(size_kib), 0)::bigint AS used FROM public.storage_quota_reservations
    WHERE tenant_id = ${input.tenantId} AND company_id = ${input.companyId}
      AND (status = 'confirmed' OR (status = 'reserved' AND expires_at > ${input.now.toISOString()}::timestamptz))
  `);
  return Number((result.rows[0] as { used?: number | string } | undefined)?.used ?? 0);
}

async function upsertStorage(
  transaction: DatabaseTransaction,
  input: StorageReservationInput,
  status: 'reserved' | 'confirmed',
  expiresAt: Date,
): Promise<StorageReservationResult> {
  const used = await storageUsed(transaction, input);
  if (input.limitKib >= 0 && used + input.kib > input.limitKib) return { allowed: false, usedKib: used };
  await transaction.execute(sql`
    INSERT INTO public.storage_quota_reservations
      (tenant_id, company_id, resource_key, size_kib, status, expires_at, created_at, updated_at)
    VALUES (${input.tenantId}, ${input.companyId}, ${input.resourceKey}, ${input.kib}, ${status},
      ${expiresAt.toISOString()}::timestamptz, now(), now())
    ON CONFLICT (tenant_id, company_id, resource_key) DO UPDATE
      SET size_kib = EXCLUDED.size_kib, status = EXCLUDED.status, expires_at = EXCLUDED.expires_at,
          released_at = NULL, updated_at = now()
  `);
  return { allowed: true, usedKib: used + input.kib };
}

/**
 * F0-D6h: a escala RESTRICTION (subscription-marker.ts) em SQL, para o empate do marcador. Só
 * constantes internas (status e números) entram no texto; a coluna é escolhida no código.
 */
function restrictionRankSql(column: 'status' | 'marker.status' | 'EXCLUDED.status') {
  const cases = Object.entries(RESTRICTION).map(([status, rank]) => `WHEN '${status}' THEN ${rank}`).join(' ');
  return sql.raw(`(CASE ${column} ${cases} END)`);
}
