import { createHmac } from 'node:crypto';
import Stripe from 'stripe';
import { describe, expect, it, vi } from 'vitest';

import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  LicenseService,
  NullProvisioningEmailSender,
  STRIPE_API_VERSION,
  StripeNodeBillingGateway,
  StripeWebhookService,
  createBillingPlansFromEnv,
  stripeSubscriptionSnapshot,
} from '../api/src/billing/index.js';
import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';
import { validEnv } from './helpers/env.js';
import { ConfigService } from '../api/src/config/config.service.js';

import type { AnalyticsService } from '../api/src/analytics/index.js';
import type { BillingRepository, BillingSubscription, StripeSubscriptionSnapshot } from '../api/src/billing/index.js';

/**
 * F0-D6c item 1 (auditorias Codex e Qwen da D6b, ALTO): a fatura de R$ 0 que a
 * Stripe emite ao abrir o teste grátis (billing_reason subscription_create,
 * amount_paid 0) chegava como invoice.paid e promovia 'trialing' a 'active' —
 * sem currentPeriodEnd, um cancelamento perdido virava acesso sem fim.
 *
 * Regra: só pagamento real (amount_paid > 0, fora do subscription_create)
 * ou customer.subscription.updated 'active' vindo da Stripe depois do fim do
 * teste promovem. Status desconhecido não muda nada. A licença nega 'active'
 * sem currentPeriodEnd quando o teste já venceu.
 */

const SECRET = 'whsec_test';
const DAY = 24 * 60 * 60 * 1000;

function signed(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function plans() {
  return createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
}

function setup(options: {
  reader?: { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> };
  analytics?: AnalyticsService;
} = {}) {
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

const acceptedAt = new Date().toISOString();

function checkoutCompleted(sessionId: string, subscriptionId: string) {
  return {
    id: `evt_checkout_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        object: 'checkout.session',
        customer: `cus_${sessionId}`,
        subscription: subscriptionId,
        status: 'complete',
        payment_status: 'no_payment_required',
        metadata: {
          checkoutType: 'tenant_provisioning',
          ownerEmail: `${sessionId}@example.com`,
          ownerName: 'Dona Teste',
          companyName: `Empresa ${sessionId}`,
          tenantSlug: `empresa-${sessionId}`,
          companySlug: `empresa-${sessionId}`,
          planCode: 'starter',
          interval: 'monthly',
          termsAcceptedAt: acceptedAt,
          termsVersion: LEGAL_DOCUMENT_VERSIONS.terms,
          privacyAcceptedAt: acceptedAt,
          privacyVersion: LEGAL_DOCUMENT_VERSIONS.privacy,
        },
      },
    },
  };
}

async function provisionTrial(context: ReturnType<typeof setup>, sessionId: string, subscriptionId: string) {
  const result = await signed(context.webhooks, checkoutCompleted(sessionId, subscriptionId));
  expect(result.status).toBe('processed');
  return (await context.billingRepository.getSubscriptionByStripeId(subscriptionId))!;
}

/** Fatura no formato da API 2026-06-24.dahlia: a assinatura fica em parent.subscription_details. */
function invoicePaid(id: string, subscriptionId: string, invoice: { amountPaid: number; billingReason: string; periodEnd?: number }) {
  return {
    id,
    type: 'invoice.paid',
    data: {
      object: {
        id: `in_${id}`,
        object: 'invoice',
        amount_paid: invoice.amountPaid,
        billing_reason: invoice.billingReason,
        parent: { type: 'subscription_details', subscription_details: { subscription: subscriptionId, metadata: {} } },
        lines: { object: 'list', data: invoice.periodEnd ? [{ period: { start: invoice.periodEnd - 30 * 86400, end: invoice.periodEnd } }] : [] },
        metadata: {},
      },
    },
  };
}

const unixSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

describe('fatura de R$ 0 do teste não promove trialing a active', () => {
  it('invoice.paid com amount_paid 0 (subscription_create) mantém trialing', async () => {
    const context = setup();
    await provisionTrial(context, 'cs_zero_1', 'sub_zero_1');

    const result = await signed(context.webhooks, invoicePaid('evt_zero_1', 'sub_zero_1', { amountPaid: 0, billingReason: 'subscription_create' }));

    expect(result.status).toBe('processed');
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_zero_1')).toMatchObject({ status: 'trialing' });
  });

  it('invoice.paid de subscription_create mesmo com valor não promove o teste (só o fim do teste ou cobrança de ciclo)', async () => {
    const context = setup();
    await provisionTrial(context, 'cs_zero_2', 'sub_zero_2');

    await signed(context.webhooks, invoicePaid('evt_zero_2', 'sub_zero_2', { amountPaid: 7990, billingReason: 'subscription_create' }));

    expect(await context.billingRepository.getSubscriptionByStripeId('sub_zero_2')).toMatchObject({ status: 'trialing' });
  });

  it('webhook de cancelamento perdido + teste vencido = licença negada, mesmo depois da fatura zero', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_zero_3', 'sub_zero_3');
    await signed(context.webhooks, invoicePaid('evt_zero_3', 'sub_zero_3', { amountPaid: 0, billingReason: 'subscription_create' }));

    const depois = new Date(new Date(subscription.trialEndsAt!).getTime() + 60_000);
    const license = await context.licenses.validateLicense({ tenantId: subscription.tenantId, companyId: subscription.companyId, now: depois });

    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_TRIAL_EXPIRED');
  });

  it('pagamento real (ciclo, amount_paid > 0) ativa e grava o fim do período da fatura', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_paid_1', 'sub_paid_1');
    const periodEnd = new Date(Date.now() + 30 * DAY);

    await signed(context.webhooks, invoicePaid('evt_paid_1', 'sub_paid_1', {
      amountPaid: 7990,
      billingReason: 'subscription_cycle',
      periodEnd: unixSeconds(periodEnd),
    }));

    const after = await context.billingRepository.getSubscriptionByStripeId('sub_paid_1');
    expect(after).toMatchObject({ status: 'active', currentPeriodEnd: new Date(unixSeconds(periodEnd) * 1000).toISOString() });
    const depoisDoTeste = new Date(new Date(subscription.trialEndsAt!).getTime() + DAY);
    const license = await context.licenses.validateLicense({ tenantId: subscription.tenantId, companyId: subscription.companyId, now: depoisDoTeste });
    expect(license).toMatchObject({ allowed: true, status: 'active' });
  });

  it('invoice.paid não reativa assinatura cancelada', async () => {
    const context = setup();
    await provisionTrial(context, 'cs_paid_2', 'sub_paid_2');
    await signed(context.webhooks, {
      id: 'evt_deleted_paid_2',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_paid_2', object: 'subscription', status: 'canceled', metadata: {} } },
    });

    await signed(context.webhooks, invoicePaid('evt_paid_2', 'sub_paid_2', { amountPaid: 7990, billingReason: 'subscription_cycle' }));

    expect(await context.billingRepository.getSubscriptionByStripeId('sub_paid_2')).toMatchObject({ status: 'canceled' });
  });
});

describe('customer.subscription.updated: status vindo da Stripe', () => {
  it("'active' depois do fim do teste promove e grava o período do item (items.data[].current_period_end)", async () => {
    const context = setup();
    await provisionTrial(context, 'cs_upd_1', 'sub_upd_1');
    const trialEnd = new Date(Date.now() - 60_000);
    const periodEnd = new Date(Date.now() + 30 * DAY);

    await signed(context.webhooks, {
      id: 'evt_upd_1',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_upd_1', object: 'subscription', status: 'active', trial_end: unixSeconds(trialEnd), metadata: {},
          items: { object: 'list', data: [{ id: 'si_1', current_period_start: unixSeconds(trialEnd), current_period_end: unixSeconds(periodEnd) }] },
        },
      },
    });

    expect(await context.billingRepository.getSubscriptionByStripeId('sub_upd_1')).toMatchObject({
      status: 'active',
      currentPeriodEnd: new Date(unixSeconds(periodEnd) * 1000).toISOString(),
    });
  });

  it("'active' com o teste ainda correndo na Stripe (trial_end no futuro) não promove", async () => {
    const context = setup();
    await provisionTrial(context, 'cs_upd_2', 'sub_upd_2');

    await signed(context.webhooks, {
      id: 'evt_upd_2',
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_upd_2', object: 'subscription', status: 'active', trial_end: unixSeconds(new Date(Date.now() + 5 * DAY)), metadata: {} } },
    });

    expect(await context.billingRepository.getSubscriptionByStripeId('sub_upd_2')).toMatchObject({ status: 'trialing' });
  });

  it.each([
    ['ausente', undefined],
    ['desconhecido', 'status_novo_da_stripe'],
    ["'complete' (status de sessão, não de assinatura)", 'complete'],
  ])('status %s não muda o estado (nunca vira active por padrão)', async (_label, status) => {
    const context = setup();
    await provisionTrial(context, `cs_unk_${String(status)}`, `sub_unk_${String(status)}`);

    await signed(context.webhooks, {
      id: `evt_unk_${String(status)}`,
      type: 'customer.subscription.updated',
      data: { object: { id: `sub_unk_${String(status)}`, object: 'subscription', ...(status ? { status } : {}), metadata: {} } },
    });

    expect(await context.billingRepository.getSubscriptionByStripeId(`sub_unk_${String(status)}`)).toMatchObject({ status: 'trialing' });
  });
});

describe('licença: active só com período conhecido depois do teste; trialEndsAt futuro não libera estado ruim', () => {
  async function licenseFor(subscription: Partial<BillingSubscription>, now = new Date()) {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const plan = (await repository.getPlanByCode('starter'))!;
    const created = new Date(now.getTime() - 20 * DAY).toISOString();
    await repository.saveSubscription({
      id: 'sub-local', tenantId: 't1', companyId: 'c1', billingCustomerId: 'bc1', planId: plan.id,
      status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
      ...subscription,
    });
    return new LicenseService(repository).validateLicense({ tenantId: 't1', companyId: 'c1', now });
  }

  it("nega 'active' sem currentPeriodEnd quando o teste já venceu", async () => {
    const license = await licenseFor({ status: 'active', trialEndsAt: new Date(Date.now() - DAY).toISOString() });
    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_PERIOD_UNKNOWN');
  });

  it("aceita 'active' com currentPeriodEnd no futuro depois do teste", async () => {
    const license = await licenseFor({
      status: 'active',
      trialEndsAt: new Date(Date.now() - DAY).toISOString(),
      currentPeriodEnd: new Date(Date.now() + 10 * DAY).toISOString(),
    });
    expect(license).toMatchObject({ allowed: true, status: 'active' });
  });

  it("'trialing' sem trialEndsAt é negado (não há prazo para conferir)", async () => {
    const license = await licenseFor({ status: 'trialing' });
    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_TRIAL_UNKNOWN');
  });

  it.each(['incomplete_expired', 'unpaid', 'incomplete', 'past_due'] as const)('trialEndsAt no futuro não libera %s', async (status) => {
    const license = await licenseFor({ status, trialEndsAt: new Date(Date.now() + 5 * DAY).toISOString() });
    expect(license.allowed).toBe(false);
  });
});

describe('provisionamento grava trialEndsAt e currentPeriodEnd vindos da Stripe', () => {
  it('lê a assinatura na Stripe e usa trial_end e o período do item, não o relógio local', async () => {
    const trialEnd = new Date(Date.now() + 13 * DAY + 3_600_000);
    const reader = {
      retrieveSubscriptionSnapshot: vi.fn(async () => ({
        status: 'trialing' as const,
        trialEndsAt: trialEnd.toISOString(),
        currentPeriodStart: new Date().toISOString(),
        currentPeriodEnd: trialEnd.toISOString(),
      })),
    };
    const context = setup({ reader });
    const subscription = await provisionTrial(context, 'cs_snap_1', 'sub_snap_1');

    expect(reader.retrieveSubscriptionSnapshot).toHaveBeenCalledWith('sub_snap_1');
    expect(subscription).toMatchObject({
      status: 'trialing',
      trialEndsAt: trialEnd.toISOString(),
      currentPeriodEnd: trialEnd.toISOString(),
    });
  });

  it('se a leitura na Stripe falhar, provisiona com o prazo local e registra a causa', async () => {
    const reader = { retrieveSubscriptionSnapshot: vi.fn(async () => { throw Object.assign(new Error('rede'), { type: 'StripeConnectionError' }); }) };
    const context = setup({ reader });
    const subscription = await provisionTrial(context, 'cs_snap_2', 'sub_snap_2');

    expect(subscription.status).toBe('trialing');
    expect(subscription.trialEndsAt).toBeDefined();
    const events = (context.billingRepository as unknown as { events: Map<string, { reasonCode?: string; metadata: Record<string, unknown> }> }).events;
    const failure = [...events.values()].find((event) => event.reasonCode === 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED');
    expect(failure?.metadata).toMatchObject({ stripeSubscriptionId: 'sub_snap_2', errorName: 'Error', errorType: 'StripeConnectionError' });
  });
});

describe('teste mais longo que o do plano e assinatura desconhecida (auditoria DeepSeek D6c O4 e O6)', () => {
  type Events = { events: Map<string, { eventType: string; reasonCode?: string; tenantId: string }> };

  it('trial_end da Stripe além de TRIAL_DAYS é aceito e registrado (provisionamento)', async () => {
    const trialEnd = new Date(Date.now() + 30 * DAY);
    const context = setup({ reader: { retrieveSubscriptionSnapshot: async () => ({ status: 'trialing' as const, trialEndsAt: trialEnd.toISOString() }) } });
    const subscription = await provisionTrial(context, 'cs_long_1', 'sub_long_1');
    expect(subscription.trialEndsAt).toBe(trialEnd.toISOString());
    const events = [...(context.billingRepository as unknown as Events).events.values()];
    expect(events.find((event) => event.eventType === 'trial_longer_than_plan')).toMatchObject({
      reasonCode: 'STRIPE_TRIAL_LONGER_THAN_PLAN', tenantId: subscription.tenantId,
    });
  });

  it('trial_end estendido no painel chega por customer.subscription.updated: aceito e registrado', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_long_2', 'sub_long_2');
    const trialEnd = new Date(Date.now() + 45 * DAY);
    await signed(context.webhooks, {
      id: 'evt_long_2', type: 'customer.subscription.updated',
      data: { object: { id: 'sub_long_2', object: 'subscription', status: 'trialing', trial_end: unixSeconds(trialEnd), metadata: {} } },
    });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_long_2'))
      .toMatchObject({ trialEndsAt: new Date(unixSeconds(trialEnd) * 1000).toISOString() });
    const events = [...(context.billingRepository as unknown as Events).events.values()];
    expect(events.some((event) => event.eventType === 'trial_longer_than_plan' && event.tenantId === subscription.tenantId)).toBe(true);
  });

  it('customer.subscription.created de assinatura desconhecida com metadata de outro tenant não cria assinatura', async () => {
    const context = setup();
    const vitima = await provisionTrial(context, 'cs_o4', 'sub_o4');
    await signed(context.webhooks, {
      id: 'evt_o4_created', type: 'customer.subscription.created',
      data: {
        object: {
          id: 'sub_forjada_o4', object: 'subscription', status: 'active',
          metadata: { tenantId: vitima.tenantId, companyId: vitima.companyId, planCode: 'enterprise', interval: 'yearly' },
        },
      },
    });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_forjada_o4')).toBeUndefined();
    expect(await context.billingRepository.getActiveSubscription({ tenantId: vitima.tenantId, companyId: vitima.companyId }))
      .toMatchObject({ stripeSubscriptionId: 'sub_o4', planId: vitima.planId });
  });
});

describe('cliente Stripe com apiVersion fixa e leitura do período onde a versão o coloca', () => {
  it('fixa a apiVersion do SDK instalado (2026-06-24.dahlia)', () => {
    expect(STRIPE_API_VERSION).toBe('2026-06-24.dahlia');
    expect(Stripe.API_VERSION).toBe(STRIPE_API_VERSION);
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_x', repository: new InMemoryBillingRepository() as BillingRepository });
    const client = (gateway as unknown as { stripe: { getApiField(key: string): unknown } }).stripe;
    expect(client.getApiField('version')).toBe(STRIPE_API_VERSION);
  });

  it('stripeSubscriptionSnapshot lê current_period_end dos itens (basil+) e cai no campo antigo só se faltar', () => {
    const end = 1_900_000_000;
    expect(stripeSubscriptionSnapshot({
      status: 'trialing', trial_end: end,
      items: { data: [{ current_period_start: end - 100, current_period_end: end }, { current_period_start: end - 50, current_period_end: end + 500 }] },
    })).toEqual({
      status: 'trialing',
      trialEndsAt: new Date(end * 1000).toISOString(),
      currentPeriodStart: new Date((end - 100) * 1000).toISOString(),
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    });
    expect(stripeSubscriptionSnapshot({ status: 'active', current_period_end: end })).toEqual({
      status: 'active',
      currentPeriodEnd: new Date(end * 1000).toISOString(),
    });
    expect(stripeSubscriptionSnapshot({ status: 'complete' })).toEqual({});
  });
});

describe('trilha do webhook usa o escopo resolvido pelo id da assinatura', () => {
  it('webhook_processed, webhook_duplicate e analytics vão para o tenant da assinatura, não para o metadata', async () => {
    const capture = vi.fn();
    const context = setup({ analytics: { capture } as unknown as AnalyticsService });
    const vitima = await provisionTrial(context, 'cs_trail_1', 'sub_trail_1');
    capture.mockClear();

    const event = {
      id: 'evt_trail_paid',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_trail', object: 'invoice', amount_paid: 7990, billing_reason: 'subscription_cycle',
          subscription: 'sub_trail_1',
          metadata: { tenantId: 'tenant_forjado', companyId: 'empresa_forjada' },
        },
      },
    };
    await signed(context.webhooks, event);
    await signed(context.webhooks, event);

    const events = [...(context.billingRepository as unknown as { events: Map<string, { eventType: string; tenantId: string; companyId?: string; metadata: Record<string, unknown> }> }).events.values()];
    const trail = events.filter((item) => (item.eventType === 'webhook_processed' || item.eventType === 'webhook_duplicate')
      && item.metadata.stripeEventId === 'evt_trail_paid');
    expect(trail.map((item) => item.eventType).sort()).toEqual(['webhook_duplicate', 'webhook_processed']);
    for (const item of trail) expect(item).toMatchObject({ tenantId: vitima.tenantId, companyId: vitima.companyId });
    expect(events.some((item) => item.tenantId === 'tenant_forjado')).toBe(false);
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({
      name: 'payment_confirmed',
      identity: { tenantId: vitima.tenantId, companyId: vitima.companyId },
    }));
  });
});
