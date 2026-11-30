import { describe, expect, it } from 'vitest';

import { rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { assertStripeRotationAttestationBinding } from '../scripts/rotation-verifier-stripe-run.js';
import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

describe('Stripe rotation runner', () => {
  it('binds the run to every configured Stripe credential and rejects partial manifests', () => {
    const env = {
      STRIPE_SECRET_KEY: 'sk_live_rotation_verifier_test_1234567890', STRIPE_WEBHOOK_SECRET: 'whsec_rotation_test_value',
      SECRET_ROTATION_FINGERPRINT_KEY: 'fingerprint-hmac-key-at-least-32-chars',
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'stripe')!;
    const record = {
      id: '11111111-1111-4111-8111-111111111111', scope: 'stripe', actorId: '22222222-2222-4222-8222-222222222222',
      secretFingerprintHmac: rotationScopeFingerprintHmac(env.SECRET_ROTATION_FINGERPRINT_KEY, 'stripe', rule.envKeys, env),
      componentManifest: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'], rotatedAt: new Date(), attestedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
      evidenceRef: 'audit://evidence', evidenceSha256: 'a'.repeat(64), revocationEvidenceRef: 'audit://revocation', revocationEvidenceSha256: 'b'.repeat(64),
      validationState: 'operator_attested', validationEvidenceRef: 'audit://validation', validationEvidenceSha256: 'c'.repeat(64),
    } satisfies RotationAttestationRecord;
    expect(() => assertStripeRotationAttestationBinding(record, env)).not.toThrow();
    expect(() => assertStripeRotationAttestationBinding({ ...record, componentManifest: ['STRIPE_SECRET_KEY'] }, env))
      .toThrow('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
    expect(() => assertStripeRotationAttestationBinding(record, { ...env, STRIPE_WEBHOOK_SECRET: 'changed' }))
      .toThrow('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  });
});
