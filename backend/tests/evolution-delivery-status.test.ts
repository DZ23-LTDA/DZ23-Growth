import { describe, expect, it } from 'vitest';

import { normalizeEvolutionDeliveryStatus } from '../api/src/routes/sofia/public-sofia.handlers.js';

describe('Evolution delivery status normalization', () => {
  it.each([
    ['PENDING', 'queued'],
    ['SERVER_ACK', 'sent'],
    ['DELIVERY_ACK', 'delivered'],
    ['READ', 'read'],
    ['ERROR', 'failed'],
  ] as const)('maps provider status %s to canonical status %s', (raw, expected) => {
    expect(normalizeEvolutionDeliveryStatus('messages.update', { update: { status: raw } }, {})).toBe(expected);
  });

  it.each([
    [1, 'failed'],
    [2, 'queued'],
    [3, 'sent'],
    [4, 'delivered'],
    [5, 'read'],
    [6, 'read'],
  ] as const)('maps numeric provider status %s to canonical status %s', (raw, expected) => {
    expect(normalizeEvolutionDeliveryStatus('messages.update', { update: { status: raw } }, {})).toBe(expected);
  });

  it('does not interpret message-upsert events as delivery updates', () => {
    expect(normalizeEvolutionDeliveryStatus('messages.upsert', { update: { status: 'READ' } }, {})).toBeUndefined();
    expect(normalizeEvolutionDeliveryStatus('messages.update', { key: { id: 'provider-id' } }, {})).toBeUndefined();
  });
});
