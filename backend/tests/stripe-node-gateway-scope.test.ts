import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BillingRepository } from '../api/src/billing/repositories/index.js';

const stripeMocks = vi.hoisted(() => ({ subscriptionsUpdate: vi.fn() }));

vi.mock('stripe', () => ({
  default: vi.fn(function StripeMock() {
    return {
      checkout: { sessions: { create: vi.fn() } },
      billingPortal: { sessions: { create: vi.fn() } },
      subscriptions: { update: stripeMocks.subscriptionsUpdate },
    };
  }),
}));

/** D6b item 1 — o checkout público grava tenant e empresa de volta na assinatura Stripe. */
describe('StripeNodeBillingGateway.tagSubscriptionScope', () => {
  beforeEach(() => stripeMocks.subscriptionsUpdate.mockReset());

  it('grava tenantId e companyId no metadata da assinatura, com chave de idempotência', async () => {
    const { StripeNodeBillingGateway } = await import('../api/src/billing/stripe-node.gateway.js');
    stripeMocks.subscriptionsUpdate.mockResolvedValue({ id: 'sub_1' });
    const gateway = new StripeNodeBillingGateway({ secretKey: 'sk_test_x', repository: {} as BillingRepository });

    await gateway.tagSubscriptionScope({ stripeSubscriptionId: 'sub_1', tenantId: 'tenant-a', companyId: 'company-a' });

    expect(stripeMocks.subscriptionsUpdate).toHaveBeenCalledWith(
      'sub_1',
      { metadata: { tenantId: 'tenant-a', companyId: 'company-a' } },
      { idempotencyKey: 'dz23-subscription-scope:sub_1:tenant-a:company-a' },
    );
  });
});
