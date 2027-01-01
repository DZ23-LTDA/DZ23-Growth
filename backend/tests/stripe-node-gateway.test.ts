import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BillingCustomer, BillingPlan } from '../api/src/billing/billing.types.js';
import type { BillingRepository } from '../api/src/billing/repositories/index.js';

const stripeMocks = vi.hoisted(() => ({
  checkoutCreate: vi.fn(),
  portalCreate: vi.fn(),
}));

vi.mock('stripe', () => ({
  default: vi.fn(function StripeMock() {
    return {
      checkout: {
        sessions: {
          create: stripeMocks.checkoutCreate,
        },
      },
      billingPortal: {
        sessions: {
          create: stripeMocks.portalCreate,
        },
      },
    };
  }),
}));

function plan(overrides: Partial<BillingPlan> = {}): BillingPlan {
  return {
    id: 'plan_professional',
    code: 'professional',
    name: 'Professional',
    status: 'active',
    stripeProductId: 'prod_professional',
    stripeMonthlyPriceId: 'price_monthly',
    stripeSixMonthPriceId: 'price_six_month',
    stripeYearlyPriceId: 'price_yearly',
    limits: {},
    permissions: [],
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
    status: 'active',
    metadata: {},
    createdAt: '2026-07-07T00:00:00.000Z',
    updatedAt: '2026-07-07T00:00:00.000Z',
    ...overrides,
  };
}

function repository(overrides: {
  plan?: BillingPlan | undefined;
  customer?: BillingCustomer | undefined;
} = {}): BillingRepository {
  return {
    getPlanByCode: vi.fn(async () => overrides.plan ?? plan()),
    getCustomerByCompany: vi.fn(async () => overrides.customer ?? customer()),
    getPlanById: vi.fn(),
    listPlans: vi.fn(),
    upsertPlan: vi.fn(),
    listPlanFeatures: vi.fn(),
    upsertPlanFeature: vi.fn(),
    saveCustomer: vi.fn(),
    getActiveSubscription: vi.fn(),
    getSubscriptionByStripeId: vi.fn(),
    saveSubscription: vi.fn(),
    updateSubscriptionStatus: vi.fn(),
    enableFeature: vi.fn(),
    disableFeature: vi.fn(),
    hasFeature: vi.fn(),
    listFeatures: vi.fn(),
    recordBillingEvent: vi.fn(),
    getWebhookEvent: vi.fn(),
    recordWebhookEvent: vi.fn(),
  } as unknown as BillingRepository;
}

describe('StripeNodeBillingGateway', () => {
  beforeEach(() => {
    stripeMocks.checkoutCreate.mockReset();
    stripeMocks.portalCreate.mockReset();
  });

  it('creates an authenticated checkout session using persisted plan and customer metadata', async () => {
    stripeMocks.checkoutCreate.mockResolvedValueOnce({
      id: 'cs_123',
      url: 'https://checkout.stripe.test/session',
    });
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

    const result = await new StripeNodeBillingGateway({
      secretKey: 'sk_test_redacted',
      repository: repository(),
    }).createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    });

    expect(result).toEqual({
      checkoutSessionId: 'cs_123',
      url: 'https://checkout.stripe.test/session',
      provider: 'stripe',
    });
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'subscription',
      customer: 'stripe_cus_1',
      line_items: [{ price: 'price_monthly', quantity: 1 }],
      metadata: expect.objectContaining({
        tenantId: 'tenant_1',
        companyId: 'company_1',
        planCode: 'professional',
        interval: 'monthly',
      }),
    }), { timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
  });

  it('creates a public checkout session with provisioning metadata and optional phone', async () => {
    stripeMocks.checkoutCreate.mockResolvedValueOnce({
      id: 'cs_public_123',
      url: 'https://checkout.stripe.test/public',
    });
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

    const result = await new StripeNodeBillingGateway({
      secretKey: 'sk_test_redacted',
      repository: repository(),
    }).createPublicCheckoutSession({
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner',
      companyName: 'DZ23 Demo',
      tenantSlug: 'demo',
      companySlug: 'demo-company',
      planCode: 'business',
      interval: 'yearly',
      successUrl: 'https://app.dz23.com.br/onboarding/success',
      cancelUrl: 'https://app.dz23.com.br/planos',
      phone: '+5500000000000',
    });

    expect(result.checkoutSessionId).toBe('cs_public_123');
    expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      customer_email: 'owner@example.com',
      client_reference_id: 'owner@example.com',
      line_items: [{ price: 'price_yearly', quantity: 1 }],
      metadata: expect.objectContaining({
        checkoutType: 'tenant_provisioning',
        ownerEmail: 'owner@example.com',
        phone: '+5500000000000',
      }),
    }), { timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
  });

  it('selects the semestral Stripe Price without falling back to annual', async () => {
    stripeMocks.checkoutCreate.mockResolvedValueOnce({
      id: 'cs_six_month',
      url: 'https://checkout.stripe.test/six-month',
    });
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

    await new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repository() })
      .createCheckoutSession({
        tenantId: 'tenant_1',
        companyId: 'company_1',
        planCode: 'professional',
        interval: 'sixMonth',
        successUrl: 'https://app.dz23.com.br/billing/success',
        cancelUrl: 'https://app.dz23.com.br/billing/cancel',
      });

    expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [{ price: 'price_six_month', quantity: 1 }],
      metadata: expect.objectContaining({ interval: 'sixMonth' }),
    }), { timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
  });

  it('creates Starter as a Stripe subscription with exactly 14 trial days and no card required (D19)', async () => {
    stripeMocks.checkoutCreate.mockResolvedValueOnce({ id: 'cs_starter', url: 'https://checkout.stripe.test/starter' });
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');
    const starterPlan = plan({ code: 'starter', name: 'Starter' });

    await new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repository({ plan: starterPlan }) })
      .createPublicCheckoutSession({
        ownerEmail: 'starter@example.com', ownerName: 'Starter Owner', companyName: 'Starter Company',
        tenantSlug: 'starter', companySlug: 'starter-company', planCode: 'starter', interval: 'monthly', trialClaimId: 'reserva-1',
        successUrl: 'https://app.dz23.com.br/checkout/success', cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
      });

    expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'subscription',
      payment_method_collection: 'if_required',
      subscription_data: expect.objectContaining({
        trial_period_days: 14,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
        metadata: expect.objectContaining({ planCode: 'starter' }),
      }),
    }), { timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
  });

  it('fails closed when a Stripe price is missing', async () => {
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

    await expect(new StripeNodeBillingGateway({
      secretKey: 'sk_test_redacted',
      repository: repository({ plan: plan({ stripeMonthlyPriceId: undefined }) }),
    }).createCheckoutSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/billing/success',
      cancelUrl: 'https://app.dz23.com.br/billing/cancel',
    })).rejects.toMatchObject({
      code: 'STRIPE_PRICE_NOT_CONFIGURED',
      statusCode: 400,
    });

    expect(stripeMocks.checkoutCreate).not.toHaveBeenCalled();
  });

  it('creates a portal session only when a Stripe customer exists', async () => {
    stripeMocks.portalCreate.mockResolvedValueOnce({
      id: 'bps_123',
      url: 'https://billing.stripe.test/session',
    });
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');

    const result = await new StripeNodeBillingGateway({
      secretKey: 'sk_test_redacted',
      repository: repository(),
    }).createPortalSession({
      tenantId: 'tenant_1',
      companyId: 'company_1',
      returnUrl: 'https://app.dz23.com.br/billing',
    });

    expect(result).toEqual({
      portalSessionId: 'bps_123',
      url: 'https://billing.stripe.test/session',
    });
    expect(stripeMocks.portalCreate).toHaveBeenCalledWith({
      customer: 'stripe_cus_1',
      return_url: 'https://app.dz23.com.br/billing',
    });
  });
});
