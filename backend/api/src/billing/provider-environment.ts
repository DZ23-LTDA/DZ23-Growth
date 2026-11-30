export type BillingProviderEnvironment = 'test' | 'live' | 'unknown';

export function stripeProviderEnvironment(secretKey: string | undefined): BillingProviderEnvironment {
  const normalized = secretKey?.trim() ?? '';
  if (/^(?:sk|rk)_test_/u.test(normalized)) return 'test';
  if (/^(?:sk|rk)_live_/u.test(normalized)) return 'live';
  return 'unknown';
}
