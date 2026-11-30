import { createECDH } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';
import { WebPushRotationVerifier } from '../api/src/security/rotation-verifier/web-push-rotation-verifier.adapter.js';
import { rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { assertWebPushRotationAttestationBinding } from '../scripts/rotation-verifier-web-push-run.js';
import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

const context = {
  runIdHash: 'a'.repeat(64),
  expectedVersionHash: 'b'.repeat(64),
  expectedSourceCommit: 'abcdef1234567',
  attestedAt: new Date('2026-08-04T11:59:00.000Z'),
  checkedAt: new Date('2026-08-04T12:00:00.000Z'),
  timeoutMs: 500,
};

function generateVapidKeyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey(undefined, 'uncompressed').toString('base64url'),
    // P-256 private keys are 32 bytes, but getPrivateKey() strips leading zero
    // bytes, so ~1/256 of the generated keys are 31 bytes and the adapter
    // (which requires exactly 32) rejects them. Pad to the canonical length.
    privateKey: Buffer.concat([
      Buffer.alloc(32 - ecdh.getPrivateKey().length),
      ecdh.getPrivateKey(),
    ]).toString('base64url'),
  };
}

describe('WebPushRotationVerifier', () => {
  it('binds execution to the exact deployed private key and manifest', () => {
    const keys = generateVapidKeyPair();
    const env = {
      VAPID_PRIVATE_KEY: keys.privateKey,
      SECRET_ROTATION_FINGERPRINT_KEY: 'fingerprint-hmac-key-at-least-32-chars',
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'web-push')!;
    const record = {
      id: '11111111-1111-4111-8111-111111111111', scope: 'web-push', actorId: '22222222-2222-4222-8222-222222222222',
      secretFingerprintHmac: rotationScopeFingerprintHmac(env.SECRET_ROTATION_FINGERPRINT_KEY, 'web-push', rule.envKeys, env),
      componentManifest: ['VAPID_PRIVATE_KEY'], rotatedAt: new Date(), attestedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
      evidenceRef: 'audit://evidence', evidenceSha256: 'a'.repeat(64), revocationEvidenceRef: 'audit://revocation', revocationEvidenceSha256: 'b'.repeat(64),
      validationState: 'operator_attested', validationEvidenceRef: 'audit://validation', validationEvidenceSha256: 'c'.repeat(64),
    } satisfies RotationAttestationRecord;

    expect(() => assertWebPushRotationAttestationBinding(record, env)).not.toThrow();
    expect(() => assertWebPushRotationAttestationBinding(record, { ...env, VAPID_PRIVATE_KEY: generateVapidKeyPair().privateKey }))
      .toThrow('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
    expect(() => assertWebPushRotationAttestationBinding({ ...record, componentManifest: [] }, env))
      .toThrow('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
  });

  it('proves that the configured VAPID public and private keys form the same P-256 pair', async () => {
    const keys = generateVapidKeyPair();
    const verifier = new WebPushRotationVerifier(keys.publicKey, keys.privateKey);

    await expect(verifier.verify(context)).resolves.toMatchObject({
      adapterId: 'web-push-runtime',
      scope: 'web-push',
      status: 'verified',
      code: 'WEB_PUSH_KEYPAIR_VERIFIED',
      componentKeys: ['VAPID_PRIVATE_KEY'],
    });
  });

  it('registers as the executable adapter required by the web-push scope', () => {
    const keys = generateVapidKeyPair();
    const verifier = new WebPushRotationVerifier(keys.publicKey, keys.privateKey);
    const registry = new RotationVerifierRegistry();
    registry.register(verifier);

    expect(registry.resolve('web-push')).toEqual([verifier]);
  });

  it('fails closed when the public key belongs to another private key without exposing either key', async () => {
    const keys = generateVapidKeyPair();
    const otherKeys = generateVapidKeyPair();
    const result = await new WebPushRotationVerifier(otherKeys.publicKey, keys.privateKey).verify(context);

    expect(result).toMatchObject({ status: 'failed', code: 'WEB_PUSH_RUNTIME_FAILED' });
    expect(JSON.stringify(result)).not.toContain(keys.privateKey);
    expect(JSON.stringify(result)).not.toContain(otherKeys.publicKey);
  });

  it('rejects malformed, padded, compressed, or incorrectly sized VAPID keys before verification', () => {
    const keys = generateVapidKeyPair();
    expect(() => new WebPushRotationVerifier(`${keys.publicKey}=`, keys.privateKey)).toThrow('WEB_PUSH_PUBLIC_KEY_INVALID');
    expect(() => new WebPushRotationVerifier(Buffer.alloc(33, 2).toString('base64url'), keys.privateKey)).toThrow('WEB_PUSH_PUBLIC_KEY_INVALID');
    expect(() => new WebPushRotationVerifier(keys.publicKey, 'not/a/base64url/key')).toThrow('WEB_PUSH_PRIVATE_KEY_INVALID');
    expect(() => new WebPushRotationVerifier(keys.publicKey, Buffer.alloc(31).toString('base64url'))).toThrow('WEB_PUSH_PRIVATE_KEY_INVALID');
  });
});
