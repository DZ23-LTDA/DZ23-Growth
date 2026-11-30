import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  LicenseService,
  NullProvisioningEmailSender,
  StripeWebhookService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { TRIAL_DAYS } from '../shared/src/plan-matrix.js';
import { validEnv } from './helpers/env.js';
import { ConfigService } from '../api/src/config/config.service.js';

import type { AnalyticsService } from '../api/src/analytics/index.js';
import type { BillingSubscription, StripeSubscriptionSnapshot } from '../api/src/billing/index.js';

/**
 * F0-D6d (auditoria Codex da D6c + achados Qwen A e H):
 *  1. ALTO: 'active' sem currentPeriodEnd é negado sempre; o checkout autenticado
 *     com a leitura da Stripe falhando não grava 'active' sem período.
 *  2. MÉDIO: evento de assinatura antigo não reabre assinatura cancelada nem
 *     volta o estado para trás.
 *  3. MÉDIO: status da Stripe diferente de active/trialing no provisionamento
 *     não vira teste local de 14 dias.
 *  A. payment_confirmed conta a primeira cobrança paga (subscription_create com valor).
 *  H. trial_longer_than_plan leva o id da assinatura; intervalo desconhecido e falha
 *     de leitura no checkout autenticado ficam registrados.
 */

const SECRET = 'whsec_test';
const DAY = 24 * 60 * 60 * 1000;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);

function signed(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function plans() {
  return createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
}

type Reader = { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> };

function setup(options: { reader?: Reader; analytics?: AnalyticsService } = {}) {
  const billingRepository = new InMemoryBillingRepository({ plans: plans() });
  const provisioning = new BillingProvisioningService({
    repository: new InMemoryBillingProvisioningRepository(),
    billingRepository,
    credentials: new CredentialsService(new InMemoryCredentialRepository()),
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new NullProvisioningEmailSender(),
    appPublicUrl: 'https://app.dz23.com.br',
  });
  const webhooks = new StripeWebhookService(billingRepository, SECRET, provisioning, options.analytics, undefined, options.reader);
  return { billingRepository, webhooks, licenses: new LicenseService(billingRepository) };
}

function billingEvents(repository: InMemoryBillingRepository) {
  return [...(repository as unknown as { events: Map<string, { eventType: string; tenantId: string; reasonCode?: string; metadata: Record<string, unknown> }> }).events.values()];
}

const acceptedAt = new Date().toISOString();

function publicCheckout(sessionId: string, subscriptionId: string) {
  return {
    id: `evt_checkout_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'no_payment_required',
        metadata: {
          checkoutType: 'tenant_provisioning', ownerEmail: `${sessionId}@example.com`, ownerName: 'Dona Teste',
          companyName: `Empresa ${sessionId}`, tenantSlug: `empresa-${sessionId}`, companySlug: `empresa-${sessionId}`,
          planCode: 'starter', interval: 'monthly',
          termsAcceptedAt: acceptedAt, termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
          privacyAcceptedAt: acceptedAt, privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        },
      },
    },
  };
}

function authenticatedCheckout(sessionId: string, subscriptionId: string, metadata: Record<string, string> = {}) {
  return {
    id: `evt_auth_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, object: 'checkout.session', customer: `cus_${sessionId}`, subscription: subscriptionId,
        status: 'complete', payment_status: 'paid',
        metadata: { tenantId: 'tenant_d6d', companyId: 'company_d6d', planCode: 'business', interval: 'monthly', ...metadata },
      },
    },
  };
}

function subscriptionEvent(id: string, type: string, subscriptionId: string, status: string, created: Date, extra: Record<string, unknown> = {}) {
  const periodEnd = unix(new Date(created.getTime() + 30 * DAY));
  return {
    id,
    type,
    created: unix(created),
    data: {
      object: {
        id: subscriptionId, object: 'subscription', status, metadata: {},
        items: { object: 'list', data: [{ current_period_start: unix(created), current_period_end: periodEnd }] },
        ...extra,
      },
    },
  };
}

async function licenseFor(subscription: Partial<BillingSubscription>, now = new Date()) {
  const repository = new InMemoryBillingRepository({ plans: plans() });
  const plan = (await repository.getPlanByCode('starter'))!;
  const created = new Date(now.getTime() - 3 * DAY).toISOString();
  await repository.saveSubscription({
    id: 'sub-local', tenantId: 't1', companyId: 'c1', billingCustomerId: 'bc1', planId: plan.id,
    status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
    ...subscription,
  });
  return new LicenseService(repository).validateLicense({ tenantId: 't1', companyId: 'c1', now });
}

describe("achado 1 (ALTO): 'active' sem período nunca libera", () => {
  it("nega 'active' sem currentPeriodEnd e sem trialEndsAt", async () => {
    const license = await licenseFor({ status: 'active' });
    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_PERIOD_UNKNOWN');
  });

  it("nega 'active' sem currentPeriodEnd mesmo com o teste ainda correndo", async () => {
    const license = await licenseFor({ status: 'active', trialEndsAt: new Date(Date.now() + 5 * DAY).toISOString() });
    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_PERIOD_UNKNOWN');
  });

  it("checkout autenticado pago com a leitura da Stripe falhando não grava 'active' sem prazo; a Stripe reenvia e aí vale", async () => {
    let fail = true;
    const periodEnd = new Date(Date.now() + 30 * DAY).toISOString();
    const reader: Reader = {
      retrieveSubscriptionSnapshot: vi.fn(async () => {
        if (fail) throw Object.assign(new Error('Stripe fora'), { type: 'StripeConnectionError' });
        return { status: 'active' as const, currentPeriodStart: new Date().toISOString(), currentPeriodEnd: periodEnd };
      }),
    };
    const context = setup({ reader });

    await expect(signed(context.webhooks, authenticatedCheckout('cs_auth_fail', 'sub_auth_fail')))
      .rejects.toMatchObject({ code: 'STRIPE_SUBSCRIPTION_SNAPSHOT_UNAVAILABLE', statusCode: 503 });
    // F0-D6e (DeepSeek D6d): nada gravado — nem 'active' sem prazo, nem qualquer outra linha.
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_auth_fail')).toBeUndefined();
    const license = await context.licenses.validateLicense({ tenantId: 'tenant_d6d', companyId: 'company_d6d' });
    expect(license.allowed).toBe(false);
    // H: a falha fica registrada, sem a mensagem do erro.
    const failure = billingEvents(context.billingRepository).find((event) => event.eventType === 'subscription_snapshot_failed');
    expect(failure).toMatchObject({ tenantId: 'tenant_d6d', reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED' });
    expect(JSON.stringify(failure?.metadata)).not.toContain('Stripe fora');

    fail = false;
    const retry = await signed(context.webhooks, authenticatedCheckout('cs_auth_fail', 'sub_auth_fail'));
    expect(retry.status).toBe('processed');
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_auth_fail')).toMatchObject({ status: 'active', currentPeriodEnd: periodEnd });
    expect(await context.licenses.validateLicense({ tenantId: 'tenant_d6d', companyId: 'company_d6d' })).toMatchObject({ allowed: true, status: 'active' });
  });

  it("sem leitor da Stripe, a sessão paga não vira 'active' sem período (fica 'incomplete' até o evento da assinatura)", async () => {
    const context = setup();
    await signed(context.webhooks, authenticatedCheckout('cs_auth_noreader', 'sub_auth_noreader'));
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_auth_noreader')).toMatchObject({ status: 'incomplete' });
    expect((await context.licenses.validateLicense({ tenantId: 'tenant_d6d', companyId: 'company_d6d' })).allowed).toBe(false);

    await signed(context.webhooks, subscriptionEvent('evt_noreader_active', 'customer.subscription.updated', 'sub_auth_noreader', 'active', new Date()));
    expect(await context.licenses.validateLicense({ tenantId: 'tenant_d6d', companyId: 'company_d6d' })).toMatchObject({ allowed: true, status: 'active' });
  });
});

describe('achado 2 (MÉDIO): evento de assinatura antigo não volta o estado', () => {
  async function activeSubscription(subscriptionId: string) {
    const now = new Date();
    const reader: Reader = {
      retrieveSubscriptionSnapshot: async () => ({
        status: 'active', currentPeriodStart: now.toISOString(), currentPeriodEnd: new Date(now.getTime() + 30 * DAY).toISOString(),
      }),
    };
    const context = setup({ reader });
    await signed(context.webhooks, authenticatedCheckout(`cs_${subscriptionId}`, subscriptionId));
    return context;
  }

  it('deleted seguido de updated(active) antigo: continua cancelada e sem acesso', async () => {
    const context = await activeSubscription('sub_reopen');
    const t0 = new Date(Date.now() - 60_000);
    await signed(context.webhooks, subscriptionEvent('evt_deleted', 'customer.subscription.deleted', 'sub_reopen', 'canceled', new Date()));
    await signed(context.webhooks, subscriptionEvent('evt_old_updated', 'customer.subscription.updated', 'sub_reopen', 'active', t0));

    expect(await context.billingRepository.getSubscriptionByStripeId('sub_reopen')).toMatchObject({ status: 'canceled' });
    expect((await context.licenses.validateLicense({ tenantId: 'tenant_d6d', companyId: 'company_d6d' })).allowed).toBe(false);
  });

  it('deleted seguido de created(active) chegando atrasado: continua cancelada', async () => {
    const context = await activeSubscription('sub_reopen_created');
    await signed(context.webhooks, subscriptionEvent('evt_deleted_2', 'customer.subscription.deleted', 'sub_reopen_created', 'canceled', new Date()));
    await signed(context.webhooks, subscriptionEvent('evt_late_created', 'customer.subscription.created', 'sub_reopen_created', 'active', new Date(Date.now() - 3_600_000)));
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_reopen_created')).toMatchObject({ status: 'canceled' });
  });

  it('updated(past_due) novo seguido de updated(active) antigo: fica past_due', async () => {
    const context = await activeSubscription('sub_order');
    await signed(context.webhooks, subscriptionEvent('evt_new_past_due', 'customer.subscription.updated', 'sub_order', 'past_due', new Date()));
    await signed(context.webhooks, subscriptionEvent('evt_old_active', 'customer.subscription.updated', 'sub_order', 'active', new Date(Date.now() - 120_000)));
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_order')).toMatchObject({ status: 'past_due' });
  });

  it('updated mais novo que o último aplicado continua valendo', async () => {
    const context = await activeSubscription('sub_order_ok');
    await signed(context.webhooks, subscriptionEvent('evt_a', 'customer.subscription.updated', 'sub_order_ok', 'past_due', new Date(Date.now() - 120_000)));
    await signed(context.webhooks, subscriptionEvent('evt_b', 'customer.subscription.updated', 'sub_order_ok', 'active', new Date()));
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_order_ok')).toMatchObject({ status: 'active' });
  });
});

describe('achado 3 (MÉDIO): status da Stripe no provisionamento é respeitado, sem teste grátis local', () => {
  it.each(['canceled', 'incomplete', 'incomplete_expired', 'past_due', 'unpaid'] as const)('Stripe %s: grava o status e não libera', async (status) => {
    const reader: Reader = { retrieveSubscriptionSnapshot: async () => ({ status }) };
    const context = setup({ reader });
    await signed(context.webhooks, publicCheckout(`cs_prov_${status}`, `sub_prov_${status}`));
    const subscription = await context.billingRepository.getSubscriptionByStripeId(`sub_prov_${status}`);
    expect(subscription).toMatchObject({ status });
    expect(subscription?.trialEndsAt).toBeUndefined();
    const license = await context.licenses.validateLicense({ tenantId: subscription!.tenantId, companyId: subscription!.companyId });
    expect(license.allowed).toBe(false);
  });

  it(`leitura falhou: teste local de ${TRIAL_DAYS} dias (o webhook corrige depois)`, async () => {
    const reader: Reader = { retrieveSubscriptionSnapshot: async () => { throw new Error('fora'); } };
    const context = setup({ reader });
    await signed(context.webhooks, publicCheckout('cs_prov_fail', 'sub_prov_fail'));
    const subscription = await context.billingRepository.getSubscriptionByStripeId('sub_prov_fail');
    expect(subscription).toMatchObject({ status: 'trialing' });
    const days = (new Date(subscription!.trialEndsAt!).getTime() - new Date(subscription!.createdAt).getTime()) / DAY;
    expect(Math.round(days)).toBe(TRIAL_DAYS);
  });

  it('Stripe trialing usa o trial_end da Stripe', async () => {
    const trialEnd = new Date(Date.now() + 10 * DAY).toISOString();
    const reader: Reader = { retrieveSubscriptionSnapshot: async () => ({ status: 'trialing', trialEndsAt: trialEnd }) };
    const context = setup({ reader });
    await signed(context.webhooks, publicCheckout('cs_prov_trial', 'sub_prov_trial'));
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_prov_trial')).toMatchObject({ status: 'trialing', trialEndsAt: trialEnd });
  });
});

describe('Qwen A: payment_confirmed conta a primeira cobrança paga', () => {
  function invoicePaid(id: string, subscriptionId: string, amountPaid: number, billingReason: string) {
    return {
      id, type: 'invoice.paid',
      data: { object: { id: `in_${id}`, object: 'invoice', amount_paid: amountPaid, billing_reason: billingReason, subscription: subscriptionId, lines: { data: [] }, metadata: {} } },
    };
  }

  it('subscription_create com valor emite payment_confirmed; R$ 0 não; e o teste não vira active', async () => {
    const capture = vi.fn();
    const context = setup({ analytics: { capture } as unknown as AnalyticsService });
    await signed(context.webhooks, publicCheckout('cs_analytics', 'sub_analytics'));
    capture.mockClear();

    await signed(context.webhooks, invoicePaid('evt_inv_zero', 'sub_analytics', 0, 'subscription_create'));
    expect(capture).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'payment_confirmed' }));

    await signed(context.webhooks, invoicePaid('evt_inv_first', 'sub_analytics', 7990, 'subscription_create'));
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ name: 'payment_confirmed' }));
    // A promoção trialing → active continua exigindo cobrança fora da abertura.
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_analytics')).toMatchObject({ status: 'trialing' });
  });
});

describe('Qwen H: registros que faltavam', () => {
  it('trial_longer_than_plan do webhook leva o id da assinatura', async () => {
    const context = setup();
    await signed(context.webhooks, publicCheckout('cs_long_trial', 'sub_long_trial'));
    const event = subscriptionEvent('evt_long_trial', 'customer.subscription.updated', 'sub_long_trial', 'trialing', new Date(), {
      trial_end: unix(new Date(Date.now() + 40 * DAY)),
    });
    await signed(context.webhooks, event);
    const recorded = billingEvents(context.billingRepository).find((item) => item.eventType === 'trial_longer_than_plan');
    expect(recorded?.metadata).toMatchObject({ stripeSubscriptionId: 'sub_long_trial' });
  });

  it('intervalo desconhecido no checkout autenticado fica registrado (não some calado)', async () => {
    const reader: Reader = {
      retrieveSubscriptionSnapshot: async () => ({ status: 'active', currentPeriodEnd: new Date(Date.now() + 30 * DAY).toISOString() }),
    };
    const context = setup({ reader });
    await signed(context.webhooks, authenticatedCheckout('cs_interval', 'sub_interval', { interval: 'weekly' }));
    const recorded = billingEvents(context.billingRepository).find((item) => item.eventType === 'checkout_interval_unknown');
    expect(recorded).toMatchObject({ tenantId: 'tenant_d6d', reasonCode: 'STRIPE_CHECKOUT_INTERVAL_UNKNOWN' });
    expect(recorded?.metadata).toMatchObject({ stripeSubscriptionId: 'sub_interval', interval: 'weekly' });
  });
});
