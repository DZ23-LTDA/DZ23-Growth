import { describe, expect, it, vi } from 'vitest';

import {
  BillingUnavailableError,
  DrizzleBillingRepository,
  type BillingPersistenceClient,
} from '../api/src/billing/repositories/billing.persistence.js';
import type {
  BillingCustomer,
  BillingPlan,
  BillingSubscription,
  FeatureFlag,
  PlanFeature,
} from '../api/src/billing/billing.types.js';
import type { BillingEventRecord, WebhookEventRecord } from '../api/src/billing/repositories/billing.repository.js';

const timestamp = '2026-07-29T10:00:00.000Z';
const plan: BillingPlan = { id: 'plan-id', code: 'professional', name: 'Professional', status: 'active', limits: {}, permissions: [], createdAt: timestamp, updatedAt: timestamp };
const feature: PlanFeature = { id: 'plan-feature-id', planId: plan.id, featureKey: 'crm', enabled: true, createdAt: timestamp, updatedAt: timestamp };
const customer: BillingCustomer = { id: 'customer-id', tenantId: 'tenant-id', companyId: 'company-id', status: 'active', metadata: {}, createdAt: timestamp, updatedAt: timestamp };
const subscription: BillingSubscription = { id: 'subscription-id', tenantId: 'tenant-id', companyId: 'company-id', billingCustomerId: customer.id, planId: plan.id, status: 'active', interval: 'monthly', cancelAtPeriodEnd: false, createdAt: timestamp, updatedAt: timestamp };
const flag: FeatureFlag = { id: 'flag-id', tenantId: 'tenant-id', companyId: 'company-id', featureKey: 'crm', enabled: true, source: 'plan', createdAt: timestamp, updatedAt: timestamp };
const billingEvent: BillingEventRecord = { id: 'event-id', tenantId: 'tenant-id', companyId: 'company-id', eventType: 'license_validated', status: 'processed', metadata: {}, createdAt: timestamp };
const webhookEvent: WebhookEventRecord = { id: 'webhook-id', stripeEventId: 'stripe-event-id', eventType: 'checkout.session.completed', status: 'processed', payloadHash: 'payload-hash', processedAt: timestamp, createdAt: timestamp };

function persistence(overrides: Partial<BillingPersistenceClient> = {}): BillingPersistenceClient {
  return {
    getPlanById: vi.fn(async () => plan), getPlanByCode: vi.fn(async () => plan), listPlans: vi.fn(async () => [plan]),
    upsertPlan: vi.fn(async () => plan), listPlanFeatures: vi.fn(async () => [feature]), upsertPlanFeature: vi.fn(async () => feature),
    getCustomerByCompany: vi.fn(async () => customer), saveCustomer: vi.fn(async () => customer),
    getActiveSubscription: vi.fn(async () => subscription), getSubscriptionByStripeId: vi.fn(async () => subscription),
    saveSubscription: vi.fn(async () => subscription), updateSubscriptionStatus: vi.fn(async () => subscription),
    enableFeature: vi.fn(async () => flag), disableFeature: vi.fn(async () => flag), hasFeature: vi.fn(async () => true),
    listFeatures: vi.fn(async () => [flag]), recordBillingEvent: vi.fn(async () => billingEvent),
    getWebhookEvent: vi.fn(async () => webhookEvent), recordWebhookEvent: vi.fn(async () => webhookEvent),
    ...overrides,
  };
}

describe('DrizzleBillingRepository', () => {
  it('delegates the complete billing contract without changing tenant scope', async () => {
    const client = persistence();
    const repository = new DrizzleBillingRepository(client);
    const license = { tenantId: 'tenant-id', companyId: 'company-id' };

    await expect(repository.getPlanById(plan.id)).resolves.toEqual(plan);
    await expect(repository.getPlanByCode(plan.code)).resolves.toEqual(plan);
    await expect(repository.listPlans()).resolves.toEqual([plan]);
    await expect(repository.upsertPlan(plan)).resolves.toEqual(plan);
    await expect(repository.listPlanFeatures(plan.id)).resolves.toEqual([feature]);
    await expect(repository.upsertPlanFeature(feature)).resolves.toEqual(feature);
    await expect(repository.getCustomerByCompany('tenant-id', 'company-id')).resolves.toEqual(customer);
    await expect(repository.saveCustomer(customer)).resolves.toEqual(customer);
    await expect(repository.getActiveSubscription(license)).resolves.toEqual(subscription);
    await expect(repository.getSubscriptionByStripeId('stripe-subscription-id')).resolves.toEqual(subscription);
    await expect(repository.saveSubscription(subscription)).resolves.toEqual(subscription);
    await expect(repository.updateSubscriptionStatus({ ...license, subscriptionId: subscription.id, status: 'canceled' })).resolves.toEqual(subscription);
    await expect(repository.enableFeature(flag)).resolves.toEqual(flag);
    await expect(repository.disableFeature('tenant-id', 'company-id', 'crm')).resolves.toEqual(flag);
    await expect(repository.hasFeature('tenant-id', 'company-id', 'crm')).resolves.toBe(true);
    await expect(repository.listFeatures('tenant-id', 'company-id')).resolves.toEqual([flag]);
    await expect(repository.recordBillingEvent(billingEvent)).resolves.toEqual(billingEvent);
    await expect(repository.getWebhookEvent('stripe-event-id')).resolves.toEqual(webhookEvent);
    await expect(repository.recordWebhookEvent(webhookEvent)).resolves.toEqual(webhookEvent);
    expect(client.getCustomerByCompany).toHaveBeenCalledWith('tenant-id', 'company-id');
    expect(client.disableFeature).toHaveBeenCalledWith('tenant-id', 'company-id', 'crm');
  });

  it('preserves availability errors and sanitizes unknown persistence failures', async () => {
    const unavailable = new BillingUnavailableError('database offline');
    const preserved = new DrizzleBillingRepository(persistence({ getPlanById: vi.fn(async () => { throw unavailable; }) }));
    await expect(preserved.getPlanById('plan-id')).rejects.toBe(unavailable);

    const sanitized = new DrizzleBillingRepository(persistence({ recordWebhookEvent: vi.fn(async () => { throw new Error('sensitive database detail'); }) }));
    await expect(sanitized.recordWebhookEvent(webhookEvent)).rejects.toMatchObject({
      name: 'BillingUnavailableError', code: 'BILLING_UNAVAILABLE', statusCode: 503,
      message: 'Não foi possível ler os dados da assinatura agora. Tente de novo em instantes.',
    });
  });

  it('applies the sanitized availability boundary to every delegated operation', async () => {
    const failingClient = new Proxy({}, {
      get: () => vi.fn(async () => { throw new Error('sensitive database detail'); }),
    }) as BillingPersistenceClient;
    const repository = new DrizzleBillingRepository(failingClient);
    const license = { tenantId: 'tenant-id', companyId: 'company-id' };
    const operations: Array<() => Promise<unknown>> = [
      () => repository.getPlanById(plan.id), () => repository.getPlanByCode(plan.code), () => repository.listPlans(),
      () => repository.upsertPlan(plan), () => repository.listPlanFeatures(plan.id), () => repository.upsertPlanFeature(feature),
      () => repository.getCustomerByCompany('tenant-id', 'company-id'), () => repository.saveCustomer(customer),
      () => repository.getActiveSubscription(license), () => repository.getSubscriptionByStripeId('stripe-subscription-id'),
      () => repository.saveSubscription(subscription),
      () => repository.updateSubscriptionStatus({ ...license, subscriptionId: subscription.id, status: 'canceled' }),
      () => repository.enableFeature(flag), () => repository.disableFeature('tenant-id', 'company-id', 'crm'),
      () => repository.hasFeature('tenant-id', 'company-id', 'crm'), () => repository.listFeatures('tenant-id', 'company-id'),
      () => repository.recordBillingEvent(billingEvent), () => repository.getWebhookEvent('stripe-event-id'),
      () => repository.recordWebhookEvent(webhookEvent),
    ];

    for (const operation of operations) {
      await expect(operation()).rejects.toBeInstanceOf(BillingUnavailableError);
    }
  });
});
