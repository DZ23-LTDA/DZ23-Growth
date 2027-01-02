import { createHash, createHmac, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  BillingService,
  BillingRepositoryFactory,
  BillingProvisioningService,
  BillingPortalError,
  BillingGatewayUnavailableError,
  InMemoryBillingRepository,
  InMemoryBillingProvisioningRepository,
  NullProvisioningEmailSender,
  SeedBillingPlansUseCase,
  StripeCustomerService,
  StripePortalService,
  StripeWebhookService,
  createBillingPlansFromEnv,
  verifyStripeSignature,
} from '../api/src/billing/index.js';
import { buildApp } from '../api/src/app.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { handleCreateCheckoutSession } from '../api/src/routes/billing/index.js';
import { handleLicenseFeatures, handleLicenseLimits, handleLicenseStatus } from '../api/src/routes/license/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type {
  BillingEventRecord,
  BillingSubscription,
  CheckoutSessionInput,
  CheckoutSessionResult,
  PortalSessionInput,
  PortalSessionResult,
  PublicCheckoutSessionInput,
  PublicCheckoutSessionResult,
} from '../api/src/billing/index.js';
import { AccountChangeService, Argon2PasswordVerifier, CredentialsService, InMemorySecondFactorRequestRepository } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import type { BillingCheckoutGateway } from '../api/src/billing/index.js';

const tenantId = 'tenant-1';
const companyId = 'company-1';
const otherCompanyId = 'company-2';

function billingService(gateway?: BillingCheckoutGateway): BillingService {
  const env = validEnv({
    STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
    STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    STRIPE_PRICE_PROFESSIONAL_YEARLY: 'price_professional_yearly',
  });
  return new BillingService(
    new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(env).env) }),
    gateway ? { checkoutGateway: gateway, stripeWebhookSecret: 'whsec_test' } : { stripeWebhookSecret: 'whsec_test' },
  );
}

class FakeBillingGateway implements BillingCheckoutGateway {
  async createCheckoutSession(input: CheckoutSessionInput): Promise<CheckoutSessionResult> {
    return {
      checkoutSessionId: `cs_${input.planCode}_${input.interval}`,
      url: 'https://checkout.stripe.test/session',
    };
  }

  async createPublicCheckoutSession(input: PublicCheckoutSessionInput): Promise<PublicCheckoutSessionResult> {
    return {
      checkoutSessionId: `cs_public_${input.planCode}_${input.interval}`,
      url: 'https://checkout.stripe.test/public-session',
    };
  }

  async createPortalSession(_input: PortalSessionInput): Promise<PortalSessionResult> {
    return {
      portalSessionId: 'bps_test',
      url: 'https://billing.stripe.test/portal',
    };
  }
}

class AuditedInMemoryBillingRepository extends InMemoryBillingRepository {
  readonly recordedEvents: BillingEventRecord[] = [];

  override async recordBillingEvent(event: BillingEventRecord): Promise<BillingEventRecord> {
    this.recordedEvents.push(event);
    return super.recordBillingEvent(event);
  }
}

async function processSignedWebhook(
  service: StripeWebhookService,
  event: Record<string, unknown>,
) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', 'whsec_test')
    .update(`${timestamp}.${payload.toString('utf8')}`)
    .digest('hex');

  return service.process({
    rawBody: payload,
    signatureHeader: `t=${timestamp},v1=${signature}`,
  });
}

describe('Billing Backend Enterprise', () => {
  it('selects Drizzle repository when database is connected and blocks silent production fallback', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'production' }));
    const connectedDatabase = {
      health: async () => ({ status: 'connected' }),
    };
    const disconnectedDatabase = {
      health: async () => ({ status: 'disconnected' }),
    };
    const persistenceClient = new InMemoryBillingRepository({ plans: [] });
    const connectedFactory = new BillingRepositoryFactory(
      config,
      connectedDatabase as never,
      { persistenceClient },
    );
    const disconnectedFactory = new BillingRepositoryFactory(
      config,
      disconnectedDatabase as never,
    );

    await expect(connectedFactory.health()).resolves.toMatchObject({
      status: 'connected',
      repository: 'drizzle',
    });
    await expect((await connectedFactory.create()).repository.listPlans()).resolves.toEqual([]);
    await expect(disconnectedFactory.health()).resolves.toMatchObject({
      status: 'unavailable',
      repository: 'unavailable',
      error: 'BILLING_UNAVAILABLE',
    });
    await expect((await disconnectedFactory.create()).repository.listPlans())
      .rejects.toMatchObject({ code: 'BILLING_UNAVAILABLE' });
  });

  it('keeps in-memory fallback only for development/test when database is disconnected', async () => {
    const config = ConfigService.fromEnv(validEnv({ NODE_ENV: 'test' }));
    const factory = new BillingRepositoryFactory(
      config,
      { health: async () => ({ status: 'disconnected' }) } as never,
    );

    await expect(factory.health()).resolves.toMatchObject({
      status: 'fallback',
      repository: 'in-memory',
    });
  });

  it('seeds plans and features idempotently from environment-safe config', async () => {
    const env = ConfigService.fromEnv(validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
      STRIPE_PRICE_PROFESSIONAL_YEARLY: 'price_professional_yearly',
    })).env;
    const repository = new InMemoryBillingRepository({ plans: [] });
    const useCase = new SeedBillingPlansUseCase(repository, env);

    await expect(useCase.execute()).resolves.toMatchObject({
      plansUpserted: 4,
      planCodes: ['starter', 'professional', 'business', 'enterprise'],
    });
    await expect(useCase.execute()).resolves.toMatchObject({
      plansUpserted: 4,
    });
    await expect(repository.listPlans()).resolves.toHaveLength(4);
    const professional = await repository.getPlanByCode('professional');
    expect(professional).toMatchObject({
      stripeProductId: 'prod_professional',
      stripeMonthlyPriceId: 'price_professional_monthly',
    });
    await expect(repository.listPlanFeatures(professional!.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ featureKey: 'sofia.memory' }),
      ]),
    );
  });

  it('loads Starter, Professional, Business and Enterprise plans from environment-ready catalog', async () => {
    const service = billingService();
    const plans = await service.listPlans();

    expect(plans.map((plan) => plan.code)).toEqual([
      'starter',
      'professional',
      'business',
      'enterprise',
    ]);
    expect(plans.find((plan) => plan.code === 'professional')).toMatchObject({
      stripeProductId: 'prod_professional',
      stripeMonthlyPriceId: 'price_professional_monthly',
      stripeYearlyPriceId: 'price_professional_yearly',
    });
    const professional = plans.find((plan) => plan.code === 'professional')!;
    const repository = new InMemoryBillingRepository({ plans });
    await expect(repository.listPlanFeatures(professional.id)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          featureKey: 'whatsapp.evolution',
          enabled: true,
          limitValue: 1,
        }),
      ]),
    );
  });

  it('manages backend feature flags without hardcoded feature decisions', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const starter = plans.find((item) => item.code === 'starter')!;
    const now = new Date('2026-07-03T12:00:00.000Z');
    const service = new BillingService(new InMemoryBillingRepository({
      plans,
      subscriptions: [{
        id: randomUUID(),
        tenantId,
        companyId,
        billingCustomerId: randomUUID(),
        planId: starter.id,
        status: 'active',
        interval: 'monthly',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }],
    }));

    // D18: o Starter tem todas as funções; o direito que ele não compra é o
    // suporte prioritário, e é nele que a exceção por empresa se prova.
    await expect(service.features.hasFeature({ tenantId, companyId, featureKey: 'support.priority' }))
      .resolves.toBe(false);
    await service.features.enableFeature({ tenantId, companyId, featureKey: 'support.priority' });
    await expect(service.features.hasFeature({ tenantId, companyId, featureKey: 'support.priority' }))
      .resolves.toBe(true);
    await service.features.disableFeature({ tenantId, companyId, featureKey: 'support.priority' });
    await expect(service.features.hasFeature({ tenantId, companyId, featureKey: 'support.priority' }))
      .resolves.toBe(false);
  });

  it('validates license active, trial, grace period and canceled states', async () => {
    const env = ConfigService.fromEnv(validEnv({ STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_monthly' })).env;
    const plans = createBillingPlansFromEnv(env);
    const plan = plans.find((item) => item.code === 'professional');
    expect(plan).toBeDefined();
    const now = new Date('2026-07-03T12:00:00.000Z');
    const base: BillingSubscription = {
      id: randomUUID(),
      tenantId,
      companyId,
      billingCustomerId: randomUUID(),
      planId: plan!.id,
      status: 'active',
      interval: 'monthly',
      cancelAtPeriodEnd: false,
      currentPeriodEnd: '2026-08-03T12:00:00.000Z',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };
    const repository = new InMemoryBillingRepository({
      plans,
      subscriptions: [base],
    });
    const service = new BillingService(repository);

    await expect(service.licenses.validateLicense({ tenantId, companyId, now }))
      .resolves.toMatchObject({ allowed: true, status: 'active', planCode: 'professional' });

    await repository.updateSubscriptionStatus({ tenantId: base.tenantId, companyId: base.companyId, subscriptionId: base.id, status: 'past_due' });
    const graceSubscription = await repository.getActiveSubscription({ tenantId, companyId });
    await repository.saveSubscription({
      ...graceSubscription!,
      gracePeriodEndsAt: '2026-07-10T12:00:00.000Z',
    });
    await expect(service.licenses.validateLicense({ tenantId, companyId, now }))
      .resolves.toMatchObject({ allowed: true, status: 'grace_period' });

    await repository.updateSubscriptionStatus({ tenantId: base.tenantId, companyId: base.companyId, subscriptionId: base.id, status: 'canceled' });
    await expect(service.licenses.validateLicense({ tenantId, companyId, now }))
      .resolves.toMatchObject({ allowed: false, status: 'canceled' });
  });

  it('returns past_due when payment is late after grace period', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const plan = plans.find((item) => item.code === 'professional')!;
    const now = new Date('2026-07-03T12:00:00.000Z');
    const repository = new InMemoryBillingRepository({
      plans,
      subscriptions: [{
        id: randomUUID(),
        tenantId,
        companyId,
        billingCustomerId: randomUUID(),
        planId: plan.id,
        status: 'past_due',
        interval: 'monthly',
        cancelAtPeriodEnd: false,
        gracePeriodEndsAt: '2026-07-01T12:00:00.000Z',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }],
    });
    const service = new BillingService(repository);

    await expect(service.licenses.validateLicense({ tenantId, companyId, now }))
      .resolves.toMatchObject({ allowed: false, status: 'past_due', reasonCode: 'BILLING_LICENSE_PAST_DUE' });
  });

  it('evaluates effective plan features and plan limits from the active license', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const starter = plans.find((item) => item.code === 'starter')!;
    const professional = plans.find((item) => item.code === 'professional')!;
    const now = new Date('2026-07-03T12:00:00.000Z');
    const repository = new InMemoryBillingRepository({
      plans,
      subscriptions: [{
        id: randomUUID(),
        tenantId,
        companyId,
        billingCustomerId: randomUUID(),
        planId: professional.id,
        status: 'active',
        interval: 'monthly',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }, {
        id: randomUUID(),
        tenantId,
        companyId: otherCompanyId,
        billingCustomerId: randomUUID(),
        planId: starter.id,
        status: 'active',
        interval: 'monthly',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }],
    });
    const service = new BillingService(repository);

    // D18: as funções são as mesmas nos dois planos (Sofia, contratos)...
    await expect(service.features.checkFeature({ tenantId, companyId, featureKey: 'sofia.ai', now }))
      .resolves.toMatchObject({ allowed: true, source: 'plan', reasonCode: 'BILLING_FEATURE_ENABLED' });
    await expect(service.features.checkFeature({ tenantId, companyId: otherCompanyId, featureKey: 'sofia.ai', now }))
      .resolves.toMatchObject({ allowed: true, source: 'plan', reasonCode: 'BILLING_FEATURE_ENABLED' });
    await expect(service.features.checkFeature({ tenantId, companyId: otherCompanyId, featureKey: 'modules.premium', now }))
      .resolves.toMatchObject({ allowed: true, source: 'plan', reasonCode: 'BILLING_FEATURE_ENABLED' });
    // ...e o que o plano não vende continua negado pela licença ativa.
    await expect(service.features.checkFeature({ tenantId, companyId, featureKey: 'support.priority', now }))
      .resolves.toMatchObject({ allowed: false, source: 'plan', reasonCode: 'BILLING_FEATURE_DISABLED' });
    // A diferença entre planos está no limite: o Starter manda 100 mensagens da Sofia.
    await expect(service.features.checkFeature({ tenantId, companyId: otherCompanyId, featureKey: 'sofia.ai', now }))
      .resolves.toMatchObject({ limitValue: 100 });
    await expect(service.features.getPlanLimits({ tenantId, companyId }))
      .resolves.toMatchObject({
        allowed: true,
        limits: {
          users: 2, // Controle (professional) desde a DEC-67
          companies: 1,
          whatsappNumbers: 1,
          fiscalDocumentsPerMonth: 200,
          sofiaMessagesPerMonth: 500,
          storageGb: 20,
        },
      });
  });

  it('honors feature overrides without bypassing invalid licenses', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const starter = plans.find((item) => item.code === 'starter')!;
    const now = new Date('2026-07-03T12:00:00.000Z');
    const repository = new InMemoryBillingRepository({
      plans,
      subscriptions: [{
        id: randomUUID(),
        tenantId,
        companyId,
        billingCustomerId: randomUUID(),
        planId: starter.id,
        status: 'active',
        interval: 'monthly',
        currentPeriodEnd: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
        cancelAtPeriodEnd: false,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      }],
    });
    const service = new BillingService(repository);

    await service.features.enableFeature({ tenantId, companyId, featureKey: 'sofia.ai' });
    await expect(service.features.checkFeature({ tenantId, companyId, featureKey: 'sofia.ai', now }))
      .resolves.toMatchObject({ allowed: true, source: 'override' });

    const subscription = await repository.getActiveSubscription({ tenantId, companyId });
    await repository.updateSubscriptionStatus({ tenantId: subscription!.tenantId, companyId: subscription!.companyId, subscriptionId: subscription!.id, status: 'canceled' });
    await expect(service.features.checkFeature({ tenantId, companyId, featureKey: 'sofia.ai', now }))
      .resolves.toMatchObject({ allowed: false, reasonCode: 'BILLING_LICENSE_CANCELED' });
  });

  it('audits platform owner feature bypass without granting silent bypass to normal actors', async () => {
    const repository = new AuditedInMemoryBillingRepository({ plans: [] });
    const service = new BillingService(repository);

    await expect(service.features.checkFeature({
      tenantId,
      companyId,
      featureKey: 'support.priority',
      actorId: 'platform-owner-1',
      actorRole: 'platform_owner',
      requestId: 'req-1',
    })).resolves.toMatchObject({
      allowed: true,
      source: 'admin_bypass',
      reasonCode: 'BILLING_PLATFORM_OWNER_BYPASS',
    });
    await expect(service.features.checkFeature({
      tenantId,
      companyId,
      featureKey: 'support.priority',
      actorRole: 'manager',
    })).resolves.toMatchObject({
      allowed: false,
      reasonCode: 'BILLING_LICENSE_NOT_FOUND',
    });
    expect(repository.recordedEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'license_admin_bypass',
        reasonCode: 'BILLING_PLATFORM_OWNER_BYPASS',
      }),
    ]));
  });

  it('creates checkout through Stripe gateway abstraction and fails closed when unconfigured', async () => {
    const input: CheckoutSessionInput = {
      tenantId,
      companyId,
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/success',
      cancelUrl: 'https://app.dz23.com.br/cancel',
    };

    await expect(billingService().createCheckoutSession(input))
      .rejects.toBeInstanceOf(BillingGatewayUnavailableError);
    await expect(billingService(new FakeBillingGateway()).createCheckoutSession(input))
      .resolves.toMatchObject({
        checkoutSessionId: 'cs_professional_monthly',
      });
  });

  it('creates public checkout without requiring an existing tenant or company', async () => {
    const service = billingService(new FakeBillingGateway());
    await expect(service.createPublicCheckoutSession({
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      tenantSlug: 'example-company',
      companySlug: 'example-company',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/checkout/success',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    })).resolves.toEqual({
      checkoutSessionId: 'cs_public_professional_monthly',
      url: 'https://checkout.stripe.test/public-session',
    });
  });

  it('allows Enterprise public checkout when Stripe product and price ids are configured', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_ENTERPRISE: 'prod_enterprise',
      STRIPE_PRICE_ENTERPRISE_MONTHLY: 'price_enterprise_monthly',
      STRIPE_PRICE_ENTERPRISE_YEARLY: 'price_enterprise_yearly',
    });
    const service = new BillingService(
      new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(env).env) }),
      { checkoutGateway: new FakeBillingGateway(), stripeWebhookSecret: 'whsec_test' },
    );

    await expect(service.createPublicCheckoutSession({
      ownerEmail: 'enterprise@example.com',
      ownerName: 'Enterprise Owner',
      companyName: 'Enterprise Company',
      tenantSlug: 'enterprise-company',
      companySlug: 'enterprise-company',
      planCode: 'enterprise',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/checkout/success',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    })).resolves.toEqual({
      checkoutSessionId: 'cs_public_enterprise_monthly',
      url: 'https://checkout.stripe.test/public-session',
    });
  });

  it('creates sanitized billing customers once and reuses existing company customers', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeCustomerService(repository);

    const created = await service.getOrCreateCustomer({
      tenantId,
      companyId,
      email: ' OWNER@EXAMPLE.COM ',
      name: ` ${'A'.repeat(180)} `,
    });
    const reused = await service.getOrCreateCustomer({
      tenantId,
      companyId,
      email: 'ignored@example.com',
      name: 'Ignored Name',
    });

    expect(created).toMatchObject({
      tenantId,
      companyId,
      email: 'owner@example.com',
      status: 'active',
    });
    expect(created.name).toHaveLength(160);
    expect(reused).toEqual(created);
  });

  it('creates billing portal sessions only for companies with a Stripe customer and audits the event', async () => {
    const repository = new AuditedInMemoryBillingRepository();
    const gateway = new FakeBillingGateway();
    const service = new StripePortalService(repository, gateway);

    await expect(service.createPortalSession({
      tenantId,
      companyId,
      returnUrl: 'https://app.dz23.com.br/billing',
    })).rejects.toBeInstanceOf(BillingPortalError);

    await repository.saveCustomer({
      id: randomUUID(),
      tenantId,
      companyId,
      stripeCustomerId: 'cus_portal_ready',
      status: 'active',
      metadata: {},
      createdAt: new Date('2026-07-03T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-03T12:00:00.000Z').toISOString(),
    });

    await expect(service.createPortalSession({
      tenantId,
      companyId,
      returnUrl: 'https://app.dz23.com.br/billing',
    })).resolves.toMatchObject({
      portalSessionId: 'bps_test',
      url: 'https://billing.stripe.test/portal',
    });
    expect(repository.recordedEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'portal_session_created',
        tenantId,
        companyId,
        metadata: { portalSessionId: 'bps_test' },
      }),
    ]));
  });

  it('generates isolated public checkout slugs to avoid tenant collisions', () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const service = new BillingProvisioningService({
      repository: new InMemoryBillingProvisioningRepository(),
      billingRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    const first = service.preparePublicCheckout({
      ownerEmail: 'first@example.com',
      ownerName: 'First Owner',
      companyName: 'Example Company',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/checkout/success',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    });
    const second = service.preparePublicCheckout({
      ownerEmail: 'second@example.com',
      ownerName: 'Second Owner',
      companyName: 'Example Company',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/checkout/success',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    });

    expect(first.ownerEmail).toBe('first@example.com');
    expect(first.tenantSlug).toMatch(/^example-company-[a-f0-9]{8}$/u);
    expect(first.companySlug).toBe(first.tenantSlug);
    expect(second.tenantSlug).toMatch(/^example-company-[a-f0-9]{8}$/u);
    expect(second.companySlug).toBe(second.tenantSlug);
    expect(second.tenantSlug).not.toBe(first.tenantSlug);
  });

  it('provisions tenant, company, owner, workspace, and stores only setup token hash', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    const checkoutInput = {
      checkoutSessionId: 'cs_public_test',
      stripeCustomerId: 'cus_test',
      stripeSubscriptionId: 'sub_test',
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      tenantSlug: 'example-company',
      companySlug: 'example-company',
      planCode: 'professional',
      interval: 'monthly',
    } as const;
    const result = await service.provisionFromCheckout(checkoutInput);
    const replay = await service.provisionFromCheckout(checkoutInput);

    expect(result).toMatchObject({
      emailStatus: 'skipped',
      status: 'email_skipped',
    });
    expect(replay).toEqual(result);
    const record = await provisioningRepository.getOnboardingByCheckoutSession('cs_public_test');
    expect(record).toMatchObject({
      tenantId: result.tenantId,
      companyId: result.companyId,
      userId: result.userId,
      workspaceId: result.workspaceId,
      setupTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
    expect(provisioningRepository.tenantMemberships.get(`${result.tenantId}:${result.userId}`))
      .toMatchObject({ role: 'tenant_owner' });
    expect(provisioningRepository.companyMemberships.get(`${result.tenantId}:${result.companyId}:${result.userId}`))
      .toMatchObject({ role: 'company_owner' });
    expect(JSON.stringify(record)).not.toContain('base64url');
    await expect(billingRepository.getActiveSubscription({
      tenantId: result.tenantId,
      companyId: result.companyId,
    })).resolves.toMatchObject({ stripeSubscriptionId: 'sub_test' });
  });

  it('completes first access onboarding by activating owner and saving credential hash only', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const credentialsRepository = new InMemoryCredentialRepository();
    const passwordVerifier = new Argon2PasswordVerifier();
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(credentialsRepository),
      passwordVerifier,
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    const provisioned = await service.provisionFromCheckout({
      checkoutSessionId: 'cs_first_access',
      stripeCustomerId: 'cus_first_access',
      stripeSubscriptionId: 'sub_first_access',
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      tenantSlug: 'example-company',
      companySlug: 'example-company',
      planCode: 'professional',
      interval: 'monthly',
    });

    const rawSetupToken = 'setup-token-known-to-test';
    const setupTokenHash = createHash('sha256').update(rawSetupToken).digest('hex');
    const onboarding = await provisioningRepository.getOnboardingByCheckoutSession('cs_first_access');
    expect(onboarding).toBeDefined();
    await provisioningRepository.saveOnboardingRequest({
      ...onboarding!,
      setupTokenHash,
      setupTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    const context = await buildTestApp();
    const accounts = new AccountChangeService({
      config,
      database: context.app.database,
      users: context.app.users,
      credentials: new CredentialsService(credentialsRepository),
      sessions: context.app.sessions,
      membership: context.app.membership,
      accountFlows: context.app.accountFlows,
      audit: context.app.authSessionAudit,
      apiKeys: context.app.developerApiKeys,
      secondFactor: { isEnabled: async () => false, newestMethodAt: async () => undefined, reset: async () => undefined, cancelPendingLogins: async () => undefined },
      secondFactorRequests: new InMemorySecondFactorRequestRepository(),
    });
    const password = 'FirstAccess#2026Strong';
    // Senha conhecida em vazamento é recusada antes de gastar o link: o mesmo link serve em seguida.
    await expect(service.completeOnboarding({ token: rawSetupToken, password: 'jesuscristo123' }, accounts))
      .rejects.toMatchObject({ code: 'ONBOARDING_PASSWORD_INVALID' });
    await expect(service.completeOnboarding({
      token: rawSetupToken,
      password,
    }, accounts)).resolves.toMatchObject({
      completed: true,
      loginUrl: `${config.get('APP_PUBLIC_URL')}/auth/login`,
    });

    expect(provisioningRepository.users.get('owner@example.com')).toMatchObject({ status: 'active' });
    const completed = await provisioningRepository.getOnboardingByCheckoutSession('cs_first_access');
    expect(completed).toMatchObject({ status: 'completed' });
    expect(completed?.setupTokenConsumedAt).toBeDefined();

    const credential = await credentialsRepository.getByUserId(provisioned.userId);
    expect(credential).toMatchObject({
      userId: provisioned.userId,
      passwordAlgorithm: 'argon2id',
      passwordVersion: 1,
      status: 'active',
    });
    expect(credential?.passwordHash).not.toBe(password);
    await expect(passwordVerifier.verifyPassword({
      password,
      passwordHash: credential!.passwordHash,
    })).resolves.toMatchObject({ valid: true });
    expect(JSON.stringify({ completed, credential })).not.toContain(password);
    expect(JSON.stringify({ completed, credential })).not.toContain(rawSetupToken);
    await context.close();
  });

  it('requires profile onboarding for a provisioned company and completes it idempotently', async () => {
    const config = ConfigService.fromEnv(validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    }));
    const billingRepository = new InMemoryBillingRepository({
      plans: createBillingPlansFromEnv(config.env),
    });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });
    const provisioned = await service.provisionFromCheckout({
      checkoutSessionId: 'cs_profile_onboarding',
      stripeCustomerId: 'cus_profile_onboarding',
      stripeSubscriptionId: 'sub_profile_onboarding',
      ownerEmail: 'profile-owner@example.com',
      ownerName: 'Profile Owner',
      companyName: 'Profile Company',
      tenantSlug: 'profile-company',
      companySlug: 'profile-company',
      planCode: 'professional',
      interval: 'monthly',
    });

    await expect(service.getProfileOnboardingStatus({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
    })).resolves.toEqual({
      onboardingRequired: true,
      nextRoute: '/onboarding',
      completedAt: null,
    });

    const first = await service.completeProfileOnboarding({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
      actorId: provisioned.userId,
    });
    const second = await service.completeProfileOnboarding({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
      actorId: provisioned.userId,
    });

    expect(first).toEqual({
      completed: true,
      onboardingRequired: false,
      nextRoute: null,
      completedAt: expect.any(String),
    });
    expect(second).toEqual(first);
    await expect(service.getProfileOnboardingStatus({
      tenantId: provisioned.tenantId,
      companyId: provisioned.companyId,
    })).resolves.toEqual({
      onboardingRequired: false,
      nextRoute: null,
      completedAt: first.completedAt,
    });
  });

  it('does not leak profile onboarding state across tenant or company scope', async () => {
    const config = ConfigService.fromEnv(validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    }));
    const service = new BillingProvisioningService({
      repository: new InMemoryBillingProvisioningRepository(),
      billingRepository: new InMemoryBillingRepository({
        plans: createBillingPlansFromEnv(config.env),
      }),
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    await expect(service.getProfileOnboardingStatus({
      tenantId: 'other-tenant',
      companyId: 'other-company',
    })).resolves.toEqual({
      onboardingRequired: false,
      nextRoute: null,
      completedAt: null,
    });
    await expect(service.completeProfileOnboarding({
      tenantId: 'other-tenant',
      companyId: 'other-company',
      actorId: 'actor-1',
    })).rejects.toMatchObject({
      code: 'PROFILE_ONBOARDING_NOT_FOUND',
      statusCode: 404,
    });
  });

  it('blocks public checkout before Stripe when the owner email already belongs to an active user', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    provisioningRepository.users.set('owner@example.com', {
      id: 'existing-user',
      name: 'Existing Owner',
      status: 'active',
    });
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository: new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) }),
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    await expect(service.ensurePublicCheckoutAllowed({
      ownerEmail: ' OWNER@example.com ',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      planCode: 'professional',
      interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/checkout/success',
      cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
    })).rejects.toMatchObject({
      code: 'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED',
      statusCode: 409,
    });
  });

  it('rejects public onboarding for an already active user', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    provisioningRepository.users.set('owner@example.com', {
      id: 'existing-user',
      name: 'Existing Owner',
      status: 'active',
    });
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    await expect(service.provisionFromCheckout({
      checkoutSessionId: 'cs_public_existing_user',
      stripeCustomerId: 'cus_existing',
      stripeSubscriptionId: 'sub_existing',
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      tenantSlug: 'example-company',
      companySlug: 'example-company',
      planCode: 'professional',
      interval: 'monthly',
    })).rejects.toMatchObject({
      code: 'BILLING_ONBOARDING_EMAIL_ALREADY_REGISTERED',
      statusCode: 409,
    });
    expect(provisioningRepository.tenants.size).toBe(0);
    expect(provisioningRepository.companies.size).toBe(0);
    await expect(provisioningRepository.getOnboardingByCheckoutSession('cs_public_existing_user'))
      .resolves.toBeUndefined();
  });

  it('blocks pending owner reuse without moving existing self-service memberships', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    provisioningRepository.users.set('owner@example.com', {
      id: 'pending-owner',
      name: 'Pending Owner',
      status: 'pending',
    });
    provisioningRepository.tenants.set('old-tenant', {
      id: 'old-tenant-id',
      slug: 'old-tenant',
      name: 'Old Tenant',
      status: 'active',
    });
    provisioningRepository.companies.set('old-tenant-id:old-company', {
      id: 'old-company-id',
      tenantId: 'old-tenant-id',
      slug: 'old-company',
      name: 'Old Company',
      status: 'active',
    });
    provisioningRepository.tenantMemberships.set('old-tenant-id:pending-owner', {
      tenantId: 'old-tenant-id',
      userId: 'pending-owner',
      role: 'tenant_owner',
    });
    provisioningRepository.companyMemberships.set('old-tenant-id:old-company-id:pending-owner', {
      tenantId: 'old-tenant-id',
      companyId: 'old-company-id',
      userId: 'pending-owner',
      role: 'company_owner',
    });
    const service = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });

    await expect(service.provisionFromCheckout({
      checkoutSessionId: 'cs_public_pending_reuse',
      stripeCustomerId: 'cus_pending_reuse',
      stripeSubscriptionId: 'sub_pending_reuse',
      ownerEmail: 'owner@example.com',
      ownerName: 'Owner Example',
      companyName: 'Example Company',
      tenantSlug: 'example-company',
      companySlug: 'example-company',
      planCode: 'professional',
      interval: 'monthly',
    })).rejects.toMatchObject({
      code: 'BILLING_ONBOARDING_EMAIL_PENDING',
      statusCode: 409,
    });

    expect(provisioningRepository.tenantMemberships.get('old-tenant-id:pending-owner'))
      .toMatchObject({ role: 'tenant_owner' });
    expect(provisioningRepository.companyMemberships.get('old-tenant-id:old-company-id:pending-owner'))
      .toMatchObject({ role: 'company_owner' });
    expect(provisioningRepository.tenants.has('example-company')).toBe(false);
    expect(provisioningRepository.companies.has('old-tenant-id:example-company')).toBe(false);
    await expect(provisioningRepository.getOnboardingByCheckoutSession('cs_public_pending_reuse'))
      .resolves.toBeUndefined();
    await expect(billingRepository.getSubscriptionByStripeId('sub_pending_reuse'))
      .resolves.toBeUndefined();
  });

  it('provisions public checkout from signed Stripe webhook with expanded object ids', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const provisioning = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });
    const webhook = new StripeWebhookService(billingRepository, 'whsec_test', provisioning);

    await expect(processSignedWebhook(webhook, {
      id: 'evt_public_checkout_expanded',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_public_expanded',
          customer: { id: 'cus_public_expanded' },
          subscription: { id: 'sub_public_expanded' },
          metadata: {
            checkoutType: 'tenant_provisioning',
            ownerEmail: 'owner@example.com',
            ownerName: 'Owner Example',
            companyName: 'Example Company',
            tenantSlug: 'example-company',
            companySlug: 'example-company',
            planCode: 'professional',
            interval: 'monthly',
            termsAcceptedAt: '2026-07-28T09:00:00.000Z',
            termsVersion: '2026-07-28',
            privacyAcceptedAt: '2026-07-28T09:00:00.000Z',
            privacyVersion: '2026-07-28',
          },
        },
      },
    })).resolves.toMatchObject({ processed: true, duplicate: false });

    const onboarding = await provisioningRepository.getOnboardingByCheckoutSession('cs_public_expanded');
    expect(onboarding).toMatchObject({
      stripeCustomerId: 'cus_public_expanded',
      stripeSubscriptionId: 'sub_public_expanded',
      setupTokenHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
      metadata: expect.objectContaining({
        termsAcceptedAt: '2026-07-28T09:00:00.000Z',
        termsVersion: '2026-07-28',
        privacyAcceptedAt: '2026-07-28T09:00:00.000Z',
        privacyVersion: '2026-07-28',
      }),
    });
    await expect(billingRepository.getActiveSubscription({
      tenantId: onboarding!.tenantId!,
      companyId: onboarding!.companyId!,
    })).resolves.toMatchObject({ stripeSubscriptionId: 'sub_public_expanded' });
    expect(JSON.stringify(onboarding)).not.toContain('base64url');
  });

  it('provisions Enterprise public checkout from signed Stripe webhook metadata', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_ENTERPRISE: 'prod_enterprise',
      STRIPE_PRICE_ENTERPRISE_MONTHLY: 'price_enterprise_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const provisioning = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });
    const webhook = new StripeWebhookService(billingRepository, 'whsec_test', provisioning);

    await expect(processSignedWebhook(webhook, {
      id: 'evt_public_checkout_enterprise',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_public_enterprise',
          customer: 'cus_public_enterprise',
          subscription: 'sub_public_enterprise',
          metadata: {
            checkoutType: 'tenant_provisioning',
            ownerEmail: 'enterprise@example.com',
            ownerName: 'Enterprise Owner',
            companyName: 'Enterprise Company',
            tenantSlug: 'enterprise-company',
            companySlug: 'enterprise-company',
            planCode: 'enterprise',
            interval: 'monthly',
            termsAcceptedAt: '2026-07-28T09:00:00.000Z',
            termsVersion: '2026-07-28',
            privacyAcceptedAt: '2026-07-28T09:00:00.000Z',
            privacyVersion: '2026-07-28',
          },
        },
      },
    })).resolves.toMatchObject({ processed: true, duplicate: false });

    const onboarding = await provisioningRepository.getOnboardingByCheckoutSession('cs_public_enterprise');
    expect(onboarding).toMatchObject({
      planCode: 'enterprise',
      stripeCustomerId: 'cus_public_enterprise',
      stripeSubscriptionId: 'sub_public_enterprise',
    });
    await expect(billingRepository.getActiveSubscription({
      tenantId: onboarding!.tenantId!,
      companyId: onboarding!.companyId!,
    })).resolves.toMatchObject({ stripeSubscriptionId: 'sub_public_enterprise' });
  });

  it('does not store the checkout session id as a fake Stripe subscription id', async () => {
    const env = validEnv({
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    });
    const config = ConfigService.fromEnv(env);
    const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(config.env) });
    const provisioningRepository = new InMemoryBillingProvisioningRepository();
    const provisioning = new BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new NullProvisioningEmailSender(),
      appPublicUrl: config.get('APP_PUBLIC_URL'),
    });
    const webhook = new StripeWebhookService(billingRepository, 'whsec_test', provisioning);

    await processSignedWebhook(webhook, {
      id: 'evt_public_checkout_without_subscription',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_public_without_subscription',
          customer: 'cus_public_without_subscription',
          metadata: {
            checkoutType: 'tenant_provisioning',
            ownerEmail: 'owner@example.com',
            ownerName: 'Owner Example',
            companyName: 'Example Company',
            tenantSlug: 'example-company',
            companySlug: 'example-company',
            planCode: 'professional',
            interval: 'monthly',
            termsAcceptedAt: '2026-07-28T09:00:00.000Z',
            termsVersion: '2026-07-28',
            privacyAcceptedAt: '2026-07-28T09:00:00.000Z',
            privacyVersion: '2026-07-28',
          },
        },
      },
    });

    const onboarding = await provisioningRepository.getOnboardingByCheckoutSession('cs_public_without_subscription');
    const subscription = await billingRepository.getActiveSubscription({
      tenantId: onboarding!.tenantId!,
      companyId: onboarding!.companyId!,
    });
    expect(onboarding).toMatchObject({
      stripeCustomerId: 'cus_public_without_subscription',
    });
    expect(onboarding?.stripeSubscriptionId).toBeUndefined();
    expect(subscription?.stripeSubscriptionId).toBeUndefined();
    expect(JSON.stringify(onboarding)).not.toContain('cs_public_without_subscription_setup');
  });

  it('verifies Stripe webhook signatures and rejects missing secret/signature', () => {
    const payload = Buffer.from(JSON.stringify({ id: 'evt_1', type: 'invoice.paid' }));
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_test')
      .update(`${timestamp}.${payload.toString('utf8')}`)
      .digest('hex');

    expect(verifyStripeSignature({
      payload,
      signatureHeader: `t=${timestamp},v1=${signature}`,
      secret: 'whsec_test',
    })).toEqual({ valid: true });
    expect(verifyStripeSignature({ payload, signatureHeader: undefined, secret: 'whsec_test' }))
      .toMatchObject({ valid: false, code: 'STRIPE_SIGNATURE_MISSING' });
    expect(verifyStripeSignature({ payload, signatureHeader: `t=${timestamp},v1=${signature}`, secret: undefined }))
      .toMatchObject({ valid: false, code: 'STRIPE_WEBHOOK_SECRET_MISSING' });
  });

  it('deduplicates Stripe webhook events by Stripe event id', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeWebhookService(repository, 'whsec_test');
    const payload = Buffer.from(JSON.stringify({
      id: 'evt_duplicate',
      type: 'checkout.session.completed',
      data: { object: { metadata: { tenantId, companyId } } },
    }));
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_test')
      .update(`${timestamp}.${payload.toString('utf8')}`)
      .digest('hex');

    await expect(service.process({
      rawBody: payload,
      signatureHeader: `t=${timestamp},v1=${signature}`,
    })).resolves.toMatchObject({ processed: true, duplicate: false });
    await expect(service.process({
      rawBody: payload,
      signatureHeader: `t=${timestamp},v1=${signature}`,
    })).resolves.toMatchObject({ processed: true, duplicate: true });
  });

  it('links the processed checkout webhook to its Checkout Session id for go-live evidence', async () => {
    const repository = new AuditedInMemoryBillingRepository();
    const service = new StripeWebhookService(repository, 'whsec_test');

    await expect(processSignedWebhook(service, {
      id: 'evt_checkout_link',
      type: 'checkout.session.completed',
      data: { object: { id: 'cs_test_link_123', metadata: { tenantId, companyId } } },
    })).resolves.toMatchObject({ processed: true, duplicate: false });

    expect(repository.recordedEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: 'webhook_processed',
        metadata: { stripeEventId: 'evt_checkout_link', eventType: 'checkout.session.completed', checkoutSessionId: 'cs_test_link_123' },
      }),
    ]));
  });

  it('does not label a non-checkout object id as a Checkout Session id', async () => {
    const repository = new AuditedInMemoryBillingRepository();
    const service = new StripeWebhookService(repository, 'whsec_test');

    await processSignedWebhook(service, {
      id: 'evt_invoice_link',
      type: 'invoice.paid',
      data: { object: { id: 'in_test_123', metadata: { tenantId, companyId } } },
    });

    const processed = repository.recordedEvents.find((event) => event.metadata.stripeEventId === 'evt_invoice_link');
    expect(processed).toBeDefined();
    expect(processed?.metadata).not.toHaveProperty('checkoutSessionId');
  });

  it('acks signed Stripe provisioning webhooks with invalid business metadata as failed and idempotent', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeWebhookService(repository, 'whsec_test', {} as BillingProvisioningService);

    await expect(processSignedWebhook(service, {
      id: 'evt_missing_provisioning_metadata',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_missing_metadata',
          metadata: {
            checkoutType: 'tenant_provisioning',
            planCode: 'professional',
            interval: 'monthly',
          },
        },
      },
    })).resolves.toMatchObject({
      processed: false,
      duplicate: false,
      status: 'failed',
      reasonCode: 'BILLING_PROVISIONING_METADATA_INVALID',
    });
    await expect(repository.getWebhookEvent('evt_missing_provisioning_metadata')).resolves.toMatchObject({
      status: 'failed',
      errorCode: 'BILLING_PROVISIONING_METADATA_INVALID',
    });
    await expect(processSignedWebhook(service, {
      id: 'evt_missing_provisioning_metadata',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_missing_metadata',
          metadata: {
            checkoutType: 'tenant_provisioning',
            planCode: 'professional',
            interval: 'monthly',
          },
        },
      },
    })).resolves.toMatchObject({
      processed: false,
      duplicate: true,
      status: 'failed',
      reasonCode: 'BILLING_PROVISIONING_METADATA_INVALID',
    });
  });

  it('updates license state from Stripe subscription and invoice webhooks', async () => {
    const plans = createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
    const repository = new InMemoryBillingRepository({ plans });
    const service = new StripeWebhookService(repository, 'whsec_test');
    const subscriptionId = 'sub_license_sync';

    // D6c (auditoria DeepSeek O4): assinatura que o DZ23 ainda não conhece só
    // nasce pelo checkout autenticado da empresa (checkout.session.completed com
    // o metadata da sessão criada pelo servidor). Criação ou atualização de
    // assinatura desconhecida não cria nada.
    await processSignedWebhook(service, {
      id: 'evt_subscription_active',
      type: 'checkout.session.completed',
      data: {
        object: {
          id: 'cs_license_sync',
          object: 'checkout.session',
          customer: 'cus_license_sync',
          subscription: subscriptionId,
          status: 'complete',
          payment_status: 'paid',
          metadata: {
            tenantId,
            companyId,
            planCode: 'business',
            interval: 'monthly',
          },
        },
      },
    });
    // F0-D6d (Codex D6c, ALTO): sem a assinatura lida na Stripe, a sessão paga não
    // vira 'active' sem período; fica 'incomplete' (sem acesso) até o evento da assinatura.
    await expect(new BillingService(repository).licenses.validateLicense({
      tenantId,
      companyId,
      now: new Date('2026-07-03T12:00:00.000Z'),
    })).resolves.toMatchObject({ allowed: false });

    const periodEnd = Math.floor(new Date('2026-08-03T12:00:00.000Z').getTime() / 1000);
    await processSignedWebhook(service, {
      id: 'evt_subscription_updated_active',
      type: 'customer.subscription.updated',
      created: Math.floor(new Date('2026-07-03T11:00:00.000Z').getTime() / 1000),
      data: {
        object: {
          id: subscriptionId,
          object: 'subscription',
          status: 'active',
          items: { object: 'list', data: [{ current_period_start: periodEnd - 31 * 86_400, current_period_end: periodEnd }] },
          metadata: {},
        },
      },
    });
    await expect(new BillingService(repository).licenses.validateLicense({
      tenantId,
      companyId,
      now: new Date('2026-07-03T12:00:00.000Z'),
    })).resolves.toMatchObject({ allowed: true, status: 'active', planCode: 'business' });

    await processSignedWebhook(service, {
      id: 'evt_invoice_failed',
      type: 'invoice.payment_failed',
      data: {
        object: {
          subscription: subscriptionId,
          metadata: { tenantId, companyId, planCode: 'business', interval: 'monthly' },
        },
      },
    });
    await expect(new BillingService(repository).licenses.validateLicense({
      tenantId,
      companyId,
      now: new Date(),
    })).resolves.toMatchObject({ allowed: true, status: 'grace_period' });

    await processSignedWebhook(service, {
      id: 'evt_subscription_deleted',
      type: 'customer.subscription.deleted',
      data: {
        object: {
          id: subscriptionId,
          metadata: { tenantId, companyId, planCode: 'business', interval: 'monthly' },
        },
      },
    });
    await expect(new BillingService(repository).licenses.validateLicense({
      tenantId,
      companyId,
      now: new Date(),
    })).resolves.toMatchObject({ allowed: false, status: 'canceled' });
  });

  it('verifies Stripe webhook signatures against the exact raw request body', async () => {
    const payload = JSON.stringify({
      id: 'evt_raw_body',
      type: 'invoice.paid',
      data: { object: { metadata: { tenantId, companyId } } },
    }, null, 2);
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_test')
      .update(`${timestamp}.${payload}`)
      .digest('hex');
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      STRIPE_WEBHOOK_SECRET: 'whsec_test',
    })));

    const response = await app.inject({
      method: 'POST',
      url: '/api/webhooks/stripe',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': `t=${timestamp},v1=${signature}`,
      },
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      success: true,
      data: {
        processed: true,
        eventId: 'evt_raw_body',
      },
    });
    expect(JSON.stringify(response.json())).not.toContain(payload);

    await app.close();
  });

  it('rejects oversized Stripe and Stripe Connect webhook bodies before buffering them', async () => {
    const app = await buildApp(ConfigService.fromEnv(validEnv()));
    const payload = `{"data":"${'x'.repeat(1024 * 1024)}"}`;

    for (const url of ['/api/webhooks/stripe', '/api/webhooks/stripe/connect']) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/json' },
        payload,
      });
      expect(response.statusCode).toBe(413);
      expect(response.json()).toMatchObject({
        success: false,
        error: { code: 'WEBHOOK_PAYLOAD_TOO_LARGE' },
      });
    }

    await app.close();
  });

  it('rejects checkout return URLs outside the configured app origin after permission checks', async () => {
    const request = {
      id: 'req_test',
      authenticated: true,
      actor: {
        id: 'actor-1',
        role: 'tenant_admin',
        tenantId,
        companyIds: [companyId],
      },
      body: {
        tenantId,
        companyId,
        planCode: 'professional',
        interval: 'monthly',
        successUrl: 'https://evil.example/success',
        cancelUrl: 'https://app.dz23.com.br/cancel',
      },
    } as unknown as FastifyRequest;
    const app = {
      config: ConfigService.fromEnv(validEnv()),
      billing: {
        createCheckoutSession: async () => ({
          checkoutSessionId: 'cs_should_not_be_called',
          url: 'https://checkout.stripe.test/session',
        }),
      },
    } as unknown as FastifyInstance;

    await expect(handleCreateCheckoutSession(request, app))
      .rejects.toMatchObject({ code: 'BILLING_RETURN_URL_NOT_ALLOWED' });
  });

  it('allows checkout return URLs from trusted app and billing origins only', async () => {
    const request = {
      id: 'req_test',
      authenticated: true,
      actor: {
        id: 'actor-1',
        role: 'tenant_admin',
        tenantId,
        companyIds: [companyId],
      },
      body: {
        tenantId,
        companyId,
        planCode: 'professional',
        interval: 'monthly',
        successUrl: 'https://dz23.com.br/checkout/success',
        cancelUrl: 'https://checkout.dz23.com.br/checkout/cancel',
      },
    } as unknown as FastifyRequest;
    const app = {
      config: ConfigService.fromEnv(validEnv({
        APP_PUBLIC_URL: 'https://www.dz23.com.br',
        CORS_ORIGIN: 'https://app.dz23.com.br,https://dz23.com.br',
        BILLING_RETURN_URL_ORIGINS: 'https://checkout.dz23.com.br',
      })),
      billing: {
        createCheckoutSession: async () => ({
          checkoutSessionId: 'cs_allowed_origins',
          url: 'https://checkout.stripe.test/session',
        }),
      },
    } as unknown as FastifyInstance;

    await expect(handleCreateCheckoutSession(request, app))
      .resolves.toMatchObject({
        success: true,
        data: {
          checkoutSessionId: 'cs_allowed_origins',
        },
      });
  });

  it('allows canonical DZ23 app return URLs when one official app origin is configured', async () => {
    const request = {
      id: 'req_test',
      authenticated: true,
      actor: {
        id: 'actor-1',
        role: 'tenant_admin',
        tenantId,
        companyIds: [companyId],
      },
      body: {
        tenantId,
        companyId,
        planCode: 'professional',
        interval: 'monthly',
        successUrl: 'https://dz23.com.br/checkout/success',
        cancelUrl: 'https://www.dz23.com.br/checkout/cancel',
      },
    } as unknown as FastifyRequest;
    const app = {
      config: ConfigService.fromEnv(validEnv({
        APP_PUBLIC_URL: 'https://app.dz23.com.br',
        CORS_ORIGIN: 'https://app.dz23.com.br',
        BILLING_RETURN_URL_ORIGINS: '',
      })),
      billing: {
        createCheckoutSession: async () => ({
          checkoutSessionId: 'cs_canonical_dz23_origins',
          url: 'https://checkout.stripe.test/session',
        }),
      },
    } as unknown as FastifyInstance;

    await expect(handleCreateCheckoutSession(request, app))
      .resolves.toMatchObject({
        success: true,
        data: {
          checkoutSessionId: 'cs_canonical_dz23_origins',
        },
      });
  });

  it('allows active company members to read license gates without billing administration permission', async () => {
    const service = billingService();
    await service.repository.saveSubscription({
      id: 'sub_operator_license',
      tenantId,
      companyId,
      planId: (await service.repository.getPlanByCode('enterprise'))!.id,
      status: 'active',
      interval: 'yearly',
      // F0-D6e (DeepSeek D6d): assinatura anual com período anual.
      currentPeriodStart: new Date().toISOString(),
      currentPeriodEnd: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString(),
      cancelAtPeriodEnd: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    const request = {
      id: 'req_license_operator',
      query: { companyId },
      body: { companyId, featureKey: 'sofia.ai' },
      actor: { id: 'operator-1', role: 'operator' },
      membershipContext: {
        tenantId,
        companyId,
        allowedCompanyIds: [companyId],
        tenantRole: 'operator',
        companyRole: 'operator',
      },
    } as unknown as FastifyRequest;
    const app = { billing: service } as unknown as FastifyInstance;

    await expect(handleLicenseStatus(request, app))
      .resolves.toMatchObject({ success: true, data: { allowed: true, planCode: 'enterprise' } });
    await expect(handleLicenseFeatures(request, app))
      .resolves.toMatchObject({ success: true, data: { features: expect.any(Array) } });
    await expect(handleLicenseLimits(request, app))
      .resolves.toMatchObject({ success: true, data: { allowed: true } });
  });

  it('registers billing route contracts with canonical envelopes', async () => {
    const app = await buildApp(ConfigService.fromEnv(validEnv({
      STRIPE_SECRET_KEY: 'sk_test_configured_for_environment_contract',
      STRIPE_PRODUCT_PROFESSIONAL: 'prod_professional',
      STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_professional_monthly',
    })));

    const plans = await app.inject({ method: 'GET', url: '/api/billing/plans' });
    expect(plans.statusCode).toBe(200);
    expect(plans.json()).toMatchObject({
      success: true,
      data: {
        plans: expect.arrayContaining([
          expect.objectContaining({
            code: 'professional',
            checkout: expect.objectContaining({ provider: 'stripe', environment: 'test' }),
          }),
        ]),
      },
      error: null,
    });

    const checkout = await app.inject({
      method: 'POST',
      url: '/api/billing/checkout/session',
      payload: {
        tenantId,
        companyId,
        planCode: 'professional',
        interval: 'monthly',
        successUrl: 'https://app.dz23.com.br/success',
        cancelUrl: 'https://app.dz23.com.br/cancel',
      },
    });
    expect(checkout.statusCode).toBe(401);
    expect(JSON.stringify(checkout.json())).not.toContain('price_professional_monthly');

    const license = await app.inject({ method: 'GET', url: '/api/license/status' });
    expect(license.statusCode).toBe(401);

    await app.close();
  });

  it('keeps billing readiness internal without leaking Stripe secrets', async () => {
    // Armazenamento em porta local que ninguém atende: a prontidão o consulta, e nada sai da máquina.
    const app = await buildApp(ConfigService.fromEnv(validEnv({ MINIO_ENDPOINT: 'http://127.0.0.1:1', MINIO_INTERNAL_ENDPOINT: 'http://127.0.0.1:1' })));

    const ready = await app.inject({ method: 'GET', url: '/api/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().data).toEqual({
      status: 'ready',
      version: expect.any(String),
      build: expect.any(String),
      timestamp: expect.any(String),
    });
    expect(ready.body).not.toContain('billing');

    const internalReady = await app.inject({
      method: 'GET',
      url: '/api/internal/ready',
      headers: { 'x-internal-service-token': 'dz23-test-internal-token-7fcd6a9e4b218530' },
    });
    expect(internalReady.statusCode).toBe(200);
    expect(internalReady.json()).toMatchObject({
      success: true,
      data: {
        billing: {
          status: 'fallback',
          repository: 'in-memory',
          stripeGateway: 'not_configured',
        },
      },
    });
    expect(JSON.stringify(internalReady.json())).not.toContain('placeholder-stripe');

    await app.close();
  });
});
