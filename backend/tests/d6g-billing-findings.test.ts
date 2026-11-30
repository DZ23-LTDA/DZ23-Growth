import { describe, expect, it, vi } from 'vitest';

import { Argon2PasswordVerifier, CredentialsService } from '../api/src/auth/index.js';
import { InMemoryCredentialRepository } from '../api/src/auth/credentials/in-memory-credential.repository.js';
import {
  BillingProvisioningService,
  InMemoryBillingProvisioningRepository,
  InMemoryBillingRepository,
  NullProvisioningEmailSender,
  PlanLimitService,
  StripeWebhookService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import {
  DAY, authenticatedCheckout as authenticatedCheckoutFor, publicCheckout as publicCheckoutAt, signedDelivery, snapshot, subscriptionEvent, unix,
} from './helpers/billing-d6-fixtures.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, StripeSubscriptionSnapshot, SubscriptionStatus } from '../api/src/billing/index.js';

/**
 * F0-D6g (auditorias Codex/Qwen/DeepSeek da D6f, acabamento):
 *  1. Reserva do evento: falha ao concluir libera a reserva na hora; a conclusão confere que a
 *     reserva ainda é deste processo (claimed_at), sem concluir duas vezes depois de vencida.
 *  3. id Stripe da assinatura já de outra empresa: erro próprio (409), registrado sem dados da outra.
 *  4. Reconfirmação barrada pela guarda devolve `skipped`, sem "limite atingido".
 *  5. Evento não terminal que restringe acesso (past_due/unpaid/paused/incomplete) de assinatura
 *     ainda desconhecida vira marcador; quem cria a assinatura respeita o mais recente e, no
 *     empate, o mais restritivo.
 */

const SECRET = 'whsec_test';
const scope = { tenantId: 'tenant_d6g', companyId: 'company_d6g' };
const acceptedAt = new Date().toISOString();
// F0-D6h: montagem dos eventos no helper compartilhado com a suíte contra o Postgres.
const signed = (service: StripeWebhookService, event: Record<string, unknown>) => signedDelivery(service, SECRET, event);
const publicCheckout = (sessionId: string, subscriptionId: string) => publicCheckoutAt(sessionId, subscriptionId, acceptedAt);
const authenticatedCheckout = (sessionId: string, subscriptionId: string) => authenticatedCheckoutFor(sessionId, subscriptionId, scope);

function plans() {
  return createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
}

type Reader = { retrieveSubscriptionSnapshot: (id: string) => Promise<StripeSubscriptionSnapshot> };

function setup(reader?: Reader, billingRepository = new InMemoryBillingRepository({ plans: plans() })) {
  const provisioning = new BillingProvisioningService({
    repository: new InMemoryBillingProvisioningRepository(),
    billingRepository,
    credentials: new CredentialsService(new InMemoryCredentialRepository()),
    passwordVerifier: new Argon2PasswordVerifier(),
    emailSender: new NullProvisioningEmailSender(),
    appPublicUrl: 'https://app.dz23.com.br',
  });
  const webhooks = new StripeWebhookService(billingRepository, SECRET, provisioning, undefined, undefined, reader);
  return { billingRepository, webhooks };
}

type StoredEvent = { eventType: string; status: string; reasonCode?: string; tenantId: string; companyId?: string; metadata: Record<string, unknown> };

function events(repository: InMemoryBillingRepository): StoredEvent[] {
  return [...(repository as unknown as { events: Map<string, StoredEvent> }).events.values()];
}

function internals(repository: InMemoryBillingRepository) {
  return repository as unknown as {
    webhookEvents: Map<string, { status: string }>;
    webhookClaims: Map<string, Date>;
    subscriptions: Map<string, BillingSubscription>;
  };
}

async function seeded(status: SubscriptionStatus, stripeSubscriptionId = 'sub_d6g', owner = scope) {
  const repository = new InMemoryBillingRepository({ plans: plans() });
  const plan = (await repository.getPlanByCode('business'))!;
  const created = new Date(Date.now() - 10 * DAY).toISOString();
  await repository.saveCustomer({ id: `bc_${owner.companyId}`, ...owner, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
  await repository.saveSubscription({
    id: `sub_local_${owner.companyId}`, ...owner, billingCustomerId: `bc_${owner.companyId}`, planId: plan.id, stripeSubscriptionId,
    status, interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
    cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
  });
  return repository;
}

const processedTrails = (repository: InMemoryBillingRepository, eventId: string) =>
  events(repository).filter((event) => event.eventType === 'webhook_processed' && event.metadata.stripeEventId === eventId);

describe('item 1: conclusão da reserva do evento', () => {
  it('falha ao gravar a conclusão libera a reserva na hora: o reenvio processa (não fica preso 10 min)', async () => {
    const repository = await seeded('active');
    const webhookEvents = internals(repository).webhookEvents;
    const set = webhookEvents.set.bind(webhookEvents);
    let failOnce = true;
    webhookEvents.set = (key, value) => {
      if (failOnce && value.status === 'processed') {
        failOnce = false;
        throw new Error('banco caiu ao concluir');
      }
      return set(key, value);
    };
    const webhooks = new StripeWebhookService(repository, SECRET);
    const event = subscriptionEvent('evt_d6g_conclude', 'customer.subscription.updated', 'sub_d6g', 'past_due', new Date());
    await expect(signed(webhooks, event)).rejects.toThrow(/banco caiu/u);
    await expect(signed(webhooks, event)).resolves.toMatchObject({ processed: true, duplicate: false, status: 'processed' });
    expect(processedTrails(repository, 'evt_d6g_conclude')).toHaveLength(1);
  });

  it('falha ao gravar o resultado "failed" também libera a reserva', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const webhookEvents = internals(repository).webhookEvents;
    const set = webhookEvents.set.bind(webhookEvents);
    let failOnce = true;
    webhookEvents.set = (key, value) => {
      if (failOnce && value.status === 'failed') {
        failOnce = false;
        throw new Error('banco caiu ao registrar falha');
      }
      return set(key, value);
    };
    const { webhooks } = setup(undefined, repository);
    // Metadados de provisionamento inválidos: erro esperado (4xx) → resultado 'failed'.
    const event = { ...publicCheckout('cs_d6g_bad', 'sub_d6g_bad'), id: 'evt_d6g_bad' };
    delete (event.data.object.metadata as Record<string, unknown>).ownerEmail;
    await expect(signed(webhooks, event)).rejects.toThrow(/banco caiu/u);
    await expect(signed(webhooks, event)).resolves.toMatchObject({ processed: false, status: 'failed', reasonCode: 'BILLING_PROVISIONING_METADATA_INVALID' });
  });

  it('reserva vencida e retomada por outro processo: o primeiro não conclui de novo (uma trilha só)', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const eventId = 'evt_d6g_stale_takeover';
    // Fatura de assinatura desconhecida: aplicar só lê (sem trava), o que deixa o roteiro
    // retomar o evento no meio do primeiro processamento.
    const event = {
      id: eventId, type: 'invoice.paid', created: unix(new Date()),
      data: { object: { id: 'in_d6g', object: 'invoice', amount_paid: 7990, billing_reason: 'subscription_cycle', subscription: 'sub_d6g_unknown', lines: { data: [] }, metadata: {} } },
    };
    const original = repository.getSubscriptionByStripeId.bind(repository);
    let takeover: Promise<unknown> | undefined;
    vi.spyOn(repository, 'getSubscriptionByStripeId').mockImplementation(async (id) => {
      if (!takeover) {
        // O primeiro processo "travou" no meio: a reserva dele vence e outro retoma e conclui.
        internals(repository).webhookClaims.set(eventId, new Date(Date.now() - 11 * 60 * 1000));
        takeover = signed(new StripeWebhookService(repository, SECRET), event);
        await takeover;
      }
      return original(id);
    });
    const first = await signed(new StripeWebhookService(repository, SECRET), event);
    await expect(takeover).resolves.toMatchObject({ processed: true, duplicate: false });
    expect(first).toMatchObject({ processed: false, duplicate: true, reasonCode: 'STRIPE_WEBHOOK_CLAIM_LOST' });
    expect(processedTrails(repository, eventId)).toHaveLength(1);
  });
});

describe('item 3: id Stripe de assinatura de outra empresa', () => {
  const other = { tenantId: 'tenant_outra', companyId: 'company_outra' };

  it('provisionamento com id já de outra empresa: 409 próprio, registrado sem dados da outra; nada muda', async () => {
    const repository = await seeded('active', 'sub_d6g_conflict', other);
    const { webhooks } = setup({ retrieveSubscriptionSnapshot: async () => snapshot('trialing') }, repository);
    const result = await signed(webhooks, publicCheckout('cs_d6g_conflict', 'sub_d6g_conflict'));
    expect(result).toMatchObject({ processed: false, status: 'failed', reasonCode: 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT' });
    const all = [...internals(repository).subscriptions.values()].filter((item) => item.stripeSubscriptionId === 'sub_d6g_conflict');
    expect(all).toEqual([expect.objectContaining({ ...other, status: 'active' })]);
    const recorded = events(repository).filter((event) => event.reasonCode === 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT');
    expect(recorded.length).toBeGreaterThan(0);
    for (const event of recorded) {
      expect(event.tenantId).not.toBe(other.tenantId);
      expect(JSON.stringify(event)).not.toContain(other.companyId);
      expect(JSON.stringify(event)).not.toContain(other.tenantId);
    }
  });

  it('saveSubscription com id Stripe já usado por outra assinatura: erro com código próprio', async () => {
    const repository = await seeded('active', 'sub_d6g_dup', other);
    const plan = (await repository.getPlanByCode('business'))!;
    const now = new Date().toISOString();
    await expect(repository.saveSubscription({
      id: 'sub_local_nova', ...scope, billingCustomerId: 'bc_x', planId: plan.id, stripeSubscriptionId: 'sub_d6g_dup',
      status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: now, updatedAt: now,
    })).rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT', statusCode: 409 });
  });
});

describe('item 4: reconfirmação barrada pela guarda', () => {
  const resource = { ...scope, resourceKey: 'asset:d6g' };

  it('repositório: guarda false devolve skipped (nada confirmado)', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    const result = await repository.confirmStorage({ ...resource, kib: 10, limitKib: -1, now: new Date(), onlyIf: async () => false });
    expect(result).toMatchObject({ skipped: true, allowed: false });
    expect(await repository.storageUsage({ ...scope, now: new Date() })).toBe(0);
  });

  it('PlanLimitService: devolve skipped, não lança e não registra "limite atingido"', async () => {
    const repository = await seeded('active');
    const limits = new PlanLimitService(repository);
    await expect(limits.confirmStorage({ ...resource, bytes: 4096, force: true, onlyIf: async () => false })).resolves.toMatchObject({ skipped: true });
    expect(events(repository).filter((event) => event.eventType === 'plan_limit_reached')).toEqual([]);
  });
});

describe('item 5: evento que restringe acesso de assinatura ainda desconhecida', () => {
  it('updated past_due chega enquanto o provisionamento lê "trialing" na Stripe: nasce past_due', async () => {
    const stripeId = 'sub_d6g_prov_pd';
    const holder: { webhooks?: StripeWebhookService } = {};
    const { webhooks, billingRepository } = setup({
      retrieveSubscriptionSnapshot: async () => {
        await signed(holder.webhooks!, subscriptionEvent('evt_d6g_prov_pd', 'customer.subscription.updated', stripeId, 'past_due', new Date()));
        return snapshot('trialing');
      },
    });
    holder.webhooks = webhooks;
    await signed(webhooks, publicCheckout('cs_d6g_prov_pd', stripeId));
    const saved = await billingRepository.getSubscriptionByStripeId(stripeId);
    expect(saved).toMatchObject({ status: 'past_due' });
    expect(saved?.lastStripeEventAt).toBeDefined();
  });

  it.each(['unpaid', 'paused', 'incomplete'] as const)('checkout autenticado: %s antes, snapshot "active" lido antes → nasce %s', async (status) => {
    const stripeId = `sub_d6g_auth_${status}`;
    const holder: { webhooks?: StripeWebhookService } = {};
    const { webhooks, billingRepository } = setup({
      retrieveSubscriptionSnapshot: async () => {
        await signed(holder.webhooks!, subscriptionEvent(`evt_d6g_auth_${status}`, 'customer.subscription.updated', stripeId, status, new Date()));
        return snapshot('active');
      },
    });
    holder.webhooks = webhooks;
    const plan = (await billingRepository.getPlanByCode('business'))!;
    expect(plan).toBeDefined();
    await billingRepository.saveCustomer({ id: 'bc_d6g', ...scope, status: 'active', metadata: {}, createdAt: acceptedAt, updatedAt: acceptedAt });
    await signed(webhooks, authenticatedCheckout(`cs_d6g_auth_${status}`, stripeId));
    expect(await billingRepository.getSubscriptionByStripeId(stripeId)).toMatchObject({ status });
  });

  it('marcador antigo (past_due há 1 min) e leitura da Stripe mais nova ("active"): vale a leitura', async () => {
    const stripeId = 'sub_d6g_old_marker';
    const { webhooks, billingRepository } = setup({ retrieveSubscriptionSnapshot: async () => snapshot('active') });
    await signed(webhooks, subscriptionEvent('evt_d6g_old_marker', 'customer.subscription.updated', stripeId, 'past_due', new Date(Date.now() - 60_000)));
    await billingRepository.saveCustomer({ id: 'bc_d6g', ...scope, status: 'active', metadata: {}, createdAt: acceptedAt, updatedAt: acceptedAt });
    await signed(webhooks, authenticatedCheckout('cs_d6g_old_marker', stripeId));
    expect(await billingRepository.getSubscriptionByStripeId(stripeId)).toMatchObject({ status: 'active' });
  });

  it('marcador: o mais novo vence; encerrado não sai; active só atualiza marcador que já existe', async () => {
    const stripeId = 'sub_d6g_marker_rules';
    const { webhooks, billingRepository } = setup();
    const t = Date.now();
    const send = (id: string, type: string, status: string, offsetSeconds: number) =>
      signed(webhooks, subscriptionEvent(id, type, stripeId, status, new Date(t + offsetSeconds * 1000)));

    await send('evt_m_active_first', 'customer.subscription.updated', 'active', -100);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toBeUndefined();

    await send('evt_m_pd', 'customer.subscription.updated', 'past_due', -50);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'past_due', stripeEventId: 'evt_m_pd' });

    await send('evt_m_unpaid', 'customer.subscription.updated', 'unpaid', -40);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'unpaid' });

    await send('evt_m_older', 'customer.subscription.updated', 'past_due', -45);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'unpaid' });

    await send('evt_m_active', 'customer.subscription.updated', 'active', -30);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'active', stripeEventId: 'evt_m_active' });

    await send('evt_m_deleted', 'customer.subscription.deleted', 'canceled', -60);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'canceled' });

    await send('evt_m_after', 'customer.subscription.updated', 'past_due', 10);
    expect(await billingRepository.getSubscriptionTombstone(stripeId)).toMatchObject({ status: 'canceled', stripeEventId: 'evt_m_deleted' });
  });
});
