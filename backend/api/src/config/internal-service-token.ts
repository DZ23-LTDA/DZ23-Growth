const unsafeTokenFragments = /(?:placeholder|example|dummy|fake|test-only|not-a-real|future|xxx)/iu;

export const defaultInternalServiceToken = 'placeholder-internal-service-token-at-least-32-chars';

export function isUnsafeInternalServiceToken(value: string): boolean {
  const normalized = value.trim();
  return normalized.length < 32 || unsafeTokenFragments.test(normalized);
}
