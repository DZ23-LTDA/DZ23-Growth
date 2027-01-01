import { createHmac } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FEATURE_MATRIX,
  PLAN_CODES,
  PLAN_LIMITS,
  TRIAL_DAYS,
  countsTowardUserLimit,
  planSellsFeature,
} from '../shared/src/plan-matrix.js';

import type { BillingPlan } from '../api/src/billing/billing.types.js';
import type { BillingRepository } from '../api/src/billing/repositories/index.js';
import type { StripeWebhookService as StripeWebhookServiceType } from '../api/src/billing/index.js';

const stripeMocks = vi.hoisted(() => ({ checkoutCreate: vi.fn() }));

vi.mock('stripe', () => ({
  default: vi.fn(function StripeMock() {
    return { checkout: { sessions: { create: stripeMocks.checkoutCreate } }, billingPortal: { sessions: { create: vi.fn() } } };
  }),
}));

/**
 * Limites dos planos e teste grátis (D18, D19).
 *
 * D18: todas as funções em todos os planos; muda só a quantidade. D19: 14 dias
 * grátis, sem cartão. O Stripe Checkout antes exigia cartão e dava 30 dias só ao
 * Starter, e a matriz media coisas que o produto não vende mais (automações,
 * integrações, sessões de suporte remoto, documentos de memória).
 */
describe('limites de cada plano (D18)', () => {
  it('usa exatamente as seis chaves e os valores de D18 (usuários da DEC-67: 1, 2, 5 e 15)', () => {
    expect(PLAN_LIMITS).toEqual({
      starter: { users: 1, companies: 1, whatsappNumbers: 1, fiscalDocumentsPerMonth: 50, sofiaMessagesPerMonth: 100, storageGb: 5 },
      professional: { users: 2, companies: 1, whatsappNumbers: 1, fiscalDocumentsPerMonth: 200, sofiaMessagesPerMonth: 500, storageGb: 20 },
      business: { users: 5, companies: 3, whatsappNumbers: 3, fiscalDocumentsPerMonth: 1000, sofiaMessagesPerMonth: 2000, storageGb: 100 },
      enterprise: { users: 15, companies: 10, whatsappNumbers: 10, fiscalDocumentsPerMonth: -1, sofiaMessagesPerMonth: 5000, storageGb: 500 },
    });
  });

  it('as chaves que saíram não voltam por nenhum direito da matriz', () => {
    // A ausência de qualquer outra chave já é provada pelo toEqual exato acima;
    // aqui ficam as que existiam neste código e saíram com D18.
    const removidas = ['integrations', 'automations', 'remoteSupportSessions', 'aiMemoryDocuments'];
    for (const feature of FEATURE_MATRIX) {
      expect(removidas).not.toContain(feature.limitKey);
    }
    for (const plano of PLAN_CODES) {
      for (const chave of removidas) expect(PLAN_LIMITS[plano]).not.toHaveProperty(chave);
    }
  });

  it('todas as funções em todos os planos; só o suporte prioritário é do Enterprise', () => {
    const divergencias: string[] = [];
    for (const feature of FEATURE_MATRIX) {
      for (const plano of PLAN_CODES) {
        const esperado = feature.key === 'support.priority' ? plano === 'enterprise' : true;
        if (planSellsFeature(plano, feature.key) !== esperado) divergencias.push(`${plano}/${feature.key}`);
      }
    }
    expect(divergencias).toEqual([]);
  });

  it('o contador não ocupa vaga de usuário', () => {
    expect(countsTowardUserLimit('accountant')).toBe(false);
    expect(countsTowardUserLimit('company_owner')).toBe(true);
    expect(countsTowardUserLimit('tenant_admin')).toBe(true);
  });

  it('notas fiscais têm limite por plano, com -1 = sem limite (uso justo) no Enterprise', () => {
    const fiscal = FEATURE_MATRIX.find((feature) => feature.limitKey === 'fiscalDocumentsPerMonth');
    expect(fiscal).toBeDefined();
    expect(PLAN_LIMITS.enterprise.fiscalDocumentsPerMonth).toBe(-1);
  });
});

describe('teste grátis de 14 dias sem cartão (D19)', () => {
  beforeEach(() => {
    stripeMocks.checkoutCreate.mockReset();
    stripeMocks.checkoutCreate.mockResolvedValue({ id: 'cs_trial', url: 'https://checkout.stripe.test/trial' });
  });

  it('TRIAL_DAYS === 14', () => {
    expect(TRIAL_DAYS).toBe(14);
  });

  function plan(code: BillingPlan['code']): BillingPlan {
    return {
      id: `plan_${code}`, code, name: code, status: 'active',
      stripeMonthlyPriceId: `price_${code}_monthly`, stripeSixMonthPriceId: `price_${code}_six`, stripeYearlyPriceId: `price_${code}_yearly`,
      limits: {}, permissions: [], createdAt: '2026-11-28T00:00:00.000Z', updatedAt: '2026-11-28T00:00:00.000Z',
    };
  }

  function repository(code: BillingPlan['code']): BillingRepository {
    return {
      getPlanByCode: vi.fn(async () => plan(code)),
      getCustomerByCompany: vi.fn(async () => undefined),
    } as unknown as BillingRepository;
  }

  it.each(PLAN_CODES)('checkout público do %s: 14 dias, sem exigir cartão, cancela se acabar sem cartão', async (code) => {
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');
    await new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repository(code) }).createPublicCheckoutSession({
      ownerEmail: 'dona@example.com', ownerName: 'Dona', companyName: 'Empresa', tenantSlug: 't', companySlug: 'c',
      planCode: code, interval: 'yearly', trialClaimId: 'reserva-1',
      successUrl: 'https://app.dz23.com.br/checkout/success', cancelUrl: 'https://app.dz23.com.br/checkout/cancel',
      termsAcceptedAt: '2026-11-28T10:00:00.000Z', termsVersion: '2026-07-28',
      privacyAcceptedAt: '2026-11-28T10:00:00.000Z', privacyVersion: '2026-07-28',
    });

    expect(stripeMocks.checkoutCreate).toHaveBeenCalledWith(expect.objectContaining({
      mode: 'subscription',
      payment_method_collection: 'if_required',
      line_items: [{ price: `price_${code}_yearly`, quantity: 1 }],
      subscription_data: expect.objectContaining({
        trial_period_days: 14,
        trial_settings: { end_behavior: { missing_payment_method: 'cancel' } },
      }),
    }), { timeout: expect.closeTo(10_000, -3), maxNetworkRetries: 0 });
  });

  it('checkout de quem já é cliente não ganha outro teste grátis', async () => {
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');
    await new StripeNodeBillingGateway({ secretKey: 'sk_test_redacted', repository: repository('starter') }).createCheckoutSession({
      tenantId: 'tenant_1', companyId: 'company_1', planCode: 'starter', interval: 'monthly',
      successUrl: 'https://app.dz23.com.br/s', cancelUrl: 'https://app.dz23.com.br/c',
    });
    const chamada = stripeMocks.checkoutCreate.mock.calls[0]![0] as { subscription_data: Record<string, unknown>; payment_method_collection?: string };
    expect(chamada.subscription_data).not.toHaveProperty('trial_period_days');
    expect(chamada.payment_method_collection).toBeUndefined();
  });
});

describe('o Starter com teste grátis é provisionado pelo webhook', () => {
  it('checkout.session.completed do Starter cria a empresa (antes era recusado)', async () => {
    const billing = await import('../api/src/billing/index.js');
    const { Argon2PasswordVerifier, CredentialsService } = await import('../api/src/auth/index.js');
    const { InMemoryCredentialRepository } = await import('../api/src/auth/credentials/in-memory-credential.repository.js');
    const { createBillingPlansFromEnv } = billing;
    const billingRepository = new billing.InMemoryBillingRepository({ plans: createBillingPlansFromEnv({} as never) });
    const provisioningRepository = new billing.InMemoryBillingProvisioningRepository();
    const provisioning = new billing.BillingProvisioningService({
      repository: provisioningRepository,
      billingRepository,
      credentials: new CredentialsService(new InMemoryCredentialRepository()),
      passwordVerifier: new Argon2PasswordVerifier(),
      emailSender: new billing.NullProvisioningEmailSender(),
      appPublicUrl: 'https://app.dz23.com.br',
    });
    const webhook: StripeWebhookServiceType = new billing.StripeWebhookService(billingRepository, 'whsec_test', provisioning);
    const payload = Buffer.from(JSON.stringify({
      id: 'evt_starter_trial',
      type: 'checkout.session.completed',
      data: { object: {
        id: 'cs_starter_trial', customer: 'cus_starter', subscription: 'sub_starter',
        metadata: {
          checkoutType: 'tenant_provisioning', ownerEmail: 'starter@example.com', ownerName: 'Starter Owner',
          companyName: 'Starter Company', tenantSlug: 'starter-company', companySlug: 'starter-company',
          planCode: 'starter', interval: 'monthly',
          termsAcceptedAt: '2026-11-28T10:00:00.000Z', termsVersion: '2026-07-28',
          privacyAcceptedAt: '2026-11-28T10:00:00.000Z', privacyVersion: '2026-07-28',
        },
      } },
    }));
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac('sha256', 'whsec_test').update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');

    await expect(webhook.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` }))
      .resolves.toMatchObject({ processed: true });
    await expect(provisioningRepository.getOnboardingByCheckoutSession('cs_starter_trial'))
      .resolves.toMatchObject({ planCode: 'starter', tenantId: expect.any(String) });
  });
});
