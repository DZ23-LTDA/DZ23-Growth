import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { produceRotationProviderReceipt } from '../api/src/security/rotation-verifier/rotation-verifier.receipt-producer.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';
import type { RotationVerifierAdapter } from '../api/src/security/rotation-verifier/rotation-verifier.contracts.js';

const now = new Date();
const record: RotationAttestationRecord = {
  id: '11111111-1111-4111-8111-111111111111', scope: 'core', actorId: '22222222-2222-4222-8222-222222222222',
  secretFingerprintHmac: 'a'.repeat(64), componentManifest: ['JWT_SECRET', 'REDIS_URL'],
  rotatedAt: new Date(now.getTime() - 120_000), attestedAt: new Date(now.getTime() - 60_000), expiresAt: new Date(now.getTime() + 60_000),
  evidenceRef: 'audit://rotation/core', evidenceSha256: 'b'.repeat(64), revocationEvidenceRef: 'audit://revocation/core',
  revocationEvidenceSha256: 'c'.repeat(64), validationState: 'operator_attested', validationEvidenceRef: 'audit://validation/core', validationEvidenceSha256: 'd'.repeat(64),
};
const metadata = { runId: '33333333-3333-4333-8333-333333333333', verifierId: 'oci-instance/dz23-verifier', sourceCommit: 'abcdef1234567', imageDigest: `sha256:${'e'.repeat(64)}`, verifiedAt: now };
const signer = { signingKeyId: 'ocid1.keyversion.oc1.sa-saopaulo-1.example', sign: vi.fn().mockResolvedValue({ signature: Buffer.alloc(72).toString('base64'), signatureAlgorithm: 'ECDSA_SHA_256', signingKeyId: 'ocid1.keyversion.oc1.sa-saopaulo-1.example' }) } as const;

function adapter(id: string, componentKeys: string[], status: 'verified' | 'failed' = 'verified'): RotationVerifierAdapter {
  return {
    id, scope: 'core', componentKeys, providerAccountHash: 'f'.repeat(64),
    verify: vi.fn().mockResolvedValue({ adapterId: id, scope: 'core', status, code: 'CHECK', evidenceHash: createHash('sha256').update(id).digest('hex'), checkedAt: now.toISOString(), durationMs: 1, componentKeys, providerAccountHash: 'f'.repeat(64) }),
  };
}

describe('rotation verifier receipt producer', () => {
  it('requires every manifest component, successful probes and KMS-bound signing', async () => {
    const receipt = await produceRotationProviderReceipt(record, [adapter('core-jwt', ['JWT_SECRET']), adapter('core-redis', ['REDIS_URL'])], signer, metadata);
    expect(receipt).toMatchObject({ attestationId: record.id, scope: 'core', signingKeyId: signer.signingKeyId, signatureAlgorithm: 'ECDSA_SHA_256' });
    expect(receipt.components).toHaveLength(2);
    expect(signer.sign).toHaveBeenCalledOnce();
  });

  it('fails closed before signing on missing coverage or provider failure', async () => {
    await expect(produceRotationProviderReceipt(record, [adapter('core-jwt', ['JWT_SECRET'])], signer, metadata)).rejects.toThrow('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
    await expect(produceRotationProviderReceipt(record, [adapter('core-jwt', ['JWT_SECRET']), adapter('core-redis', ['REDIS_URL'], 'failed')], signer, metadata)).rejects.toThrow('ROTATION_VERIFIER_PROVIDER_CHECK_FAILED');
  });
});
