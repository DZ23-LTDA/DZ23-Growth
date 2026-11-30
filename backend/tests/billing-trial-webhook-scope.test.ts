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
import { TRIAL_DAYS } from '../shared/src/plan-matrix.js';
import { LEGAL_DOCUMENT_VERSIONS } from '../shared/src/legal-versions.js';

import type { AppEnv } from '../api/src/config/env.js';

/**
 * D6b item 1 e 2 — o teste grátis sem cartão precisa terminar de verdade.
 *
 * A Stripe cancela a assinatura do teste sem cartão (missing_payment_method:
 * cancel) e manda customer.subscription.deleted sem tenantId/companyId no
 * metadata: a assinatura nasceu no checkout público, antes de existir tenant.
 * O webhook ignorava o evento — plano grátis eterno. Agora o id da assinatura
 * Stripe é quem diz de quem é a assinatura; o metadata não manda.
 */

const SECRET = 'whsec_test';

function signed(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function setup(options: { tagger?: { tagSubscriptionScope: ReturnType<typeof vi.fn> } } = {}) {
  const billingRepository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv({} as AppEnv) });
  const provisioningRepository = new InMemoryBillingProvisioningRepository();
  const provisioning = new BillingProvisioningService({
    repository: provisioningRepository,
    billingRepository,
    credentials: new CredentialsService(new InMemoryCredentialRepository()),
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new NullProvisioningEmailSender(),
    appPublicUrl: 'https://app.dz23.com.br',
  });
  const webhooks = new StripeWebhookService(billingRepository, SECRET, provisioning, undefined, options.tagger);
  return { billingRepository, provisioningRepository, provisioning, webhooks, licenses: new LicenseService(billingRepository) };
}

const acceptedAt = new Date().toISOString();

function checkoutCompleted(sessionId: string, subscriptionId: string, email: string) {
  return {
    id: `evt_checkout_${sessionId}`,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        customer: `cus_${sessionId}`,
        subscription: subscriptionId,
        status: 'complete',
        metadata: {
          checkoutType: 'tenant_provisioning',
          ownerEmail: email,
          ownerName: 'Dona Teste',
          companyName: `Empresa ${sessionId}`,
          tenantSlug: `empresa-${sessionId}`,
          companySlug: `empresa-${sessionId}`,
          planCode: 'professional',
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
  const result = await signed(context.webhooks, checkoutCompleted(sessionId, subscriptionId, `${sessionId}@example.com`));
  expect(result.status).toBe('processed');
  const subscription = await context.billingRepository.getSubscriptionByStripeId(subscriptionId);
  expect(subscription).toBeDefined();
  return subscription!;
}

describe('teste grátis: nasce trialing com 14 dias (D19)', () => {
  it('a assinatura do checkout público nasce trialing, com trialEndsAt = início + 14 dias, e a licença vale', async () => {
    const context = setup();
    const before = Date.now();
    const subscription = await provisionTrial(context, 'cs_trial_1', 'sub_trial_1');

    expect(subscription.status).toBe('trialing');
    expect(subscription.trialEndsAt).toBeDefined();
    const trialMs = new Date(subscription.trialEndsAt!).getTime() - new Date(subscription.createdAt).getTime();
    expect(trialMs).toBe(TRIAL_DAYS * 24 * 60 * 60 * 1000);
    expect(new Date(subscription.createdAt).getTime()).toBeGreaterThanOrEqual(before - 1000);

    const license = await context.licenses.validateLicense({ tenantId: subscription.tenantId, companyId: subscription.companyId });
    expect(license).toMatchObject({ allowed: true, status: 'trialing', planCode: 'professional' });
  });

  it('teste vencido sem webhook não vira plano grátis eterno: licença negada depois do trialEndsAt', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_trial_exp', 'sub_trial_exp');
    const depois = new Date(new Date(subscription.trialEndsAt!).getTime() + 60_000);

    const license = await context.licenses.validateLicense({
      tenantId: subscription.tenantId,
      companyId: subscription.companyId,
      now: depois,
    });
    expect(license.allowed).toBe(false);
    expect(license.reasonCode).toBe('BILLING_LICENSE_TRIAL_EXPIRED');
  });
});

describe('fim do teste sem cartão: o id da assinatura Stripe manda', () => {
  it('customer.subscription.deleted sem tenantId/companyId cancela a assinatura certa e bloqueia a licença', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_trial_2', 'sub_trial_2');

    const result = await signed(context.webhooks, {
      id: 'evt_deleted_2',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_trial_2', object: 'subscription', status: 'canceled', customer: 'cus_cs_trial_2', metadata: {} } },
    });

    expect(result.status).toBe('processed');
    const after = await context.billingRepository.getSubscriptionByStripeId('sub_trial_2');
    expect(after).toMatchObject({ status: 'canceled', tenantId: subscription.tenantId, companyId: subscription.companyId });
    expect(after?.canceledAt).toBeDefined();
    const license = await context.licenses.validateLicense({ tenantId: subscription.tenantId, companyId: subscription.companyId });
    expect(license).toMatchObject({ allowed: false, status: 'canceled' });
  });

  it('customer.subscription.updated e invoice.paid sem metadata chegam pelo id: cartão cadastrado vira active', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_trial_3', 'sub_trial_3');

    await signed(context.webhooks, {
      id: 'evt_updated_3',
      type: 'customer.subscription.updated',
      data: { object: { id: 'sub_trial_3', status: 'active', cancel_at_period_end: false, metadata: {} } },
    });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_trial_3')).toMatchObject({ status: 'active' });

    await signed(context.webhooks, {
      id: 'evt_failed_3',
      type: 'invoice.payment_failed',
      data: { object: { id: 'in_3', subscription: 'sub_trial_3', metadata: {} } },
    });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_trial_3')).toMatchObject({ status: 'past_due' });

    await signed(context.webhooks, {
      id: 'evt_paid_3',
      type: 'invoice.paid',
      // D6c: só pagamento real reativa (amount_paid > 0, cobrança de ciclo).
      data: { object: { id: 'in_3b', subscription: 'sub_trial_3', amount_paid: 7990, billing_reason: 'subscription_cycle', metadata: {} } },
    });
    const after = await context.billingRepository.getSubscriptionByStripeId('sub_trial_3');
    expect(after).toMatchObject({ status: 'active', tenantId: subscription.tenantId, companyId: subscription.companyId });
  });

  it('evento de outra assinatura (desconhecida) não afeta ninguém', async () => {
    const context = setup();
    const subscription = await provisionTrial(context, 'cs_trial_4', 'sub_trial_4');

    const result = await signed(context.webhooks, {
      id: 'evt_deleted_other',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_desconhecida', status: 'canceled', metadata: {} } },
    });

    expect(result.status).toBe('processed');
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_trial_4')).toMatchObject({ status: 'trialing' });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_desconhecida')).toBeUndefined();
    const license = await context.licenses.validateLicense({ tenantId: subscription.tenantId, companyId: subscription.companyId });
    expect(license.allowed).toBe(true);
  });

  it('metadata forjado com o tenant de outra empresa não vence o id real da assinatura', async () => {
    const context = setup();
    const vitima = await provisionTrial(context, 'cs_trial_5a', 'sub_trial_5a');
    const atacante = await provisionTrial(context, 'cs_trial_5b', 'sub_trial_5b');

    // Evento da assinatura da vítima, mas com metadata apontando para o atacante.
    await signed(context.webhooks, {
      id: 'evt_forged_5',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_trial_5a',
          status: 'canceled',
          metadata: { tenantId: atacante.tenantId, companyId: atacante.companyId, planCode: 'enterprise' },
        },
      },
    });

    const vitimaDepois = await context.billingRepository.getSubscriptionByStripeId('sub_trial_5a');
    expect(vitimaDepois).toMatchObject({ tenantId: vitima.tenantId, companyId: vitima.companyId, status: 'canceled' });
    // O plano não troca por metadata forjado.
    expect(vitimaDepois?.planId).toBe(vitima.planId);
    const atacanteDepois = await context.billingRepository.getSubscriptionByStripeId('sub_trial_5b');
    expect(atacanteDepois).toMatchObject({ tenantId: atacante.tenantId, status: 'trialing', planId: atacante.planId });
    const atacanteLicenca = await context.licenses.validateLicense({ tenantId: atacante.tenantId, companyId: atacante.companyId });
    expect(atacanteLicenca.allowed).toBe(true);
  });

  it('metadata de outro tenant numa assinatura que não existe aqui não cria assinatura para ele', async () => {
    const context = setup();
    const atacante = await provisionTrial(context, 'cs_trial_6', 'sub_trial_6');

    await signed(context.webhooks, {
      id: 'evt_forged_new',
      type: 'customer.subscription.updated',
      data: {
        object: {
          id: 'sub_forjada',
          status: 'active',
          metadata: { tenantId: atacante.tenantId, companyId: atacante.companyId, planCode: 'enterprise', interval: 'yearly' },
        },
      },
    });

    // A assinatura real do atacante continua a do teste grátis, no plano dele.
    const atual = await context.billingRepository.getActiveSubscription({ tenantId: atacante.tenantId, companyId: atacante.companyId });
    expect(atual).toMatchObject({ stripeSubscriptionId: 'sub_trial_6', planId: atacante.planId });
  });
});

describe('checkout público grava tenant e empresa de volta no metadata da assinatura Stripe', () => {
  it('chama tagSubscriptionScope com o id da assinatura e o escopo criado', async () => {
    const tagger = { tagSubscriptionScope: vi.fn(async () => undefined) };
    const context = setup({ tagger });
    const subscription = await provisionTrial(context, 'cs_tag_1', 'sub_tag_1');

    expect(tagger.tagSubscriptionScope).toHaveBeenCalledWith({
      stripeSubscriptionId: 'sub_tag_1',
      tenantId: subscription.tenantId,
      companyId: subscription.companyId,
    });
  });

  it('se a Stripe falhar ao gravar, o provisionamento segue e o cancelamento continua chegando pelo id', async () => {
    const tagger = { tagSubscriptionScope: vi.fn(async () => { throw new Error('stripe down'); }) };
    const context = setup({ tagger });
    const subscription = await provisionTrial(context, 'cs_tag_2', 'sub_tag_2');

    const events = (context.billingRepository as unknown as { events: Map<string, { eventType: string; reasonCode?: string }> }).events;
    const failure = [...events.values()].find((event) => event.reasonCode === 'STRIPE_SUBSCRIPTION_METADATA_UPDATE_FAILED') as { metadata?: Record<string, unknown> } | undefined;
    // D6c: o registro guarda a causa (nome do erro), sem a mensagem nem segredo.
    expect(failure?.metadata).toMatchObject({ stripeSubscriptionId: 'sub_tag_2', errorName: 'Error' });

    await signed(context.webhooks, {
      id: 'evt_deleted_tag_2',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_tag_2', status: 'canceled', metadata: {} } },
    });
    expect(await context.billingRepository.getSubscriptionByStripeId('sub_tag_2')).toMatchObject({
      status: 'canceled',
      tenantId: subscription.tenantId,
    });
  });
});
