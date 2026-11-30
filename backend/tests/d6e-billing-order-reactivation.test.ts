import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import {
  BillingRepositoryProxy,
  InMemoryBillingRepository,
  StripeWebhookService,
  SubscriptionService,
  createBillingPlansFromEnv,
  findStaleSnapshotFailures,
  inMemorySnapshotFailureSource,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { validEnv } from './helpers/env.js';

import { BillingRepositoryFactory } from '../api/src/billing/index.js';

import type { BillingRepository, BillingSubscription } from '../api/src/billing/index.js';
import type { DatabaseService } from '../api/src/database/index.js';

/**
 * F0-D6e (auditorias Codex/Qwen/DeepSeek da D6c e D6d):
 *  1. MÉDIO: dois eventos da mesma assinatura ao mesmo tempo (deleted + updated antigo)
 *     não reabrem a cancelada: a leitura e a gravação ficam sob trava da assinatura.
 *     Empate no mesmo segundo tem regra fixa; evento ignorado por ordem fica registrado.
 *  2. Fatura: incomplete_expired é fechada; fatura mais antiga que o último evento não muda nada.
 *  3. DEC-53: canceled/incomplete_expired não voltam a 'active' pelo banco local (409).
 *  4. Falha de leitura da Stripe no checkout autenticado sem assinatura local, há mais de X horas.
 *  7. Portão das travas: um só por processo, mesmo com chamadas simultâneas na partida.
 */

const SECRET = 'whsec_test';
const DAY = 24 * 60 * 60 * 1000;
const unix = (date: Date) => Math.floor(date.getTime() / 1000);
const scope = { tenantId: 'tenant_d6e', companyId: 'company_d6e' };

function signed(service: StripeWebhookService, event: Record<string, unknown>) {
  const payload = Buffer.from(JSON.stringify(event));
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', SECRET).update(`${timestamp}.${payload.toString('utf8')}`).digest('hex');
  return service.process({ rawBody: payload, signatureHeader: `t=${timestamp},v1=${signature}` });
}

function plans() {
  return createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env);
}

async function seeded(status: BillingSubscription['status'], extra: Partial<BillingSubscription> = {}) {
  const repository = new InMemoryBillingRepository({ plans: plans() });
  const plan = (await repository.getPlanByCode('business'))!;
  const created = new Date(Date.now() - 10 * DAY).toISOString();
  await repository.saveCustomer({ id: 'bc_d6e', ...scope, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
  await repository.saveSubscription({
    id: 'sub_local_d6e', ...scope, billingCustomerId: 'bc_d6e', planId: plan.id, stripeSubscriptionId: 'sub_d6e',
    status, interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
    cancelAtPeriodEnd: false, createdAt: created, updatedAt: created, ...extra,
  });
  return repository;
}

function events(repository: InMemoryBillingRepository) {
  return [...(repository as unknown as { events: Map<string, { eventType: string; status: string; reasonCode?: string; tenantId: string; metadata: Record<string, unknown> }> }).events.values()];
}

function subscriptionEvent(id: string, type: string, status: string, created: Date) {
  return {
    id, type, created: unix(created),
    data: { object: { id: 'sub_d6e', object: 'subscription', status, metadata: {}, items: { object: 'list', data: [{ current_period_start: unix(created), current_period_end: unix(new Date(created.getTime() + 30 * DAY)) }] } } },
  };
}

function invoiceEvent(id: string, type: 'invoice.paid' | 'invoice.payment_failed', created: Date, amountPaid = 7990) {
  return {
    id, type, created: unix(created),
    data: { object: { id: `in_${id}`, object: 'invoice', amount_paid: amountPaid, billing_reason: 'subscription_cycle', subscription: 'sub_d6e', lines: { data: [] }, metadata: {} } },
  };
}

/**
 * F0-D6f (Qwen D6e): sem escape por tempo. F0-D6g: barreira explícita, sem setImmediate em
 * laço. A leitura feita sob a trava espera os dois webhooks pedirem a trava: sem a trava, os
 * dois leem o mesmo estado antes de qualquer gravação e o último a gravar vence — a corrida da
 * auditoria. Com a trava, o segundo está na fila e ler e gravar de um não intercala com o outro.
 * O teste seguinte prova que o roteiro falha sem a trava (`withoutLock`).
 */
function withInterleavedReads(repository: InMemoryBillingRepository, options: { withoutLock?: boolean } = {}): InMemoryBillingRepository {
  const underLock = new AsyncLocalStorage<boolean>();
  let lockRequests = 0;
  let bothRequested!: () => void;
  const bothAtLock = new Promise<void>((resolve) => { bothRequested = resolve; });
  const originalLock = repository.withSubscriptionLock.bind(repository);
  vi.spyOn(repository, 'withSubscriptionLock').mockImplementation(async (key, fn) => {
    lockRequests += 1;
    const body = () => underLock.run(true, fn);
    const result = options.withoutLock ? body() : originalLock(key, body);
    if (lockRequests === 2) bothRequested();
    return result;
  });
  const originalRead = repository.getSubscriptionByStripeId.bind(repository);
  vi.spyOn(repository, 'getSubscriptionByStripeId').mockImplementation(async (id) => {
    const value = await originalRead(id);
    if (underLock.getStore()) await bothAtLock;
    return value;
  });
  return repository;
}

async function raceDeletedAndOldUpdated(repository: InMemoryBillingRepository) {
  const webhooks = new StripeWebhookService(repository, SECRET);
  const now = new Date();
  await Promise.all([
    signed(webhooks, subscriptionEvent('evt_d6e_deleted', 'customer.subscription.deleted', 'canceled', now)),
    signed(webhooks, subscriptionEvent('evt_d6e_old_updated', 'customer.subscription.updated', 'active', new Date(now.getTime() - 60_000))),
  ]);
  return repository.getSubscriptionByStripeId('sub_d6e');
}

describe('item 1 (MÉDIO): webhooks simultâneos da mesma assinatura', () => {
  it('deleted e updated(active) antigo ao mesmo tempo: fica cancelada', async () => {
    const repository = withInterleavedReads(await seeded('active'));
    expect(await raceDeletedAndOldUpdated(repository)).toMatchObject({ status: 'canceled' });
  });

  it('prova de sensibilidade: o mesmo roteiro sem a trava reabre a cancelada', async () => {
    const repository = withInterleavedReads(await seeded('active'), { withoutLock: true });
    expect(await raceDeletedAndOldUpdated(repository)).toMatchObject({ status: 'active' });
  });

  it('empate no mesmo segundo: created chegando depois de updated não volta o estado', async () => {
    const repository = await seeded('incomplete');
    const webhooks = new StripeWebhookService(repository, SECRET);
    const second = new Date(Math.floor(Date.now() / 1000) * 1000);
    await signed(webhooks, subscriptionEvent('evt_tie_updated', 'customer.subscription.updated', 'active', second));
    await signed(webhooks, subscriptionEvent('evt_tie_created', 'customer.subscription.created', 'incomplete', second));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'active' });
  });

  it('empate no mesmo segundo depois do cancelamento: o estado final (canceled) vence', async () => {
    const repository = await seeded('active');
    const webhooks = new StripeWebhookService(repository, SECRET);
    const second = new Date(Math.floor(Date.now() / 1000) * 1000);
    await signed(webhooks, subscriptionEvent('evt_tie_deleted', 'customer.subscription.deleted', 'canceled', second));
    await signed(webhooks, subscriptionEvent('evt_tie_upd', 'customer.subscription.updated', 'active', second));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'canceled' });
  });

  it('evento ignorado por ordem fica em billing_events, sem payload', async () => {
    const repository = await seeded('active');
    const webhooks = new StripeWebhookService(repository, SECRET);
    await signed(webhooks, subscriptionEvent('evt_new', 'customer.subscription.updated', 'past_due', new Date()));
    await signed(webhooks, subscriptionEvent('evt_stale', 'customer.subscription.updated', 'active', new Date(Date.now() - 120_000)));
    const ignored = events(repository).find((event) => event.eventType === 'webhook_out_of_order_ignored');
    expect(ignored).toMatchObject({ tenantId: scope.tenantId, status: 'recorded', reasonCode: 'STRIPE_EVENT_OLDER_THAN_LAST_APPLIED' });
    expect(ignored?.metadata).toEqual({ stripeEventId: 'evt_stale', eventType: 'customer.subscription.updated', stripeSubscriptionId: 'sub_d6e' });
  });

  it('evento de fatura (sem ordem de assinatura) não zera o último instante aplicado', async () => {
    const repository = await seeded('active');
    const webhooks = new StripeWebhookService(repository, SECRET);
    const applied = new Date(Math.floor(Date.now() / 1000) * 1000 - 30_000);
    await signed(webhooks, subscriptionEvent('evt_keep', 'customer.subscription.updated', 'active', applied));
    await signed(webhooks, invoiceEvent('evt_inv_keep', 'invoice.payment_failed', new Date()));
    expect((await repository.getSubscriptionByStripeId('sub_d6e'))?.lastStripeEventAt).toBe(applied.toISOString());
  });
});

describe('item 2: faturas com guarda de estado e de ordem', () => {
  it('invoice.paid não reabre incomplete_expired', async () => {
    const repository = await seeded('incomplete_expired');
    await signed(new StripeWebhookService(repository, SECRET), invoiceEvent('evt_inv_expired', 'invoice.paid', new Date()));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'incomplete_expired' });
  });

  it('invoice.payment_failed não mexe em incomplete_expired', async () => {
    const repository = await seeded('incomplete_expired');
    await signed(new StripeWebhookService(repository, SECRET), invoiceEvent('evt_inv_expired_fail', 'invoice.payment_failed', new Date()));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'incomplete_expired' });
  });

  it('fatura paga atrasada (mais antiga que o último evento aplicado) não promove past_due → active', async () => {
    const repository = await seeded('active');
    const webhooks = new StripeWebhookService(repository, SECRET);
    await signed(webhooks, subscriptionEvent('evt_pd', 'customer.subscription.updated', 'past_due', new Date()));
    await signed(webhooks, invoiceEvent('evt_inv_late', 'invoice.paid', new Date(Date.now() - 10 * 60_000)));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'past_due' });
    expect(events(repository).some((event) => event.eventType === 'webhook_out_of_order_ignored' && event.metadata.stripeEventId === 'evt_inv_late')).toBe(true);
  });

  it('fatura paga mais nova que o último evento continua promovendo past_due → active', async () => {
    const repository = await seeded('active');
    const webhooks = new StripeWebhookService(repository, SECRET);
    await signed(webhooks, subscriptionEvent('evt_pd2', 'customer.subscription.updated', 'past_due', new Date(Date.now() - 10 * 60_000)));
    await signed(webhooks, invoiceEvent('evt_inv_new', 'invoice.paid', new Date()));
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'active' });
  });
});

describe('item 3 (DEC-53): reativação local recusada (F0-D6f: qualquer status)', () => {
  it.each(['canceled', 'incomplete_expired'] as const)('%s → 409 BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT, sem mudar nada', async (status) => {
    const repository = await seeded(status);
    await expect(new SubscriptionService(repository).reactivateSubscription({ ...scope, subscriptionId: 'sub_local_d6e' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT', statusCode: 409 });
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status });
    expect(events(repository).some((event) => event.eventType === 'subscription_reactivated')).toBe(false);
  });

  it('assinatura de outra empresa continua 404', async () => {
    const repository = await seeded('canceled');
    await expect(new SubscriptionService(repository).reactivateSubscription({ tenantId: scope.tenantId, companyId: 'outra', subscriptionId: 'sub_local_d6e' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_NOT_FOUND', statusCode: 404 });
  });

  it('F0-D6f (DEC-53 ampliada): past_due também responde 409 e continua past_due', async () => {
    const repository = await seeded('past_due');
    await expect(new SubscriptionService(repository).reactivateSubscription({ ...scope, subscriptionId: 'sub_local_d6e' }))
      .rejects.toMatchObject({ code: 'BILLING_SUBSCRIPTION_REACTIVATION_REQUIRES_CHECKOUT', statusCode: 409 });
    expect(await repository.getSubscriptionByStripeId('sub_d6e')).toMatchObject({ status: 'past_due' });
  });
});

describe('item 4: falha de leitura da Stripe sem assinatura local, para reconciliação manual', () => {
  async function withFailure(hoursAgo: number, stripeSubscriptionId: string) {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    await repository.recordBillingEvent({
      id: `evt-${stripeSubscriptionId}`, ...scope, eventType: 'subscription_snapshot_failed', status: 'failed',
      reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED', metadata: { stripeSubscriptionId, errorName: 'Error' },
      createdAt: new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString(),
    });
    return repository;
  }

  it('lista a falha antiga sem assinatura local; ignora a recente', async () => {
    const repository = await withFailure(30, 'sub_lost');
    await repository.recordBillingEvent({
      id: 'evt-recent', ...scope, eventType: 'subscription_snapshot_failed', status: 'failed',
      reasonCode: 'STRIPE_SUBSCRIPTION_SNAPSHOT_FAILED', metadata: { stripeSubscriptionId: 'sub_recent' }, createdAt: new Date().toISOString(),
    });
    const found = await findStaleSnapshotFailures(inMemorySnapshotFailureSource(repository), { olderThanHours: 24 });
    expect(found).toEqual([expect.objectContaining({ ...scope, stripeSubscriptionId: 'sub_lost', failures: 1 })]);
  });

  it('não lista quando a assinatura local já existe (a Stripe reenviou e deu certo)', async () => {
    const repository = await withFailure(30, 'sub_d6e');
    const plan = (await repository.getPlanByCode('business'))!;
    await repository.saveSubscription({
      id: 'sub_ok', ...scope, billingCustomerId: 'bc', planId: plan.id, stripeSubscriptionId: 'sub_d6e', status: 'active', interval: 'monthly',
      cancelAtPeriodEnd: false, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    expect(await findStaleSnapshotFailures(inMemorySnapshotFailureSource(repository), { olderThanHours: 24 })).toEqual([]);
  });

  it('recusa janela inválida', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    await expect(findStaleSnapshotFailures(inMemorySnapshotFailureSource(repository), { olderThanHours: 0 }))
      .rejects.toThrow(/BILLING_RECONCILE_WINDOW_INVALID/u);
  });
});

describe('item 7: um só portão de travas por processo', () => {
  it('chamadas simultâneas na partida criam o repositório uma vez só', async () => {
    const repository = new InMemoryBillingRepository({ plans: plans() });
    let release!: () => void;
    const slow = new Promise<void>((resolve) => { release = resolve; });
    const create = vi.fn(async () => { await slow; return { repository: repository as BillingRepository, health: { status: 'connected' } }; });
    const proxy = new BillingRepositoryProxy({ create, health: vi.fn() } as unknown as BillingRepositoryFactory);
    const calls = Promise.all([proxy.listPlans(), proxy.listPlans(), proxy.getPlanByCode('starter')]);
    release();
    await calls;
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('a fábrica reaproveita o mesmo cliente do banco (e o mesmo portão) a cada create()', async () => {
    const database = { health: async () => ({ status: 'connected' }), poolMax: () => 4 } as unknown as DatabaseService;
    const factory = new BillingRepositoryFactory(ConfigService.fromEnv(validEnv()), database);
    const first = (await factory.create()).repository as unknown as { client: unknown };
    const second = (await factory.create()).repository as unknown as { client: unknown };
    expect(first.client).toBeDefined();
    expect(second.client).toBe(first.client);
  });
});
