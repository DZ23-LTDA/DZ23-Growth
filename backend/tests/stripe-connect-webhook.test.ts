import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  InMemoryBillingRepository,
  StripeConnectWebhookError,
  StripeConnectWebhookService,
} from '../api/src/billing/index.js';

const secret = 'whsec_connect_test';

function signed(body: string): string {
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`)
    .digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

function event(id = 'evt_connect_1', type = 'account.updated'): string {
  return JSON.stringify({
    id,
    type,
    account: 'acct_test_1',
    data: { object: { id: 'acct_test_1' } },
  });
}

describe('StripeConnectWebhookService', () => {
  it('verifies and records a Connect event in a separate idempotency namespace', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeConnectWebhookService(repository, secret);

    const result = await service.process({ rawBody: event(), signatureHeader: signed(event()) });

    expect(result).toMatchObject({
      processed: true,
      duplicate: false,
      eventId: 'evt_connect_1',
      eventType: 'account.updated',
      connectedAccountId: 'acct_test_1',
      reasonCode: 'STRIPE_CONNECT_EVENT_ACCEPTED',
    });
    await expect(repository.getWebhookEvent('stripe_connect:evt_connect_1')).resolves.toMatchObject({
      status: 'processed',
      eventType: 'account.updated',
    });
  });

  it('returns a duplicate without applying the event twice', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeConnectWebhookService(repository, secret);
    const body = event('evt_connect_duplicate', 'payout.paid');
    const signatureHeader = signed(body);

    await service.process({ rawBody: body, signatureHeader });
    const result = await service.process({ rawBody: body, signatureHeader });

    expect(result).toMatchObject({
      processed: true,
      duplicate: true,
      status: 'duplicate',
      reasonCode: 'STRIPE_CONNECT_EVENT_ALREADY_RECEIVED',
    });
  });

  it('rejects missing or invalid signatures before parsing or persistence', async () => {
    const repository = new InMemoryBillingRepository();
    const service = new StripeConnectWebhookService(repository, secret);

    await expect(service.process({ rawBody: event(), signatureHeader: undefined }))
      .rejects.toBeInstanceOf(StripeConnectWebhookError);
    await expect(repository.getWebhookEvent('stripe_connect:evt_connect_1')).resolves.toBeUndefined();
  });
});
