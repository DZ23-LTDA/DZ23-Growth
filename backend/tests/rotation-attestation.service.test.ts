import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import { rotationFingerprintMatches } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { RotationAttestationService } from '../api/src/security/rotation-attestations/rotation-attestation.service.js';

import type { RotationAttestationRecord, RotationAttestationRepository } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

const now = new Date('2026-08-03T12:00:00.000Z');
const hmacKey = 'rotation-attestation-hmac-key-at-least-32-bytes';
const actorId = '11111111-1111-4111-8111-111111111111';
const rules = [{ scope: 'meta-whatsapp' as const, envKeys: ['META_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN'] }];
const env = { META_APP_SECRET: 'server-only-app-secret', WHATSAPP_ACCESS_TOKEN: 'server-only-token' };
const input = {
  rotatedAt: '2026-08-01T10:00:00.000Z', expiresAt: '2026-10-01T12:00:00.000Z',
  evidenceRef: 'audit://rotation/meta-2026-08', evidenceSha256: 'a'.repeat(64),
  revocationEvidenceRef: 'audit://revocation/meta-2026-08', revocationEvidenceSha256: 'b'.repeat(64),
  validationState: 'operator_attested' as const,
  validationEvidenceRef: 'audit://validation/meta-2026-08', validationEvidenceSha256: 'c'.repeat(64),
};
const verifierKeyring = JSON.stringify({ 'oci-kms/rotation-verifier': 'test-public-key-material-at-least-32-bytes' });

class MemoryRepository implements RotationAttestationRepository {
  records: RotationAttestationRecord[] = [];
  async insert(record: RotationAttestationRecord) { this.records.push(record); }
  async findLatest(scope: RotationAttestationRecord['scope']) { return this.records.filter((record) => record.scope === scope).at(-1); }
}

function providerVerification(verifiedAt: Date) {
  return {
    id: '22222222-2222-4222-8222-222222222222', verifierId: 'oci-workload/dz23-rotation-verifier',
    verificationMethod: 'provider_api' as const, providerEventSha256: 'd'.repeat(64), receiptSha256: 'e'.repeat(64),
    receiptSignature: Buffer.from('signed-receipt').toString('base64'), signatureAlgorithm: 'ECDSA_SHA_256' as const,
    signingKeyId: 'oci-kms/rotation-verifier',
    runId: '33333333-3333-4333-8333-333333333333', sourceCommit: 'abcdef1234567', imageDigest: `sha256:${'f'.repeat(64)}`,
    verifiedAt,
    components: ['META_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN'].map((componentKey, index) => ({
      componentKey, providerAccountHash: String(index + 1).repeat(64), evidenceSha256: String(index + 3).repeat(64), outcome: 'verified' as const,
    })),
  };
}

describe('RotationAttestationService', () => {
  it('fingerprints the live runtime only on the server and returns a sanitized status', async () => {
    const repository = new MemoryRepository();
    const service = new RotationAttestationService(repository, hmacKey, rules, env, () => now);
    const status = await service.attest('meta-whatsapp', actorId, input);
    const stored = repository.records[0]!;
    expect(stored.secretFingerprintHmac).toMatch(/^[0-9a-f]{64}$/u);
    expect(status).toMatchObject({ scope: 'meta-whatsapp', status: 'operator_attested', actorId, evidenceRef: input.evidenceRef });
    const output = JSON.stringify({ status, stored: { ...stored, secretFingerprintHmac: undefined } });
    expect(output).not.toContain(env.META_APP_SECRET);
    expect(output).not.toContain(env.WHATSAPP_ACCESS_TOKEN);
    expect(JSON.stringify(status)).not.toContain(stored.secretFingerprintHmac);
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'operator_attested' });
  });

  it('detects runtime version changes and expiration without exposing fingerprints', async () => {
    const repository = new MemoryRepository();
    const service = new RotationAttestationService(repository, hmacKey, rules, env, () => now, verifierKeyring, () => true);
    await service.attest('meta-whatsapp', actorId, input);
    repository.records[0]!.providerVerification = providerVerification(new Date('2026-08-03T12:00:00.000Z'));
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'provider_verified' });
    const changed = new RotationAttestationService(repository, hmacKey, rules, { ...env, META_APP_SECRET: 'rotated-again' }, () => now, verifierKeyring, () => true);
    await expect(changed.status('meta-whatsapp')).resolves.toMatchObject({ status: 'version_changed' });
    const expired = new RotationAttestationService(repository, hmacKey, rules, env, () => new Date('2026-10-01T12:00:00.001Z'));
    await expect(expired.status('meta-whatsapp')).resolves.toMatchObject({ status: 'expired' });
  });

  it('rejects provider verification timestamps outside the attestation validity window', async () => {
    const repository = new MemoryRepository();
    const service = new RotationAttestationService(repository, hmacKey, rules, env, () => now, verifierKeyring, () => true);
    await service.attest('meta-whatsapp', actorId, input);
    repository.records[0]!.providerVerification = providerVerification(new Date('2026-08-03T12:00:00.001Z'));
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'operator_attested' });
    repository.records[0]!.providerVerification = providerVerification(new Date('2026-08-03T12:00:00.000Z'));
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'provider_verified' });
    repository.records[0]!.providerVerification = providerVerification(new Date('2026-07-31T23:59:59.999Z'));
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'operator_attested' });
  });

  it('requires an authentic receipt and exact active-component coverage', async () => {
    const repository = new MemoryRepository();
    const service = new RotationAttestationService(repository, hmacKey, rules, env, () => now, verifierKeyring, () => true);
    await service.attest('meta-whatsapp', actorId, input);
    repository.records[0]!.providerVerification = providerVerification(now);
    repository.records[0]!.providerVerification!.components.pop();
    await expect(service.status('meta-whatsapp')).resolves.toMatchObject({ status: 'operator_attested' });
    repository.records[0]!.providerVerification = providerVerification(now);
    const invalidSignature = new RotationAttestationService(repository, hmacKey, rules, env, () => now, verifierKeyring, () => false);
    await expect(invalidSignature.status('meta-whatsapp')).resolves.toMatchObject({ status: 'operator_attested' });
  });

  it('rejects all, unsafe references, duplicate evidence and invalid timelines', async () => {
    const service = new RotationAttestationService(new MemoryRepository(), hmacKey, rules, env, () => now);
    await expect(service.attest('all', actorId, input)).rejects.toThrow('ROTATION_ATTESTATION_SCOPE_ALL_FORBIDDEN');
    await expect(service.attest('meta-whatsapp', actorId, { ...input, evidenceRef: 'https://user:placeholder@example.com/proof' })).rejects.toThrow();
    await expect(service.attest('meta-whatsapp', actorId, { ...input, revocationEvidenceSha256: input.evidenceSha256 })).rejects.toThrow('ROTATION_ATTESTATION_EVIDENCE_MUST_BE_DISTINCT');
    await expect(service.attest('meta-whatsapp', actorId, { ...input, expiresAt: '2026-11-03T12:00:00.000Z' })).rejects.toThrow('ROTATION_ATTESTATION_VALIDITY_INVALID');
    await expect(service.attest('meta-whatsapp', actorId, { ...input, rotatedAt: '2026-04-01T00:00:00.000Z' })).rejects.toThrow('ROTATION_ATTESTATION_ROTATION_TOO_OLD');
    await expect(service.attest('meta-whatsapp', actorId, { ...input, rotatedAt: '2026-08-04T00:00:00.000Z' })).rejects.toThrow('ROTATION_ATTESTATION_FUTURE_EVIDENCE');
    await expect(service.attest('meta-whatsapp', actorId, { ...input, validationState: 'provider_verified' })).rejects.toThrow();
    const unconfigured = new RotationAttestationService(new MemoryRepository(), hmacKey, rules, {}, () => now);
    await expect(unconfigured.attest('meta-whatsapp', actorId, input)).rejects.toThrow('ROTATION_ATTESTATION_SCOPE_NOT_CONFIGURED');
  });

  it('uses timing-safe comparison and rejects malformed digests', async () => {
    const source = await readFile(new URL('../api/src/security/rotation-attestations/rotation-attestation.fingerprint.ts', import.meta.url), 'utf8');
    expect(source).toContain('timingSafeEqual(expected, actual)');
    expect(rotationFingerprintMatches('invalid', 'invalid')).toBe(false);
    expect(rotationFingerprintMatches('a'.repeat(64), 'a'.repeat(64))).toBe(true);
    expect(rotationFingerprintMatches('a'.repeat(64), 'b'.repeat(64))).toBe(false);
  });
});
