import { describe, expect, it } from 'vitest';

import { InMemoryBillingRepository, StripeWebhookService, createBillingPlansFromEnv } from '../api/src/billing/index.js';
import { BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT } from '../api/src/billing/repositories/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DAY, authenticatedCheckout, signedDelivery, subscriptionEvent } from './helpers/billing-d6-fixtures.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription, SubscriptionStatus } from '../api/src/billing/index.js';

/*
 * F0-B7 (Ruling da D6h e auditoria Qwen da D6h):
 *   1. checkout autenticado que chega com um id Stripe já gravado em OUTRA empresa (fora de
 *      corrida): continua sem mudar nada, mas a tentativa fica na trilha, no escopo de quem tentou
 *      (sem dados da outra empresa);
 *   2. assinatura conhecida: customer.subscription.updated menos restritivo no MESMO segundo de um
 *      status restritivo já aplicado não devolve o acesso (regra do marcador: no empate vence o mais
 *      restritivo; restrição igual aplica); o ignorado fica na trilha.
 */
const SECRET = 'whsec_test_b7';
const scope = { tenantId: 'tenant_b7', companyId: 'company_b7' };
const other = { tenantId: 'tenant_b7_outra', companyId: 'company_b7_outra' };
const signed = (service: StripeWebhookService, event: Record<string, unknown>) => signedDelivery(service, SECRET, event);

type StoredEvent = { eventType: string; status: string; reasonCode?: string; tenantId: string; companyId?: string; metadata: Record<string, unknown> };

async function repositoryWith(owner: { tenantId: string; companyId: string }, stripeSubscriptionId: string, overrides: Partial<BillingSubscription> = {}) {
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env) });
  const plan = (await repository.getPlanByCode('business'))!;
  const created = new Date(Date.now() - 10 * DAY).toISOString();
  await repository.saveCustomer({ id: `bc_${owner.companyId}`, ...owner, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
  await repository.saveSubscription({
    id: `local_${stripeSubscriptionId}`, ...owner, billingCustomerId: `bc_${owner.companyId}`, planId: plan.id, stripeSubscriptionId,
    status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
    createdAt: created, updatedAt: created, ...overrides,
  });
  return repository;
}

function events(repository: InMemoryBillingRepository): StoredEvent[] {
  return [...(repository as unknown as { events: Map<string, StoredEvent> }).events.values()];
}

describe('checkout autenticado com id Stripe de outra empresa, fora de corrida (F0-B7, Ruling D6h)', () => {
  it('não muda nada e registra a tentativa no escopo de quem tentou', async () => {
    const repository = await repositoryWith(other, 'sub_b7_ja_gravado');
    const webhooks = new StripeWebhookService(repository, SECRET);

    const result = await signed(webhooks, authenticatedCheckout('cs_b7_conflito', 'sub_b7_ja_gravado', scope));

    expect(result).toMatchObject({ processed: true });
    const stored = await repository.getSubscriptionByStripeId('sub_b7_ja_gravado');
    expect(stored).toMatchObject({ ...other, status: 'active' });
    expect(await repository.getActiveSubscription(scope)).toBeUndefined();
    const attempts = events(repository).filter((event) => event.eventType === 'checkout_stripe_id_conflict');
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ ...scope, status: 'failed', reasonCode: BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT });
    for (const event of events(repository).filter((item) => item.tenantId === scope.tenantId)) {
      expect(JSON.stringify(event)).not.toContain(other.tenantId);
      expect(JSON.stringify(event)).not.toContain(other.companyId);
    }
  });

  it('a mesma empresa reenviando o próprio checkout não gera o evento de conflito', async () => {
    const repository = await repositoryWith(scope, 'sub_b7_mesma');
    await signed(new StripeWebhookService(repository, SECRET), authenticatedCheckout('cs_b7_mesma', 'sub_b7_mesma', scope));
    expect(events(repository).filter((event) => event.eventType === 'checkout_stripe_id_conflict')).toEqual([]);
  });
});

describe('assinatura conhecida: empate de segundo segue a escala de restrição (F0-B7)', () => {
  const at = new Date(Date.now() - 60_000);

  async function afterTie(applied: SubscriptionStatus, incoming: SubscriptionStatus) {
    const stripeId = `sub_b7_tie_${applied}_${incoming}`;
    const repository = await repositoryWith(scope, stripeId);
    const webhooks = new StripeWebhookService(repository, SECRET);
    await signed(webhooks, subscriptionEvent(`evt_${stripeId}_1`, 'customer.subscription.updated', stripeId, applied, at));
    await signed(webhooks, subscriptionEvent(`evt_${stripeId}_2`, 'customer.subscription.updated', stripeId, incoming, at));
    return { status: (await repository.getSubscriptionByStripeId(stripeId))?.status, events: events(repository) };
  }

  it.each(['past_due', 'unpaid', 'paused'] as const)('active no mesmo segundo de %s não devolve o acesso', async (restricted) => {
    const { status, events: trail } = await afterTie(restricted, 'active');
    expect(status).toBe(restricted);
    expect(trail).toContainEqual(expect.objectContaining({
      eventType: 'webhook_out_of_order_ignored', reasonCode: 'STRIPE_EVENT_TIED_LESS_RESTRICTIVE', ...scope,
    }));
  });

  it('mais restritivo no mesmo segundo aplica (past_due depois de active)', async () => {
    expect((await afterTie('active', 'past_due')).status).toBe('past_due');
  });

  it('restrição igual no mesmo segundo aplica (unpaid e depois unpaid)', async () => {
    const { status, events: trail } = await afterTie('unpaid', 'unpaid');
    expect(status).toBe('unpaid');
    expect(trail.filter((event) => event.reasonCode === 'STRIPE_EVENT_TIED_LESS_RESTRICTIVE')).toEqual([]);
  });

  it('em segundos diferentes, o mais novo vence (active depois de past_due devolve o acesso)', async () => {
    const stripeId = 'sub_b7_newer';
    const repository = await repositoryWith(scope, stripeId);
    const webhooks = new StripeWebhookService(repository, SECRET);
    await signed(webhooks, subscriptionEvent('evt_b7_newer_1', 'customer.subscription.updated', stripeId, 'past_due', new Date(Date.now() - 120_000)));
    await signed(webhooks, subscriptionEvent('evt_b7_newer_2', 'customer.subscription.updated', stripeId, 'active', new Date(Date.now() - 60_000)));
    expect((await repository.getSubscriptionByStripeId(stripeId))?.status).toBe('active');
  });
});
