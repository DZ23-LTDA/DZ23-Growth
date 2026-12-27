import { describe, expect, it } from 'vitest';

import { DrizzleBillingPersistenceClient } from '../api/src/billing/repositories/billing.database-client.js';
import type { DatabaseService } from '../api/src/database/index.js';

const createdAt = new Date('2026-07-29T10:00:00.000Z');
const updatedAt = new Date('2026-07-29T11:00:00.000Z');

class FakeDrizzleClient {
  readonly reads: unknown[][] = [];
  readonly writes: Array<Record<string, unknown>> = [];
  readonly writeRows: unknown[][] = [];
  readonly rawRows: unknown[][] = [];
  readonly rawStatements: unknown[] = [];

  async execute(statement: unknown) {
    this.rawStatements.push(statement);
    return { rows: this.rawRows.shift() ?? [] };
  }

  select() {
    return { from: () => ({ where: () => this.query(), orderBy: () => this.executor() }) };
  }

  insert() {
    return { values: (value: Record<string, unknown>) => {
      this.writes.push(value);
      const result = { returning: () => this.executor(true) };
      return { ...result, onConflictDoUpdate: () => result };
    } };
  }

  update() {
    return { set: (value: Record<string, unknown>) => {
      this.writes.push(value);
      return { where: () => ({ returning: () => this.executor(true) }) };
    } };
  }

  private query() {
    return { ...this.executor(), orderBy: () => this.executor() };
  }

  private executor(write = false) {
    return { execute: async () => (write ? this.writeRows.shift() : this.reads.shift()) ?? [] };
  }
}

function persistence(fake: FakeDrizzleClient, scopes: string[] = []) {
  return new DrizzleBillingPersistenceClient({
    getClient: () => fake,
    withTenantScope: async (
      scope: { tenantId: string; companyId: string },
      handler: (transaction: FakeDrizzleClient) => Promise<unknown>,
    ) => {
      scopes.push(`tenant:${scope.tenantId}:${scope.companyId}`);
      return handler(fake);
    },
    withTenantReadScope: async (
      tenantId: string,
      handler: (transaction: FakeDrizzleClient) => Promise<unknown>,
    ) => {
      scopes.push(`tenant-read:${tenantId}`);
      return handler(fake);
    },
    withWebhookEventId: async (
      eventId: string,
      handler: (transaction: FakeDrizzleClient) => Promise<unknown>,
    ) => {
      scopes.push(`webhook:${eventId}`);
      return handler(fake);
    },
  } as unknown as DatabaseService);
}

const planRow = {
  id: 'plan-id', code: 'business', name: 'Business', status: 'active', stripeProductId: 'prod-1',
  stripeMonthlyPriceId: 'price-month', stripeYearlyPriceId: 'price-year', limits: { users: 10 },
  permissions: ['workspace.core'], createdAt, updatedAt, deletedAt: null,
};
const featureRow = {
  id: 'plan-feature-id', planId: 'plan-id', featureKey: 'pos.enabled', enabled: true,
  limitValue: 3, createdAt, updatedAt, deletedAt: null,
};
const customerRow = {
  id: 'customer-id', tenantId: 'tenant-id', companyId: 'company-id', stripeCustomerId: 'cus-1',
  email: 'owner@example.com', name: 'Empresa', status: 'active', metadata: { source: 'test' },
  createdAt, updatedAt, deletedAt: null,
};
const subscriptionRow = {
  id: 'subscription-id', tenantId: 'tenant-id', companyId: 'company-id', billingCustomerId: 'customer-id',
  planId: 'plan-id', stripeSubscriptionId: 'sub-1', status: 'active', interval: 'monthly',
  currentPeriodStart: createdAt, currentPeriodEnd: updatedAt, trialEndsAt: null, canceledAt: null,
  cancelAtPeriodEnd: false, gracePeriodEndsAt: null, createdAt, updatedAt, deletedAt: null,
};
const flagRow = {
  id: 'flag-id', tenantId: 'tenant-id', companyId: 'company-id', featureKey: 'pos.enabled',
  enabled: true, source: 'override', createdAt, updatedAt, deletedAt: null,
};
const webhookRow = {
  id: 'webhook-id', stripeEventId: 'evt-1', eventType: 'invoice.paid', status: 'processed',
  payloadHash: 'hash', errorCode: null, processedAt: updatedAt, createdAt,
};

describe('DrizzleBillingPersistenceClient', () => {
  it('maps every billing read and returns misses safely', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    fake.reads.push(
      [planRow], [planRow], [planRow], [featureRow], [customerRow], [subscriptionRow], [subscriptionRow],
      [flagRow], [flagRow], [webhookRow], [], [], [], [], [],
    );
    fake.rawRows.push(
      [], // movimentos de pagamento da assinatura ativa: nenhum
      [{ tenant_id: 'tenant-id', company_id: 'company-id' }],
      [],
    );

    await expect(client.getPlanByCode('business')).resolves.toMatchObject({ code: 'business', stripeProductId: 'prod-1' });
    await expect(client.getPlanById('plan-id')).resolves.toMatchObject({ id: 'plan-id' });
    await expect(client.listPlans()).resolves.toHaveLength(1);
    await expect(client.listPlanFeatures('plan-id')).resolves.toEqual([expect.objectContaining({ limitValue: 3 })]);
    await expect(client.getCustomerByCompany('tenant-id', 'company-id')).resolves.toMatchObject({ stripeCustomerId: 'cus-1' });
    await expect(client.getActiveSubscription({ tenantId: 'tenant-id', companyId: 'company-id' })).resolves.toMatchObject({ interval: 'monthly' });
    await expect(client.getSubscriptionByStripeId('sub-1')).resolves.toMatchObject({ id: 'subscription-id' });
    await expect(client.hasFeature('tenant-id', 'company-id', 'pos.enabled')).resolves.toBe(true);
    await expect(client.listFeatures('tenant-id', 'company-id')).resolves.toEqual([expect.objectContaining({ source: 'override' })]);
    await expect(client.getWebhookEvent('evt-1')).resolves.toMatchObject({ processedAt: updatedAt.toISOString() });
    await expect(client.getPlanByCode('missing')).resolves.toBeUndefined();
    await expect(client.getCustomerByCompany('tenant-id', 'missing')).resolves.toBeUndefined();
    await expect(client.getActiveSubscription({ tenantId: 'tenant-id', companyId: 'missing' })).resolves.toBeUndefined();
    await expect(client.getSubscriptionByStripeId('missing')).resolves.toBeUndefined();
    await expect(client.getWebhookEvent('missing')).resolves.toBeUndefined();
  });

  it('persists new plans, features, customers, subscriptions, flags and audit records', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    fake.reads.push([], [], []);
    fake.writeRows.push([planRow], [featureRow], [customerRow], [subscriptionRow], [subscriptionRow], [flagRow], [flagRow], [{
      id: 'event-id', tenantId: 'tenant-id', companyId: 'company-id', eventType: 'feature_checked',
      status: 'recorded', reasonCode: null, metadata: {}, createdAt,
    }], [webhookRow]);

    await expect(client.upsertPlan({ ...planRow, code: 'business', createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).resolves.toMatchObject({ id: 'plan-id' });
    await expect(client.upsertPlanFeature({ ...featureRow, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).resolves.toMatchObject({ id: 'plan-feature-id' });
    await expect(client.saveCustomer({ ...customerRow, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).resolves.toMatchObject({ id: 'customer-id' });
    await expect(client.saveSubscription({ ...subscriptionRow, currentPeriodStart: createdAt.toISOString(), currentPeriodEnd: updatedAt.toISOString(), createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).resolves.toMatchObject({ id: 'subscription-id' });
    await expect(client.updateSubscriptionStatus({ tenantId: 'tenant-id', companyId: 'company-id', subscriptionId: 'subscription-id', status: 'canceled' })).resolves.toMatchObject({ status: 'active' });
    await expect(client.enableFeature({ ...flagRow, source: 'override', createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).resolves.toMatchObject({ id: 'flag-id' });
    await expect(client.disableFeature('tenant-id', 'company-id', 'pos.enabled')).resolves.toMatchObject({ id: 'flag-id' });
    await expect(client.recordBillingEvent({ id: 'event-id', tenantId: 'tenant-id', companyId: 'company-id', eventType: 'feature_checked', status: 'recorded', metadata: {}, createdAt: createdAt.toISOString() })).resolves.toMatchObject({ id: 'event-id' });
    await expect(client.recordWebhookEvent({ id: 'webhook-id', stripeEventId: 'evt-1', eventType: 'invoice.paid', status: 'processed', payloadHash: 'hash', processedAt: updatedAt.toISOString(), createdAt: createdAt.toISOString() })).resolves.toMatchObject({ id: 'webhook-id' });
    expect(fake.writes).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'business' }),
      expect.objectContaining({ tenantId: 'tenant-id', companyId: 'company-id' }),
      expect.objectContaining({ status: 'canceled', canceledAt: expect.any(Date) }),
    ]));
  });

  it('updates existing customer, plan feature and feature flag without creating duplicates', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    fake.reads.push([featureRow], [customerRow], [flagRow]);
    fake.writeRows.push([featureRow], [customerRow], [flagRow]);

    await client.upsertPlanFeature({ ...featureRow, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() });
    await client.saveCustomer({ ...customerRow, createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() });
    await client.enableFeature({ ...flagRow, source: 'override', createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() });
    expect(fake.writes).toHaveLength(3);
  });

  it('reports failed writes and empty optional updates explicitly', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    fake.reads.push([]);
    fake.writeRows.push([], [], []);

    await expect(client.upsertPlan({ ...planRow, code: 'business', createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() })).rejects.toThrow('BILLING_WRITE_FAILED');
    await expect(client.updateSubscriptionStatus({ tenantId: 'tenant-id', companyId: 'company-id', subscriptionId: 'missing', status: 'paused' })).resolves.toBeUndefined();
    await expect(client.disableFeature('tenant-id', undefined, 'missing')).resolves.toBeUndefined();
  });

  it('opens database-enforced scopes for tenant and webhook records', async () => {
    const fake = new FakeDrizzleClient();
    const scopes: string[] = [];
    const client = persistence(fake, scopes);
    fake.reads.push([subscriptionRow], [flagRow], [webhookRow]);
    fake.writeRows.push([{
      id: 'event-id', tenantId: 'tenant-id', companyId: 'company-id', eventType: 'feature_checked',
      status: 'processed', reasonCode: null, metadata: {}, createdAt,
    }]);

    await client.getActiveSubscription({ tenantId: 'tenant-id', companyId: 'company-id' });
    await client.listFeatures('tenant-id', 'company-id');
    await client.recordBillingEvent({
      id: 'event-id', tenantId: 'tenant-id', companyId: 'company-id', eventType: 'feature_checked',
      status: 'processed', metadata: {}, createdAt: createdAt.toISOString(),
    });
    await client.getWebhookEvent('evt-1');

    expect(scopes).toEqual([
      'tenant:tenant-id:company-id',
      'tenant:tenant-id:company-id',
      'tenant:tenant-id:company-id',
      'webhook:evt-1',
    ]);
  });

  it('records a permitted unscoped event through the restricted database function', async () => {
    const fake = new FakeDrizzleClient();
    const client = persistence(fake);
    fake.rawRows.push([{ id: 'event-id' }]);
    await expect(client.recordBillingEvent({
      id: 'event-id', tenantId: 'tenant-id', eventType: 'feature_checked',
      status: 'processed', metadata: {}, createdAt: createdAt.toISOString(),
    })).resolves.toMatchObject({ id: 'event-id' });
    expect(fake.rawStatements).toHaveLength(1);
  });

  it('resolves checkout scope before reading a company or public event', async () => {
    const fake = new FakeDrizzleClient();
    const scopes: string[] = [];
    const client = persistence(fake, scopes);
    const companyEvent = {
      id: 'company-event-id', tenantId: 'tenant-id', companyId: 'company-id',
      eventType: 'checkout_session_created', status: 'recorded', reasonCode: null,
      metadata: { checkoutSessionId: 'checkout-company' }, createdAt,
    };
    fake.rawRows.push(
      [{ id: 'company-event-id', tenant_id: 'tenant-id', company_id: 'company-id', event_type: 'checkout_session_created' }],
      [{ id: 'public-event-id', tenant_id: 'public_checkout', company_id: null, event_type: 'public_checkout_session_created' }],
      [{
        id: 'public-event-id', tenant_id: 'public_checkout', company_id: null,
        event_type: 'public_checkout_session_created', status: 'recorded', reason_code: null,
        metadata: { checkoutSessionId: 'checkout-public' }, created_at: createdAt,
      }],
    );
    fake.reads.push([companyEvent]);

    await expect(client.getCheckoutEvent('checkout-company')).resolves.toMatchObject({ id: 'company-event-id' });
    await expect(client.getCheckoutEvent('checkout-public')).resolves.toMatchObject({ id: 'public-event-id' });
    expect(scopes).toEqual(['tenant:tenant-id:company-id']);
    expect(fake.rawStatements).toHaveLength(3);
  });

  it('rejects malformed resolver output before opening tenant scope', async () => {
    const fake = new FakeDrizzleClient();
    const scopes: string[] = [];
    const client = persistence(fake, scopes);
    fake.rawRows.push([{ tenant_id: 'tenant-id', company_id: null }]);
    await expect(client.getSubscriptionByStripeId('sub-bad')).rejects.toThrow('BILLING_SUBSCRIPTION_SCOPE_INVALID');
    expect(scopes).toEqual([]);
  });
});
