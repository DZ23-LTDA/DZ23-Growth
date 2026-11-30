import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { StripeWebhookService } from '../api/src/billing/index.js';
import { DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../api/src/billing/repositories/index.js';
import { buildTestApp } from './helpers/app.js';
import { DAY, signedDelivery, unix } from './helpers/billing-d6-fixtures.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';

/*
 * F0-G (M2 da revisão focada) contra o Postgres real (papel dz23_app com RLS): eventos past_due
 * repetidos não estendem grace_period_ends_at; depois de pagamento real, um novo atraso começa
 * uma carência nova.
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scope = { tenantId: `m2-tenant-${run}`, companyId: `m2-company-${run}` };
const stripeId = `sub_m2_${run}`;
const SECRET = 'whsec_m2_integration';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeWithDatabase('M2: carência de past_due no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let repository: DrizzleBillingRepository;
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    context = await buildTestApp({
      DATABASE_URL: appUrl,
      DATABASE_POOL_MAX: '4',
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '10000',
    });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    await admin.connect();
    // F0-G (B3): o app só lê o catálogo; o plano é semeado pelo migrador.
    await ensureBillingPlansAsMigrator(migrationUrl!, ['business']);
    const planId = (await repository.getPlanByCode('business'))!.id;
    const created = new Date(Date.now() - 20 * DAY).toISOString();
    const customerId = randomUUID();
    await repository.saveCustomer({ id: customerId, ...scope, status: 'active', metadata: {}, createdAt: created, updatedAt: created });
    await repository.saveSubscription({
      id: randomUUID(), ...scope, billingCustomerId: customerId, planId, stripeSubscriptionId: stripeId,
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 10 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
    });
  });

  afterAll(async () => {
    try {
      await admin.query("DELETE FROM public.webhook_events WHERE stripe_event_id LIKE '%' || $1 || '%'", [run]);
      for (const statement of [
        'DELETE FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2',
        'DELETE FROM public.subscriptions WHERE tenant_id = $1 AND company_id = $2',
        'DELETE FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2',
      ]) {
        await admin.query('BEGIN');
        await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
        await admin.query(statement, [scope.tenantId, scope.companyId]);
        await admin.query('COMMIT');
      }
    } finally {
      try { await admin.end(); } finally { await context?.close(); }
    }
  });

  let second = 0;
  const createdNow = () => new Date(Date.now() + (second += 1) * 1000);
  const failed = (id: string) => ({
    id: `${id}_${run}`, type: 'invoice.payment_failed', created: unix(createdNow()),
    data: { object: { id: `in_${id}_${run}`, object: 'invoice', amount_paid: 0, billing_reason: 'subscription_cycle', subscription: stripeId, lines: { data: [] }, metadata: {} } },
  });
  const paid = (id: string) => ({
    id: `${id}_${run}`, type: 'invoice.paid', created: unix(createdNow()),
    data: { object: { id: `in_${id}_${run}`, object: 'invoice', amount_paid: 7990, billing_reason: 'subscription_cycle', subscription: stripeId, lines: { data: [] }, metadata: {} } },
  });
  const updated = (id: string, cancelAtPeriodEnd: boolean) => {
    const created = createdNow();
    return {
      id: `${id}_${run}`, type: 'customer.subscription.updated', created: unix(created),
      data: { object: { id: stripeId, object: 'subscription', status: 'past_due', cancel_at_period_end: cancelAtPeriodEnd, metadata: {},
        items: { object: 'list', data: [{ current_period_start: unix(new Date(created.getTime() - 20 * DAY)), current_period_end: unix(new Date(created.getTime() + 10 * DAY)) }] } } },
    };
  };

  it('repetidos não estendem; depois do pagamento real a carência recomeça', async () => {
    const service = new StripeWebhookService(repository, SECRET);
    await signedDelivery(service, SECRET, failed('evt_m2i_fail_1'));
    const first = (await repository.getSubscriptionByStripeId(stripeId))!;
    expect(first.status).toBe('past_due');
    expect(first.gracePeriodEndsAt).toBeTruthy();

    for (const event of [updated('evt_m2i_upd_1', true), updated('evt_m2i_upd_2', false), failed('evt_m2i_fail_2')]) {
      await sleep(25);
      const result = await signedDelivery(service, SECRET, event);
      expect(result).toBeTruthy();
    }
    const repeated = (await repository.getSubscriptionByStripeId(stripeId))!;
    expect(repeated.status).toBe('past_due');
    expect(new Date(repeated.gracePeriodEndsAt!).getTime()).toBe(new Date(first.gracePeriodEndsAt!).getTime());

    await signedDelivery(service, SECRET, paid('evt_m2i_paid'));
    expect((await repository.getSubscriptionByStripeId(stripeId))!.status).toBe('active');
    await sleep(25);
    await signedDelivery(service, SECRET, failed('evt_m2i_fail_3'));
    const renewed = (await repository.getSubscriptionByStripeId(stripeId))!;
    expect(renewed.status).toBe('past_due');
    expect(new Date(renewed.gracePeriodEndsAt!).getTime()).toBeGreaterThan(new Date(first.gracePeriodEndsAt!).getTime());
  });
});
