import { describe, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  NullProvisioningEmailSender,
  StripeWebhookService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import {
  BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT,
  BillingSubscriptionStripeIdConflictError,
} from '../api/src/billing/repositories/index.js';
import { initialSubscriptionStatus, markerReplaces } from '../api/src/billing/subscription-marker.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  DAY, authenticatedCheckout, publicCheckout, signedDelivery, snapshot, subscriptionEvent,
} from './helpers/billing-d6-fixtures.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, StripeSubscriptionSnapshot, SubscriptionStatus } from '../api/src/billing/index.js';
import type { SubscriptionTombstone } from '../api/src/billing/repositories/index.js';

/**
 * F0-D6h (auditorias Codex/Qwen/DeepSeek da D6g):
 *  1. Sem leitura da Stripe e marcador não restritivo (active/trialing): nasce como sem marcador
 *     (trialing com TRIAL_DAYS no checkout público; incomplete no autenticado), nunca active sem período.
 *  2. Empate de segundo no marcador: vence o mais restritivo (TS e SQL coerentes); encerrado não sai.
 *  3. Conflito de id Stripe no provisionamento detectado antes de criar tenant/empresa/customer.
 *  4. Trilha do conflito no checkout autenticado vai para o tenant da sessão (metadata), sem a outra empresa.
 *  6. In-memory completeWebhookEvent mantém o id original da linha (como o Postgres).
 *  7. Código do conflito em constante exportada.
 */
const SECRET = 'whsec_test_d6h';
const scope = { tenantId: 'tenant_d6h', companyId: 'company_d6h' };
const other = { tenantId: 'tenant_d6h_outra', companyId: 'company_d6h_outra' };
const acceptedAt = new Date().toISOString();
const signed = (service: StripeWebhookService, event: Record<string, unknown>) => signedDelivery(service, SECRET, event);

type Reader = { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> };
type StoredEvent = { eventType: string; status: string; reasonCode?: string; tenantId: string; companyId?: string; metadata: Record<string, unknown> };

const plans = () => createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);

function setup(reader?: Reader, billingRepository = new InMemoryBillingRepository({ plans: plans() })) {
  const provisioningRepository = new InMemoryBillingProvisioningRepository();
  const provisioning = new BillingProvisioningService({
    repository: provisioningRepository,
    billingRepository,
    credentials: new CredentialsService(new InMemoryCredentialRepository()),
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new NullProvisioningEmailSender(),
    appPublicUrl: 'https://app.dz23.com.br',
  });
  const webhooks = new StripeWebhookService(billingRepository, SECRET, provisioning, undefined, undefined, reader);
  return { billingRepository, provisioningRepository, webhooks };
}

function internals(repository: InMemoryBillingRepository) {
  return repository as unknown as {
    events: Map<string, StoredEvent>;
    customers: Map<string, { tenantId: string; companyId: string }>;
    subscriptions: Map<string, BillingSubscription>;
    webhookEvents: Map<string, { id: string; status: string }>;
  };
}

const marker = (status: SubscriptionStatus, at: string | undefined, id = 'evt'): SubscriptionTombstone => ({
  stripeSubscriptionId: 'sub_x', status, stripeEventId: id, ...(at ? { stripeEventCreatedAt: at } : {}), createdAt: new Date().toISOString(),
});

/** Marcador não restritivo: active/trialing só atualizam marcador existente (vem depois de um past_due). */
async function nonRestrictiveMarker(webhooks: StripeWebhookService, stripeId: string, status: 'active' | 'trialing') {
  const t = Date.now();
  await signed(webhooks, subscriptionEvent(`evt_${stripeId}_pd`, 'customer.subscription.updated', stripeId, 'past_due', new Date(t - 60_000)));
  await signed(webhooks, subscriptionEvent(`evt_${stripeId}_ok`, 'customer.subscription.updated', stripeId, status, new Date(t - 30_000)));
}

describe('item 1: sem leitura da Stripe, marcador não restritivo não vira active sem período', () => {
  it.each(['active', 'trialing'] as const)('regra: marcador %s sem leitura → fallback', (status) => {
    expect(initialSubscriptionStatus({ marker: marker(status, new Date().toISOString()), fallback: 'trialing' })).toBe('trialing');
    expect(initialSubscriptionStatus({ marker: marker(status, new Date().toISOString()), fallback: 'incomplete' })).toBe('incomplete');
  });

  it.each(['past_due', 'unpaid', 'paused', 'incomplete', 'canceled', 'incomplete_expired'] as const)('regra: marcador restritivo %s sem leitura continua vencendo', (status) => {
    expect(initialSubscriptionStatus({ marker: marker(status, new Date().toISOString()), fallback: 'trialing' })).toBe(status);
  });

  it('checkout público com falha na leitura e marcador active: nasce trialing com TRIAL_DAYS (licença com prazo)', async () => {
    const stripeId = 'sub_d6h_pub_fail';
    const { webhooks, billingRepository } = setup({ retrieveSubscriptionSnapshot: async () => { throw new Error('Stripe fora'); } });
    await nonRestrictiveMarker(webhooks, stripeId, 'active');
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'active' });
    await expect(signed(webhooks, publicCheckout('cs_d6h_pub_fail', stripeId, acceptedAt))).resolves.toMatchObject({ processed: true });
    const saved = await billingRepository.getSubscriptionByStripeId(stripeId);
    expect(saved).toMatchObject({ status: 'trialing' });
    expect(Date.parse(saved!.trialEndsAt!)).toBeGreaterThan(Date.now() + 6 * DAY);
  });

  it('checkout público sem leitor (ambiente sem Stripe) e marcador trialing: nasce trialing com TRIAL_DAYS', async () => {
    const stripeId = 'sub_d6h_pub_noreader';
    const { webhooks, billingRepository } = setup();
    await nonRestrictiveMarker(webhooks, stripeId, 'trialing');
    await signed(webhooks, publicCheckout('cs_d6h_pub_noreader', stripeId, acceptedAt));
    const saved = await billingRepository.getSubscriptionByStripeId(stripeId);
    expect(saved).toMatchObject({ status: 'trialing' });
    expect(saved?.trialEndsAt).toBeDefined();
  });

  it('checkout autenticado sem leitor e marcador active: nasce incomplete (nunca active sem período)', async () => {
    const stripeId = 'sub_d6h_auth_noreader';
    const { webhooks, billingRepository } = setup();
    await billingRepository.saveCustomer({ id: 'bc_d6h', ...scope, status: 'active', metadata: {}, createdAt: acceptedAt, updatedAt: acceptedAt });
    await nonRestrictiveMarker(webhooks, stripeId, 'active');
    await signed(webhooks, authenticatedCheckout('cs_d6h_auth_noreader', stripeId, scope));
    expect(await billingRepository.getSubscriptionByStripeId(stripeId)).toMatchObject({ ...scope, status: 'incomplete' });
  });

  it('checkout público com falha na leitura e marcador past_due: continua nascendo past_due', async () => {
    const stripeId = 'sub_d6h_pub_pd';
    const { webhooks, billingRepository } = setup({ retrieveSubscriptionSnapshot: async () => { throw new Error('Stripe fora'); } });
    await signed(webhooks, subscriptionEvent('evt_d6h_pub_pd', 'customer.subscription.updated', stripeId, 'past_due', new Date()));
    await signed(webhooks, publicCheckout('cs_d6h_pub_pd', stripeId, acceptedAt));
    expect(await billingRepository.getSubscriptionByStripeId(stripeId)).toMatchObject({ status: 'past_due' });
  });
});

describe('item 2: empate de segundo no marcador', () => {
  const t = new Date(Math.floor(Date.now() / 1000) * 1000).toISOString();

  it('regra: no mesmo segundo, active/trialing não substituem past_due/unpaid/paused', () => {
    for (const restrictive of ['past_due', 'unpaid', 'paused', 'incomplete'] as const) {
      for (const open of ['active', 'trialing'] as const) {
        expect(markerReplaces(marker(restrictive, t), marker(open, t))).toBe(false);
      }
    }
  });

  it('regra: no mesmo segundo, o mais restritivo substitui; restrição igual aplica; encerrado nunca sai', () => {
    expect(markerReplaces(marker('active', t), marker('past_due', t))).toBe(true);
    expect(markerReplaces(marker('past_due', t), marker('unpaid', t))).toBe(true);
    expect(markerReplaces(marker('unpaid', t), marker('past_due', t))).toBe(false);
    expect(markerReplaces(marker('past_due', t, 'a'), marker('past_due', t, 'b'))).toBe(true);
    expect(markerReplaces(marker('active', t, 'a'), marker('trialing', t, 'b'))).toBe(true);
    expect(markerReplaces(marker('canceled', t), marker('past_due', new Date(Date.parse(t) + 5000).toISOString()))).toBe(false);
    expect(markerReplaces(marker('past_due', t), marker('canceled', t))).toBe(true);
    // Fora do empate, o mais novo continua vencendo (mesmo menos restritivo).
    expect(markerReplaces(marker('past_due', t), marker('active', new Date(Date.parse(t) + 1000).toISOString()))).toBe(true);
  });

  it('webhook: past_due e active no mesmo segundo (qualquer ordem) deixam past_due', async () => {
    const created = new Date(Math.floor(Date.now() / 1000) * 1000);
    for (const [index, order] of [['past_due', 'active'], ['active', 'past_due']].entries()) {
      const stripeId = `sub_d6h_tie_${index}`;
      const { webhooks, billingRepository } = setup();
      // active primeiro precisa de marcador existente: um unpaid mais antigo abre o marcador.
      await signed(webhooks, subscriptionEvent(`evt_d6h_tie_open_${index}`, 'customer.subscription.updated', stripeId, 'unpaid', new Date(created.getTime() - 60_000)));
      for (const status of order) {
        await signed(webhooks, subscriptionEvent(`evt_d6h_tie_${index}_${status}`, 'customer.subscription.updated', stripeId, status, created));
      }
      expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'past_due' });
    }
  });
});

describe('item 3: conflito de id Stripe no provisionamento antes de criar qualquer coisa', () => {
  it('nada fica criado: tenant, empresa, usuário, onboarding, customer', async () => {
    const billingRepository = new InMemoryBillingRepository({ plans: plans() });
    const plan = (await billingRepository.getPlanByCode('business'))!;
    const created = new Date(Date.now() - 10 * DAY).toISOString();
    await billingRepository.saveCustomer({ id: 'bc_outra', ...other, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
    await billingRepository.saveSubscription({
      id: 'sub_local_outra', ...other, billingCustomerId: 'bc_outra', planId: plan.id, stripeSubscriptionId: 'sub_d6h_prov_conflict',
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
    });
    const { webhooks, provisioningRepository } = setup({ retrieveSubscriptionSnapshot: async () => snapshot('trialing') }, billingRepository);
    const customersBefore = internals(billingRepository).customers.size;

    await expect(signed(webhooks, publicCheckout('cs_d6h_prov_conflict', 'sub_d6h_prov_conflict', acceptedAt)))
      .resolves.toMatchObject({ processed: false, status: 'failed', reasonCode: BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT });

    expect(provisioningRepository.tenants.size).toBe(0);
    expect(provisioningRepository.companies.size).toBe(0);
    expect(provisioningRepository.users.size).toBe(0);
    expect(provisioningRepository.workspaces.size).toBe(0);
    expect(provisioningRepository.onboarding.size).toBe(0);
    expect(internals(billingRepository).customers.size).toBe(customersBefore);
    expect(await billingRepository.getSubscriptionByStripeId('sub_d6h_prov_conflict')).toMatchObject({ ...other, status: 'active' });
  });

  it('reentrega do mesmo checkout (assinatura já é da empresa provisionada) continua idempotente', async () => {
    const { webhooks, billingRepository, provisioningRepository } = setup({ retrieveSubscriptionSnapshot: async () => snapshot('trialing') });
    const event = publicCheckout('cs_d6h_prov_again', 'sub_d6h_prov_again', acceptedAt);
    await expect(signed(webhooks, event)).resolves.toMatchObject({ processed: true });
    await expect(signed(webhooks, { ...event, id: 'evt_d6h_prov_again_2' })).resolves.toMatchObject({ processed: true });
    expect(provisioningRepository.tenants.size).toBe(1);
    expect([...internals(billingRepository).subscriptions.values()].filter((item) => item.stripeSubscriptionId === 'sub_d6h_prov_again')).toHaveLength(1);
  });
});

describe('item 4: trilha do conflito no checkout autenticado', () => {
  it('vai para o tenant/empresa da sessão (quem tentou), sem dados da outra empresa', async () => {
    const billingRepository = new InMemoryBillingRepository({ plans: plans() });
    const plan = (await billingRepository.getPlanByCode('business'))!;
    const created = new Date(Date.now() - 10 * DAY).toISOString();
    await billingRepository.saveCustomer({ id: 'bc_outra', ...other, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
    await billingRepository.saveSubscription({
      id: 'sub_local_outra', ...other, billingCustomerId: 'bc_outra', planId: plan.id, stripeSubscriptionId: 'sub_d6h_auth_conflict',
      status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
    });
    const { webhooks } = setup({ retrieveSubscriptionSnapshot: async () => snapshot('active') }, billingRepository);
    // A assinatura da outra empresa fica invisível às leituras (corrida): a gravação bate no índice único.
    const original = billingRepository.getSubscriptionByStripeId.bind(billingRepository);
    const spy = vi.spyOn(billingRepository, 'getSubscriptionByStripeId').mockImplementation(async (id) => (id === 'sub_d6h_auth_conflict' ? undefined : original(id)));
    try {
      await expect(signed(webhooks, authenticatedCheckout('cs_d6h_auth_conflict', 'sub_d6h_auth_conflict', scope)))
        .resolves.toMatchObject({ processed: false, status: 'failed', reasonCode: BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT });
    } finally {
      spy.mockRestore();
    }
    const recorded = [...internals(billingRepository).events.values()].filter((event) => event.reasonCode === BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT);
    expect(recorded.length).toBeGreaterThan(0);
    for (const event of recorded) {
      expect(event).toMatchObject({ tenantId: scope.tenantId, companyId: scope.companyId });
      expect(JSON.stringify(event)).not.toContain(other.tenantId);
      expect(JSON.stringify(event)).not.toContain(other.companyId);
    }
  });
});

describe('item 6: in-memory completeWebhookEvent mantém o id original (como o Postgres)', () => {
  it('a conclusão não troca o id da linha reservada', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const claim = await repository.claimWebhookEvent({ stripeEventId: 'evt_d6h_id', eventType: 'invoice.paid', payloadHash: 'h', now: new Date(), staleAfterSeconds: 600 });
    if (!claim.claimed) throw new Error('reserva esperada');
    const originalId = internals(repository).webhookEvents.get('evt_d6h_id')!.id;
    const done = await repository.completeWebhookEvent({
      token: claim.token,
      record: { id: 'outro-id', stripeEventId: 'evt_d6h_id', eventType: 'invoice.paid', status: 'processed', payloadHash: 'h', processedAt: new Date().toISOString(), createdAt: new Date().toISOString() },
    });
    expect(done).toBe(true);
    expect(internals(repository).webhookEvents.get('evt_d6h_id')).toMatchObject({ id: originalId, status: 'processed' });
  });
});

describe('item 7: código do conflito em constante exportada', () => {
  it('a classe usa a constante', () => {
    expect(BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT).toBe('BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT');
    expect(new BillingSubscriptionStripeIdConflictError().code).toBe(BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT);
  });
});
