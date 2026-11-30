import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { StripeWebhookService } from '../api/src/billing/index.js';
import { BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT, DrizzleBillingPersistenceClient, DrizzleBillingRepository } from '../api/src/billing/repositories/index.js';
import { buildTestApp } from './helpers/app.js';
import { DAY, authenticatedCheckout, signedDelivery, subscriptionEvent } from './helpers/billing-d6-fixtures.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { ensureBillingPlansAsMigrator } from './helpers/billing-plans-migrator.js';

/*
 * F0-B7 contra o Postgres real (papel dz23_app com RLS):
 *   1. Ruling D6h: checkout autenticado com id Stripe de outra empresa, fora de corrida: nada muda;
 *      a tentativa fica em billing_events no escopo de quem tentou.
 *   2. Auditoria Qwen D6h: updated 'active' no mesmo segundo de um past_due aplicado não devolve o
 *      acesso; o ignorado fica em billing_events.
 * Dados com sufixo do run; limpeza com escopo (billing_customers/subscriptions/billing_events só
 * apagam no escopo da transação, RLS forçada).
 */
const appUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const run = randomUUID().slice(0, 8);
const scope = { tenantId: `b7-tenant-${run}`, companyId: `b7-company-${run}` };
const other = { tenantId: `b7-other-${run}`, companyId: `b7-other-company-${run}` };
const SECRET = 'whsec_b7_integration';

describeWithDatabase('cobrança F0-B7 no Postgres real', () => {
  let context: Awaited<ReturnType<typeof buildTestApp>> | undefined;
  let repository: DrizzleBillingRepository;
  let planId: string;
  const admin = new Client({ connectionString: migrationUrl });
  const signed = (event: Record<string, unknown>) => signedDelivery(new StripeWebhookService(repository, SECRET), SECRET, event);

  async function scopedQuery<Row extends Record<string, unknown>>(owner: { tenantId: string; companyId: string }, statement: string) {
    await admin.query('BEGIN');
    try {
      await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [owner.tenantId, owner.companyId]);
      const result = await admin.query<Row>(statement, [owner.tenantId, owner.companyId]);
      await admin.query('COMMIT');
      return result.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function localSubscription(owner: { tenantId: string; companyId: string }, stripeSubscriptionId: string) {
    const customer = (await repository.getCustomerByCompany(owner.tenantId, owner.companyId))!;
    const created = new Date(Date.now() - 5 * DAY).toISOString();
    return repository.saveSubscription({
      id: randomUUID(), ...owner, billingCustomerId: customer.id, planId, stripeSubscriptionId,
      status: 'active', interval: 'monthly', currentPeriodEnd: new Date(Date.now() + 20 * DAY).toISOString(),
      cancelAtPeriodEnd: false, createdAt: created, updatedAt: created,
    });
  }

  beforeAll(async () => {
    context = await buildTestApp({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '10000' });
    repository = new DrizzleBillingRepository(new DrizzleBillingPersistenceClient(context.database));
    await admin.connect();
    // F0-G (B3): o app só lê o catálogo; o plano é semeado pelo migrador.
    await ensureBillingPlansAsMigrator(migrationUrl!, ['business']);
    planId = (await repository.getPlanByCode('business'))!.id;
    const now = new Date().toISOString();
    for (const owner of [scope, other]) {
      await repository.saveCustomer({ id: randomUUID(), ...owner, status: 'active', metadata: {}, createdAt: now, updatedAt: now });
    }
  });

  afterAll(async () => {
    try {
      await admin.query("DELETE FROM public.webhook_events WHERE stripe_event_id LIKE '%' || $1 || '%'", [run]);
      for (const owner of [scope, other]) {
        await scopedQuery(owner, 'DELETE FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.subscriptions WHERE tenant_id = $1 AND company_id = $2');
        await scopedQuery(owner, 'DELETE FROM public.billing_customers WHERE tenant_id = $1 AND company_id = $2');
      }
    } finally {
      await Promise.allSettled([admin.end(), context?.close()]);
    }
  });

  it('Ruling D6h: checkout com id Stripe de outra empresa não muda nada e registra a tentativa no escopo de quem tentou', async () => {
    const stripeId = `sub_b7_conflict_${run}`;
    await localSubscription(other, stripeId);

    const result = await signed(authenticatedCheckout(`cs_b7_conflict_${run}`, stripeId, scope));

    expect(result).toMatchObject({ processed: true });
    expect(await repository.getSubscriptionByStripeId(stripeId)).toMatchObject({ ...other, status: 'active' });
    const attempts = await scopedQuery<{ event_type: string; reason_code: string; metadata: Record<string, unknown> }>(scope,
      "SELECT event_type, reason_code, metadata FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'checkout_stripe_id_conflict'");
    expect(attempts).toHaveLength(1);
    expect(attempts[0]!.reason_code).toBe(BILLING_SUBSCRIPTION_STRIPE_ID_CONFLICT);
    expect(JSON.stringify(attempts)).not.toContain(other.tenantId);
    const victim = await scopedQuery(other,
      "SELECT 1 FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'checkout_stripe_id_conflict'");
    expect(victim).toEqual([]);
  });

  it('auditoria Qwen D6h: active no mesmo segundo de past_due aplicado não devolve o acesso', async () => {
    const stripeId = `sub_b7_tie_${run}`;
    await localSubscription(scope, stripeId);
    const at = new Date(Date.now() - 60_000);

    await signed(subscriptionEvent(`evt_b7_tie_pd_${run}`, 'customer.subscription.updated', stripeId, 'past_due', at));
    await signed(subscriptionEvent(`evt_b7_tie_ok_${run}`, 'customer.subscription.updated', stripeId, 'active', at));

    expect((await repository.getSubscriptionByStripeId(stripeId))?.status).toBe('past_due');
    const ignored = await scopedQuery<{ reason_code: string }>(scope,
      "SELECT reason_code FROM public.billing_events WHERE tenant_id = $1 AND company_id = $2 AND event_type = 'webhook_out_of_order_ignored'");
    expect(ignored.map((row) => row.reason_code)).toContain('STRIPE_EVENT_TIED_LESS_RESTRICTIVE');
  });
});
