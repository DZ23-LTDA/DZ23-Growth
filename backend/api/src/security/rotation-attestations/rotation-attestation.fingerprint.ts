import { createHmac, timingSafeEqual } from 'node:crypto';

import type { RotationAttestationScope } from './rotation-attestation.types.js';

export function rotationScopeFingerprintHmac(
  hmacKey: string,
  scope: RotationAttestationScope,
  envKeys: readonly string[],
  env: NodeJS.ProcessEnv,
): string {
  if (hmacKey.length < 32) throw new Error('ROTATION_ATTESTATION_HMAC_KEY_TOO_SHORT');
  const canonical = [...envKeys].sort().map((key) => [key, env[key] ?? null]);
  return createHmac('sha256', hmacKey)
    .update(`secret-scope:v1:${scope}:`, 'utf8')
    .update(JSON.stringify(canonical), 'utf8')
    .digest('hex');
}

export function rotationFingerprintMatches(expectedHmac: string, actualHmac: string): boolean {
  if (!/^[0-9a-f]{64}$/u.test(expectedHmac) || !/^[0-9a-f]{64}$/u.test(actualHmac)) return false;
  const expected = Buffer.from(expectedHmac, 'hex');
  const actual = Buffer.from(actualHmac, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
