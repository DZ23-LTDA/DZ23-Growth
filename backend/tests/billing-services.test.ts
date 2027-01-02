import { describe, expect, it, vi } from 'vitest';

import { BillingService } from '../api/src/billing/billing.service.js';
import { StripeCheckoutService } from '../api/src/billing/checkout/stripe-checkout.service.js';
import { StripeCustomerService } from '../api/src/billing/customers/stripe-customer.service.js';
import { InvoiceService } from '../api/src/billing/invoices/invoice.service.js';
import { FeatureFlagService } from '../api/src/billing/plans/feature-flag.service.js';
import { StripePortalService } from '../api/src/billing/portal/stripe-portal.service.js';
import { SubscriptionService } from '../api/src/billing/subscriptions/subscription.service.js';

import type {
  BillingCustomer,
  BillingPlan,
  BillingSubscription,
} from '../api/src/billing/billing.types.js';
import type {
  BillingEventRecord,
  BillingRepository,
} from '../api/src/billing/repositories/index.js';
import type { BillingRepositoryFactory } from '../api/src/billing/repositories/index.js';
import type { BillingCheckoutGateway } from '../api/src/billing/billing.gateway.js';
import type { BillingSubscriptionError } from '../api/src/billing/subscriptions/subscription.service.js';

function subscription(overrides: Partial<BillingSubscription> = {}): BillingSubscription {
  return {
    id: 'sub_1',
    tenantId: 'tenant_1',
    companyId: 'company_1',
    billingCustomerId: 'cus_1',
    planId: 'plan_professional',
    status: 'active',
    interval: 'monthly',
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    cancelAtPeriodEnd: false,
    createdAt: '2026-07-07T00:00:00.000Z',
    updatedAt: '2026-07-07T00:00:00.000Z',
    ...overrides,
  };
}

function customer(overrides: Partial<BillingCustomer> = {}): BillingCustomer {
  return {
    id: 'customer_1',
    tenantId: 'tenant_1',
    companyId: 'company_1',
    stripeCustomerId: 'stripe_cus_1',
    email: 'owner@example.com',
    name: 'Owner',
    status: 'active',
    metadata: {},
    createdAt: '2026-07-07T00:00:00.000Z',
    updatedAt: '2026-07-07T00:00:00.000Z',
    ...overrides,
  };
}

function plan(overrides: Partial<BillingPlan> = {}): BillingPlan {
  return {
    id: 'plan_professional',
    code: 'professional',
    name: 'Professional',
    status: 'active',
    stripeProductId: 'prod_professional',
    stripeMonthlyPriceId: 'price_monthly',
    stripeYearlyPriceId: 'price_yearly',
    limits: {},
    permissions: [],
    createdAt: '2026-07-07T00:00:00.000Z',
    updatedAt: '2026-07-07T00:00:00.000Z',
    ...overrides,
  };
}

function repository(
  updatedSubscription: BillingSubscription | undefined,
): BillingRepository & {
  events: BillingEventRecord[];
  updateSubscriptionStatus: ReturnType<typeof vi.fn>;
} {
  const events: BillingEventRecord[] = [];

  return {
    events,
    updateSubscriptionStatus: vi.fn(async (input: {
      tenantId: string;
      companyId: string;
      subscriptionId: string;
      status: BillingSubscription['status'];
    }) => updatedSubscription ? { ...updatedSubscription, status: input.status } : undefined),
    recordBillingEvent: vi.fn(async (event: BillingEventRecord) => {
      events.push(event);
      return event;
    }),
    getPlanById: vi.fn(),
    getPlanByCode: vi.fn(),
    listPlans: vi.fn(),
    upsertPlan: vi.fn(),
    listPlanFeatures: vi.fn(),
    upsertPlanFeature: vi.fn(),
    getCustomerByCompany: vi.fn(),
    saveCustomer: vi.fn(),
    getActiveSubscription: vi.fn(),
    listSubscriptions: vi.fn(async () => []),
    getSubscriptionByStripeId: vi.fn(),
    // F0-D6f: cancelar/reativar acham a assinatura pelo id no escopo da empresa.
    getSubscriptionById: vi.fn(async (input: { tenantId: string; companyId: string; subscriptionId: string }) => (
      updatedSubscription && updatedSubscription.id === input.subscriptionId
        && updatedSubscription.tenantId === input.tenantId && updatedSubscription.companyId === input.companyId
        ? updatedSubscription
        : undefined
    )),
    withSubscriptionLock: vi.fn(async (_key: unknown, fn: () => Promise<unknown>) => fn()),
    saveSubscription: vi.fn(),
    enableFeature: vi.fn(),
    disableFeature: vi.fn(),
    hasFeature: vi.fn(),
    listFeatures: vi.fn(),
    getWebhookEvent: vi.fn(),
    recordWebhookEvent: vi.fn(),
    getLatestCheckoutEvent: vi.fn(async () => undefined),
    recordCurrentCheckout: vi.fn(async (event: BillingEventRecord) => { events.push(event); return true; }),
    withUsageLock: vi.fn(async (_key: unknown, fn: () => Promise<unknown>) => fn()),
  } as unknown as BillingRepository & {
    events: BillingEventRecord[];
    updateSubscriptionStatus: ReturnType<typeof vi.fn>;
  };
}

function gateway(): BillingCheckoutGateway & {
  createCheckoutSession: ReturnType<typeof vi.fn>;
  createPublicCheckoutSession: ReturnType<typeof vi.fn>;
  createPortalSession: ReturnType<typeof vi.fn>;
} {
  return {
    createCheckoutSession: vi.fn(async () => ({
      checkoutSessionId: 'cs_123',
      url: 'https://checkout.stripe.test/session',
    })),
    createPublicCheckoutSession: vi.fn(async () => ({
      checkoutSessionId: 'cs_public_123',
      url: 'https://checkout.stripe.test/public',
    })),
    createPortalSession: vi.fn(async () => ({
      portalSessionId: 'bps_123',
      url: 'https://billing.stripe.test/session',
    })),
  };
}

describe('BillingService', () => {
  it('delegates plan listing and reports direct repository health safely', async () => {
    const repo = repository(undefined);
    repo.listPlans = vi.fn(async () => [plan()]);
    const service = new BillingService(repo);

    await expect(service.listPlans()).resolves.toHaveLength(1);
    await expect(service.health()).resolves.toMatchObject({
      status: 'ready',
      repository: 'direct',
      databaseStatus: 'disconnected',
      checkoutProvider: 'none',
      checkoutGateway: 'not_configured',
      stripeGateway: 'not_configured',
    });
  });

  it('reconciles as not_found, changing nothing, when there is neither a subscription nor a checkout', async () => {
    const repo = repository(undefined);
    const stripe = gateway();
    const service = new BillingService(repo, { stripeGateway: stripe });

    await expect(service.reconcilePayment({ tenantId: 'tenant_1', companyId: 'company_1' }))
      .resolves.toEqual({ reconciled: false, paymentStatus: 'not_found' });

    expect(stripe.createCheckoutSession).not.toHaveBeenCalled();
    expect(stripe.createPublicCheckoutSession).not.toHaveBeenCalled();
    expect(stripe.createPortalSession).not.toHaveBeenCalled();
    expect(repo.recordBillingEvent).not.toHaveBeenCalled();
    expect(repo.updateSubscriptionStatus).not.toHaveBeenCalled();
    expect(repo.saveSubscription).not.toHaveBeenCalled();
    expect(repo.events).toHaveLength(0);
  });

  it('fails closed when checkout is requested without a configured billing gateway', async () => {
    const repo = repository(undefined);
    repo.getPlanByCode = vi.fn(async () => plan());
    const service = new BillingService(repo);

    await expect(service.createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    })).rejects.toMatchObject({
      code: 'BILLING_GATEWAY_UNAVAILABLE',
      statusCode: 503,
    });
  });

  it('uses repository factory health and lazy repository creation through the proxy', async () => {
    const repo = repository(undefined);
    repo.listPlans = vi.fn(async () => [plan({ code: 'business', id: 'plan_business' })]);
    const factory = {
      health: vi.fn(async () => ({
        status: 'connected',
        repository: 'drizzle',
        databaseStatus: 'connected',
        checkoutProvider: 'stripe',
        checkoutGateway: 'configured',
        stripeGateway: 'configured',
        checkedAt: '2026-07-07T00:00:00.000Z',
      })),
      create: vi.fn(async () => ({
        repository: repo,
        health: {
          status: 'connected',
          repository: 'drizzle',
          databaseStatus: 'connected',
          stripeGateway: 'configured',
          checkedAt: '2026-07-07T00:00:00.000Z',
        },
      })),
    } as unknown as BillingRepositoryFactory;
    const service = new BillingService(factory);

    await expect(service.health()).resolves.toMatchObject({
      status: 'connected',
      repository: 'drizzle',
      stripeGateway: 'configured',
    });
    await expect(service.listPlans()).resolves.toMatchObject([{ code: 'business' }]);
  });
});

describe('FeatureFlagService', () => {
  it('loads license, plan features and overrides once when listing features', async () => {
    const repo = repository(undefined);
    repo.getActiveSubscription = vi.fn(async () => subscription());
    repo.getPlanById = vi.fn(async () => plan());
    repo.getPlanByCode = vi.fn(async () => plan());
    repo.listPlanFeatures = vi.fn(async () => [{
      id: 'feature-plan-id',
      planId: 'plan_professional',
      featureKey: 'crm.enabled',
      enabled: true,
      createdAt: '2026-07-07T00:00:00.000Z',
      updatedAt: '2026-07-07T00:00:00.000Z',
    }]);
    repo.listFeatures = vi.fn(async () => [{
      id: 'feature-override-id',
      tenantId: 'tenant_1',
      companyId: 'company_1',
      featureKey: 'finance.enabled',
      enabled: false,
      source: 'override',
      createdAt: '2026-07-07T00:00:00.000Z',
      updatedAt: '2026-07-07T00:00:00.000Z',
    }]);
    const service = new FeatureFlagService(repo);

    await expect(service.listFeatures({ tenantId: 'tenant_1', companyId: 'company_1' }))
      .resolves.toEqual([
        expect.objectContaining({ featureKey: 'crm.enabled', allowed: true, source: 'plan' }),
        expect.objectContaining({ featureKey: 'finance.enabled', allowed: false, source: 'override' }),
      ]);
    expect(repo.getActiveSubscription).toHaveBeenCalledTimes(1);
    expect(repo.getPlanById).toHaveBeenCalledTimes(1);
    expect(repo.getPlanByCode).toHaveBeenCalledTimes(1);
    expect(repo.listPlanFeatures).toHaveBeenCalledTimes(1);
    expect(repo.listFeatures).toHaveBeenCalledTimes(1);
    expect(repo.events.map((event) => event.eventType)).toEqual([
      'license_validated',
      'feature_checked',
      'feature_denied',
    ]);
  });
});

describe('recursos conferidos no mesmo pedido', () => {
  const scope = { tenantId: 'tenant_1', companyId: 'company_1' };
  const KEY = 'crm.enabled';
  const at = '2026-07-07T00:00:00.000Z';
  const flag = (enabled: boolean, companyId?: string) => ({ id: `flag-${companyId ?? 'grupo'}`, tenantId: 'tenant_1', ...(companyId ? { companyId } : {}), featureKey: KEY, enabled, source: 'override' as const, createdAt: at, updatedAt: at });
  const LIGADO = [undefined, true, false] as const;

  function cenario(licensed: boolean, own?: boolean, group?: boolean, inPlan?: boolean) {
    const repo = repository(undefined);
    repo.getActiveSubscription = vi.fn(async () => (licensed ? subscription() : undefined));
    repo.listSubscribedCompanyIds = vi.fn(async () => []);
    repo.getPlanById = vi.fn(async () => plan());
    repo.getPlanByCode = vi.fn(async () => plan());
    repo.listFeatures = vi.fn(async () => [...(group === undefined ? [] : [flag(group)]), ...(own === undefined ? [] : [flag(own, 'company_1')])]);
    repo.listPlanFeatures = vi.fn(async () => (inPlan === undefined ? [] : [{ id: 'pf', planId: 'plan_professional', featureKey: KEY, enabled: inPlan, createdAt: at, updatedAt: at }]));
    return { repo, service: new FeatureFlagService(repo) };
  }

  it('em toda combinação de licença, liberação e plano, a resposta é a da regra; a repetição não lê nem registra de novo', async () => {
    let casos = 0;
    for (const licensed of [true, false]) for (const own of LIGADO) for (const group of LIGADO) for (const inPlan of LIGADO) {
      const { repo, service } = cenario(licensed, own, group, inPlan);
      const override = own ?? group;
      const esperado = licensed
        ? override === undefined
          ? inPlan === undefined ? 'BILLING_FEATURE_NOT_CONFIGURED' : inPlan ? undefined : 'BILLING_FEATURE_DISABLED'
          : override ? undefined : 'BILLING_FEATURE_OVERRIDE_DISABLED'
        : override === false ? 'BILLING_FEATURE_OVERRIDE_DISABLED' : undefined;
      const resposta = (work: Promise<void>) => work.then(() => undefined, (error: { code: string; statusCode: number }) => { expect(error.statusCode).toBe(403); return error.code; });
      const nome = JSON.stringify({ licensed, own, group, inPlan });
      const conferir = service.moduleFeatures(scope);
      expect(await Promise.all([resposta(conferir(KEY)), resposta(conferir(` ${KEY.toUpperCase()} `)), resposta(conferir(KEY))]), nome).toEqual([esperado, esperado, esperado]);
      expect(repo.listFeatures, nome).toHaveBeenCalledTimes(1);
      expect(repo.events.map((event) => event.eventType), nome).toEqual([licensed ? (esperado ? 'feature_denied' : 'feature_checked') : 'license_denied']);
      expect(await resposta(service.requireModuleFeature({ ...scope, featureKey: KEY })), nome).toBe(esperado);
      casos += 1;
    }
    expect(casos).toBe(54);
  });

  it('o pedido seguinte lê de novo: a licença que acabou vale na hora', async () => {
    const { repo, service } = cenario(true, undefined, undefined, false);
    await expect(service.moduleFeatures(scope)(KEY)).rejects.toMatchObject({ code: 'BILLING_FEATURE_DISABLED' });
    repo.listPlanFeatures = vi.fn(async () => [{ id: 'pf', planId: 'plan_professional', featureKey: KEY, enabled: true, createdAt: at, updatedAt: at }]);
    await expect(service.moduleFeatures(scope)(KEY)).resolves.toBeUndefined();
  });
});

describe('StripeCustomerService', () => {
  it('returns an existing customer without writing a duplicate', async () => {
    const repo = repository(undefined);
    const existing = customer();
    repo.getCustomerByCompany = vi.fn(async () => existing);
    repo.saveCustomer = vi.fn();

    await expect(new StripeCustomerService(repo).getOrCreateCustomer({
      tenantId: 'tenant_1',
      companyId: 'company_1',
    })).resolves.toBe(existing);

    expect(repo.saveCustomer).not.toHaveBeenCalled();
  });

  it('normalizes a new customer before persisting it', async () => {
    const repo = repository(undefined);
    repo.getCustomerByCompany = vi.fn(async () => undefined);
    repo.saveCustomer = vi.fn(async (input: BillingCustomer) => input);

    const result = await new StripeCustomerService(repo).getOrCreateCustomer({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      email: ' OWNER@EXAMPLE.COM ',
      name: ` ${'A'.repeat(180)} `,
    });

    expect(result.email).toBe('owner@example.com');
    expect(result.name).toHaveLength(160);
    expect(result.status).toBe('active');
  });
});

describe('StripeCheckoutService', () => {
  it('creates an authenticated checkout session and records an audit event', async () => {
    const repo = repository(undefined);
    repo.getPlanByCode = vi.fn(async () => plan());
    const stripeGateway = gateway();

    const result = await new StripeCheckoutService(repo, stripeGateway).createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    });

    expect(result.checkoutSessionId).toBe('cs_123');
    expect(stripeGateway.createCheckoutSession).toHaveBeenCalledOnce();
    expect(repo.events[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      eventType: 'checkout_session_created',
      status: 'recorded',
      metadata: {
        planCode: 'professional',
        interval: 'monthly',
        checkoutSessionId: 'cs_123',
      },
    });
  });

  it('delegates active plans without requiring Stripe price ids in the provider-neutral service', async () => {
    const repo = repository(undefined);
    repo.getPlanByCode = vi.fn(async () => plan({ stripeYearlyPriceId: undefined }));
    const stripeGateway = gateway();

    await expect(new StripeCheckoutService(repo, stripeGateway).createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'yearly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    })).resolves.toMatchObject({
      checkoutSessionId: 'cs_123',
    });

    expect(stripeGateway.createCheckoutSession).toHaveBeenCalledOnce();
    expect(repo.events).toHaveLength(1);
  });

  it('fails closed when the requested plan is inactive', async () => {
    const repo = repository(undefined);
    repo.getPlanByCode = vi.fn(async () => plan({ status: 'archived' }));
    const stripeGateway = gateway();

    await expect(new StripeCheckoutService(repo, stripeGateway).createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'yearly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    })).rejects.toMatchObject({
      code: 'BILLING_PLAN_UNAVAILABLE',
      statusCode: 400,
    });

    expect(stripeGateway.createCheckoutSession).not.toHaveBeenCalled();
    expect(repo.events).toHaveLength(0);
  });
});

describe('StripePortalService', () => {
  it('creates a portal session only for companies with a Stripe customer', async () => {
    const repo = repository(undefined);
    repo.getCustomerByCompany = vi.fn(async () => customer());
    const stripeGateway = gateway();

    const result = await new StripePortalService(repo, stripeGateway).createPortalSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      returnUrl: 'https://app.dz23.com.br/billing',
    });

    expect(result.portalSessionId).toBe('bps_123');
    expect(stripeGateway.createPortalSession).toHaveBeenCalledOnce();
    expect(repo.events[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      eventType: 'portal_session_created',
      status: 'recorded',
      metadata: { portalSessionId: 'bps_123' },
    });
  });

  it('does not call Stripe when the customer is not ready', async () => {
    const repo = repository(undefined);
    repo.getCustomerByCompany = vi.fn(async () => customer({ stripeCustomerId: undefined }));
    const stripeGateway = gateway();

    await expect(new StripePortalService(repo, stripeGateway).createPortalSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      returnUrl: 'https://app.dz23.com.br/billing',
    })).rejects.toMatchObject({
      code: 'BILLING_CUSTOMER_NOT_FOUND',
      statusCode: 400,
    });

    expect(stripeGateway.createPortalSession).not.toHaveBeenCalled();
  });
});

describe('SubscriptionService', () => {
  it('cancels a subscription and records an audit event', async () => {
    const current = subscription();
    const repo = repository(current);
    const result = await new SubscriptionService(repo).cancelSubscription({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      subscriptionId: 'sub_1',
      cancelAtPeriodEnd: true,
    });

    // Sem vínculo com a Stripe: os dias que restam continuam valendo.
    expect(result).toEqual({ canceled: true, subscriptionId: 'sub_1', message: expect.stringMatching(/^Sua assinatura termina em /u), cancelAtPeriodEnd: true, accessEndsAt: current.currentPeriodEnd });
    expect(repo.updateSubscriptionStatus).toHaveBeenCalledWith({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      subscriptionId: 'sub_1',
      status: 'active',
      cancelAtPeriodEnd: true,
    });
    expect(repo.events).toHaveLength(1);
    expect(repo.events[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      eventType: 'subscription_canceled',
      status: 'recorded',
      metadata: {
        subscriptionId: 'sub_1',
        cancelAtPeriodEnd: true,
        requestedAtPeriodEnd: true,
        provider: 'none',
      },
    });
  });

  it('never reactivates locally: past_due answers 409 and nothing changes', async () => {
    // F0-D6f (DEC-53 ampliada): nenhum status volta a 'active' pelo banco local; quem
    // reativa é a Stripe (Portal ou novo checkout) e o webhook traz o estado.
    const repo = repository(subscription({ status: 'past_due' }));
    await expect(new SubscriptionService(repo).reactivateSubscription({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      subscriptionId: 'sub_1',
    })).rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT', statusCode: 409 });

    expect(repo.updateSubscriptionStatus).not.toHaveBeenCalled();
    expect(repo.events).toHaveLength(0);
  });

  it('fails closed when the subscription belongs to another company', async () => {
    const repo = repository(subscription({ companyId: 'company_other' }));

    await expect(new SubscriptionService(repo).cancelSubscription({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      subscriptionId: 'sub_1',
    })).rejects.toMatchObject({
      code: 'BILLING_SUBSCRIPTION_NOT_FOUND',
      statusCode: 404,
    } satisfies Partial<BillingSubscriptionError>);

    expect(repo.events).toHaveLength(0);
  });
});

describe('InvoiceService', () => {
  it('records paid invoice events without leaking raw payment data', async () => {
    const repo = repository(undefined);

    await new InvoiceService(repo).recordInvoiceEvent({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      stripeInvoiceId: 'in_123',
      status: 'paid',
    });

    expect(repo.events[0]).toMatchObject({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      eventType: 'webhook_processed',
      status: 'processed',
      metadata: {
        stripeInvoiceId: 'in_123',
        status: 'paid',
      },
    });
    expect(JSON.stringify(repo.events[0])).not.toMatch(/secret|token|password|rawBody/iu);
  });

  it('records failed invoice events with a controlled reason code', async () => {
    const repo = repository(undefined);

    await new InvoiceService(repo).recordInvoiceEvent({
      tenantId: 'tenant_1',
      status: 'payment_failed',
    });

    expect(repo.events[0]).toMatchObject({
      tenantId: 'tenant_1',
      eventType: 'webhook_processed',
      status: 'failed',
      reasonCode: 'INVOICE_PAYMENT_FAILED',
      metadata: { status: 'payment_failed' },
    });
  });
});
