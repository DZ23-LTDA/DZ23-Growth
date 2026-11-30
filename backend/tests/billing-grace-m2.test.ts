import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  BillingService,
  InMemoryBillingRepository,
  StripeWebhookService,
  createBillingPlansFromEnv,
} from '../api/src/billing/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DAY, signedDelivery, unix } from './helpers/billing-d6-fixtures.js';
import { validEnv } from './helpers/env.js';

import type { BillingSubscription } from '../api/src/billing/index.js';

/**
 * F0-G (M2 da revisão focada): a carência de 7 dias conta do PRIMEIRO past_due. Eventos
 * repetidos (invoice.payment_failed de novo, customer.subscription.updated ainda past_due) não
 * estendem o prazo; ele só recomeça depois que a assinatura volta a active com pagamento real.
 */
const SECRET = 'whsec_test';
const scope = { tenantId: 'tenant_m2', companyId: 'company_m2' };
const T0 = new Date('2026-12-01T12:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);

afterEach(() => { vi.useRealTimers(); });

async function seeded() {
  const repository = new InMemoryBillingRepository({ plans: createBillingPlansFromEnv(ConfigService.fromEnv(validEnv()).env) });
  const plan = (await repository.getPlanByCode('business'))!;
  const created = new Date(T0.getTime() - 20 * DAY).toISOString();
  await repository.saveCustomer({ id: 'bc_m2', ...scope, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
  await repository.saveSubscription({
    id: 'sub_local_m2', ...scope, billingCustomerId: 'bc_m2', planId: plan.id, stripeSubscriptionId: 'sub_m2',
    status: 'active', interval: 'monthly', currentPeriodEnd: at(10).toISOString(),
    cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
  });
  return repository;
}

function paymentFailed(id: string, created: Date) {
  return {
    id, type: 'invoice.payment_failed', created: unix(created),
    data: { object: { id: `in_${id}`, object: 'invoice', amount_paid: 0, billing_reason: 'subscription_cycle', subscription: 'sub_m2', lines: { data: [] }, metadata: {} } },
  };
}

function paid(id: string, created: Date) {
  return {
    id, type: 'invoice.paid', created: unix(created),
    data: { object: { id: `in_${id}`, object: 'invoice', amount_paid: 7990, billing_reason: 'subscription_cycle', subscription: 'sub_m2', lines: { data: [] }, metadata: {} } },
  };
}

function updated(id: string, status: string, created: Date, cancelAtPeriodEnd: boolean) {
  return {
    id, type: 'customer.subscription.updated', created: unix(created),
    data: { object: {
      id: 'sub_m2', object: 'subscription', status, cancel_at_period_end: cancelAtPeriodEnd, metadata: {},
      items: { object: 'list', data: [{ current_period_start: unix(at(-20)), current_period_end: unix(at(10)) }] },
    } },
  };
}

async function deliverAt(service: StripeWebhookService, when: Date, event: Record<string, unknown>) {
  vi.setSystemTime(when);
  return signedDelivery(service, SECRET, event);
}

async function current(repository: InMemoryBillingRepository): Promise<BillingSubscription> {
  return (await repository.getSubscriptionByStripeId('sub_m2'))!;
}

describe('M2: carência de past_due não reinicia', () => {
  it('eventos past_due repetidos mantêm o fim da carência do primeiro; vencida, a licença nega', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const repository = await seeded();
    const service = new StripeWebhookService(repository, SECRET);
    const licenses = new BillingService(repository).licenses;

    await deliverAt(service, at(0), paymentFailed('evt_m2_fail_1', at(0)));
    const first = await current(repository);
    expect(first.status).toBe('past_due');
    expect(first.gracePeriodEndsAt).toBe(at(7).toISOString());

    // Cliente alterna "cancelar no fim do período" no Portal: a Stripe manda updated past_due.
    await deliverAt(service, at(3), updated('evt_m2_upd_1', 'past_due', at(3), true));
    await deliverAt(service, at(4), updated('evt_m2_upd_2', 'past_due', at(4), false));
    // Nova tentativa de cobrança falha.
    await deliverAt(service, at(5), paymentFailed('evt_m2_fail_2', at(5)));
    // unpaid e de volta a past_due também não renovam.
    await deliverAt(service, at(6), updated('evt_m2_upd_3', 'unpaid', at(6), false));
    await deliverAt(service, at(6.5), updated('evt_m2_upd_4', 'past_due', at(6.5), false));

    const later = await current(repository);
    expect(later.status).toBe('past_due');
    expect(later.gracePeriodEndsAt).toBe(at(7).toISOString());
    await expect(licenses.validateLicense({ ...scope, now: at(6.9) })).resolves.toMatchObject({ allowed: true, status: 'grace_period' });
    await expect(licenses.validateLicense({ ...scope, now: at(8) })).resolves.toMatchObject({ allowed: false, status: 'past_due' });
  });

  it('depois de pagamento real (active), um novo atraso começa uma carência nova', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const repository = await seeded();
    const service = new StripeWebhookService(repository, SECRET);

    await deliverAt(service, at(0), paymentFailed('evt_m2b_fail_1', at(0)));
    await deliverAt(service, at(2), paid('evt_m2b_paid', at(2)));
    expect((await current(repository)).status).toBe('active');

    await deliverAt(service, at(30), paymentFailed('evt_m2b_fail_2', at(30)));
    const next = await current(repository);
    expect(next.status).toBe('past_due');
    expect(next.gracePeriodEndsAt).toBe(at(37).toISOString());
  });
});
