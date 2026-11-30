import { describe, expect, it } from 'vitest';

import { buildWebhookEventsQuery, readEvidenceScope } from '../scripts/go-live-provider-evidence.queries.js';

describe('go-live provider evidence queries', () => {
  it('links Stripe webhook events to the Checkout Session through the recorded billing event metadata', () => {
    const query = buildWebhookEventsQuery({ sinceMinutes: 30, checkoutSessionId: 'cs_test_abc' });

    expect(query.params).toEqual([30, 'cs_test_abc']);
    expect(query.text).toContain("metadata ->> 'checkoutSessionId' = $2");
    expect(query.text).toContain("metadata ->> 'stripeEventId'");
    expect(query.text).toContain('FROM billing_events');
    // O filtro antigo procurava o id da sessão dentro do id do evento (evt_...) e nunca casava.
    expect(query.text).not.toMatch(/ILIKE/u);
    expect(query.params).not.toContain('%cs_test_abc%');
  });

  it('keeps only the time window when no Checkout Session id is given', () => {
    const query = buildWebhookEventsQuery({ sinceMinutes: 15 });

    expect(query.params).toEqual([15]);
    expect(query.text).not.toContain('billing_events');
  });

  it.each(['all', 'billing', 'whatsapp'] as const)('accepts the known scope %s', (scope) => {
    expect(readEvidenceScope(scope)).toBe(scope);
  });

  it('defaults to all when no scope is given', () => {
    expect(readEvidenceScope(undefined)).toBe('all');
    expect(readEvidenceScope('  ')).toBe('all');
  });

  it.each(['bil--ing', 'Billing', 'whats', 'everything'])('refuses the unknown scope %j instead of widening it to all', (scope) => {
    expect(() => readEvidenceScope(scope)).toThrow(expect.objectContaining({ code: 'EVIDENCE_SCOPE_INVALID' }));
  });
});
