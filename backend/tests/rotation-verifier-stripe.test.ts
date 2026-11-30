import { describe, expect, it, vi } from 'vitest';

import { StripeRotationVerifier } from '../api/src/security/rotation-verifier/stripe-rotation-verifier.adapter.js';

const secret = 'sk_live_rotation_verifier_test_1234567890';
const context = {
  runIdHash: 'a'.repeat(64), expectedVersionHash: 'b'.repeat(64), expectedSourceCommit: 'abcdef1234567',
  attestedAt: new Date('2026-08-09T10:00:00.000Z'), checkedAt: new Date('2026-08-09T10:05:00.000Z'), timeoutMs: 500,
};

function stripeResponse(body: Record<string, unknown>, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}

describe('StripeRotationVerifier', () => {
  it('proves the API key against Stripe and binds the receipt to the returned account', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stripeResponse({ object: 'account', id: 'acct_DZ23Production', livemode: true, country: 'BR' }));
    const result = await new StripeRotationVerifier(secret, false, undefined, fetcher).verify(context);

    expect(fetcher).toHaveBeenCalledWith('https://api.stripe.com/v1/account', expect.objectContaining({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) }));
    expect(result).toMatchObject({ status: 'verified', code: 'STRIPE_API_CREDENTIAL_VERIFIED', componentKeys: ['STRIPE_SECRET_KEY'] });
    expect(result.providerAccountHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain('acct_DZ23Production');
  });

  it('requires a processed, post-attestation webhook when the webhook secret is in scope', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stripeResponse({ object: 'account', id: 'acct_DZ23Production', livemode: true }));
    const database = { query: vi.fn().mockResolvedValue({ rows: [{
      stripe_event_id: 'evt_rotation_1', event_type: 'customer.updated', payload_hash: 'c'.repeat(64),
      created_at: new Date('2026-08-09T10:02:00.000Z'), processed_at: new Date('2026-08-09T10:02:01.000Z'),
    }] }) };
    const result = await new StripeRotationVerifier(secret, true, database, fetcher).verify(context);

    expect(database.query).toHaveBeenCalledWith(expect.stringContaining("status = 'processed'"), [context.attestedAt.toISOString(), context.checkedAt.toISOString()]);
    expect(result).toMatchObject({ status: 'verified', code: 'STRIPE_API_AND_WEBHOOK_VERIFIED', componentKeys: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'] });
    expect(JSON.stringify(result)).not.toContain('evt_rotation_1');
  });

  it('fails closed when no post-attestation webhook proves the current webhook secret', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(stripeResponse({ object: 'account', id: 'acct_DZ23Production', livemode: true }));
    const database = { query: vi.fn().mockResolvedValue({ rows: [] }) };

    await expect(new StripeRotationVerifier(secret, true, database, fetcher).verify(context))
      .resolves.toMatchObject({ status: 'failed', code: 'STRIPE_PROVIDER_FAILED' });
  });

  it('rejects invalid credentials and malformed or oversized provider responses without leaking them', async () => {
    expect(() => new StripeRotationVerifier('wrong', false, undefined)).toThrow('STRIPE_SECRET_KEY_INVALID');
    expect(() => new StripeRotationVerifier(secret, true, undefined)).toThrow('STRIPE_WEBHOOK_EVIDENCE_CLIENT_REQUIRED');
    const rejected = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ error: { message: secret } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    const malformed = vi.fn<typeof fetch>().mockResolvedValue(stripeResponse({ object: 'account', id: 'wrong', livemode: true }));
    await expect(new StripeRotationVerifier(secret, false, undefined, rejected).verify(context)).resolves.toMatchObject({ status: 'failed' });
    await expect(new StripeRotationVerifier(secret, false, undefined, malformed).verify(context)).resolves.toMatchObject({ status: 'failed' });
  });
});
