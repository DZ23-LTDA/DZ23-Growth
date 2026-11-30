import { describe, expect, it } from 'vitest';

import { stripeProviderEnvironment } from '../api/src/billing/provider-environment.js';

describe('billing provider environment', () => {
  it('classifies Stripe key prefixes without exposing or accepting ambiguous credentials', () => {
    expect(stripeProviderEnvironment('sk_test_example')).toBe('test');
    expect(stripeProviderEnvironment('rk_test_example')).toBe('test');
    expect(stripeProviderEnvironment('sk_live_example')).toBe('live');
    expect(stripeProviderEnvironment('rk_live_example')).toBe('live');
    expect(stripeProviderEnvironment('placeholder-stripe-secret-key')).toBe('unknown');
    expect(stripeProviderEnvironment(undefined)).toBe('unknown');
  });
});
