import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { canonicalReceipt } from '../api/src/security/rotation-attestations/rotation-attestation.receipt.js';
import { importRotationProviderReceipt } from '../scripts/secret-rotation-provider-receipt.js';

import type { RotationAttestationRecord, RotationProviderVerification } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';
import type { RotationVerifierClient } from '../scripts/secret-rotation-provider-receipt.js';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKeyBase64 = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const record: RotationAttestationRecord = {
  id: '11111111-1111-4111-8111-111111111111', scope: 'meta-whatsapp', actorId: '22222222-2222-4222-8222-222222222222',
  secretFingerprintHmac: 'a'.repeat(64), rotatedAt: new Date('2026-08-01T00:00:00.000Z'),
  componentManifest: ['META_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN'],
  attestedAt: new Date('2026-08-03T12:00:00.000Z'), expiresAt: new Date('2026-09-01T00:00:00.000Z'),
  evidenceRef: 'audit://rotation/meta', evidenceSha256: 'b'.repeat(64),
  revocationEvidenceRef: 'audit://revocation/meta', revocationEvidenceSha256: 'c'.repeat(64),
  validationState: 'operator_attested', validationEvidenceRef: 'audit://validation/meta', validationEvidenceSha256: 'd'.repeat(64),
};

function signedReceipt() {
  const verification: RotationProviderVerification = {
    id: '', verifierId: 'oci-workload/dz23-rotation-verifier', verificationMethod: 'provider_api',
    providerEventSha256: 'e'.repeat(64), receiptSha256: '0'.repeat(64), receiptSignature: 'pending-signature-value'.repeat(3),
    signatureAlgorithm: 'ECDSA_SHA_256',
    signingKeyId: 'oci-kms/rotation-verifier', runId: '33333333-3333-4333-8333-333333333333', sourceCommit: 'abcdef1234567',
    imageDigest: `sha256:${'f'.repeat(64)}`, verifiedAt: new Date('2026-08-03T12:00:00.000Z'),
    components: [
      { componentKey: 'META_APP_SECRET', providerAccountHash: '1'.repeat(64), evidenceSha256: '3'.repeat(64), outcome: 'verified' },
      { componentKey: 'WHATSAPP_ACCESS_TOKEN', providerAccountHash: '2'.repeat(64), evidenceSha256: '4'.repeat(64), outcome: 'verified' },
    ],
  };
  const canonical = canonicalReceipt(record, verification);
  verification.receiptSha256 = createHash('sha256').update(canonical).digest('hex');
  verification.receiptSignature = sign('sha256', Buffer.from(canonical), privateKey).toString('base64');
  const { id: _id, ...receiptVerification } = verification;
  return {
    attestationId: record.id, scope: record.scope, secretFingerprintHmac: record.secretFingerprintHmac,
    ...receiptVerification,
  };
}

class FakeClient implements RotationVerifierClient {
  readonly statements: Array<{ sql: string; values?: unknown[] }> = [];
  async query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]) {
    this.statements.push({ sql, ...(values ? { values } : {}) });
    if (sql.includes('FROM secret_rotation_attestations')) {
      return { rows: [{
        id: record.id, scope: record.scope, actor_id: record.actorId, secret_fingerprint_hmac: record.secretFingerprintHmac,
        component_manifest: record.componentManifest,
        rotated_at: record.rotatedAt, attested_at: record.attestedAt, expires_at: record.expiresAt,
        evidence_ref: record.evidenceRef, evidence_sha256: record.evidenceSha256,
        revocation_evidence_ref: record.revocationEvidenceRef, revocation_evidence_sha256: record.revocationEvidenceSha256,
        validation_state: record.validationState, validation_evidence_ref: record.validationEvidenceRef,
        validation_evidence_sha256: record.validationEvidenceSha256,
      } as unknown as Row] };
    }
    return { rows: [] as Row[] };
  }
}

describe('secret rotation provider receipt importer', () => {
  it('imports an authentic fingerprint-bound receipt and all components atomically', async () => {
    const client = new FakeClient();
    await expect(importRotationProviderReceipt(client, signedReceipt(), { 'oci-kms/rotation-verifier': publicKeyBase64 })).resolves.toMatchObject({ componentCount: 2 });
    expect(client.statements.map((entry) => entry.sql)).toEqual(expect.arrayContaining([
      'BEGIN', 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', 'COMMIT',
    ]));
    expect(client.statements.filter((entry) => entry.sql.includes('INSERT INTO secret_rotation_provider_verification_components'))).toHaveLength(2);
    expect(client.statements.some((entry) => entry.sql === 'ROLLBACK')).toBe(false);
  });

  it('rejects a forged signature and rolls back without inserting a verification', async () => {
    const client = new FakeClient();
    const receipt = signedReceipt();
    receipt.receiptSignature = Buffer.from('forged-signature-that-is-not-valid').toString('base64').repeat(3);
    await expect(importRotationProviderReceipt(client, receipt, { 'oci-kms/rotation-verifier': publicKeyBase64 })).rejects.toThrow('ROTATION_VERIFIER_RECEIPT_SIGNATURE_INVALID');
    expect(client.statements.some((entry) => entry.sql.includes('INSERT INTO secret_rotation_provider_verifications'))).toBe(false);
    expect(client.statements.at(-1)?.sql).toBe('ROLLBACK');
  });

  it('rejects receipt replay against another fingerprint before any insert', async () => {
    const client = new FakeClient();
    const receipt = { ...signedReceipt(), secretFingerprintHmac: '9'.repeat(64) };
    await expect(importRotationProviderReceipt(client, receipt, { 'oci-kms/rotation-verifier': publicKeyBase64 })).rejects.toThrow('ROTATION_VERIFIER_ATTESTATION_BINDING_MISMATCH');
    expect(client.statements.some((entry) => entry.sql.includes('INSERT INTO secret_rotation_provider_verifications'))).toBe(false);
  });

  it('rejects incomplete component coverage before occupying the immutable attestation', async () => {
    const client = new FakeClient();
    const receipt = signedReceipt();
    receipt.components.pop();
    await expect(importRotationProviderReceipt(client, receipt, { 'oci-kms/rotation-verifier': publicKeyBase64 })).rejects.toThrow('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
    expect(client.statements.some((entry) => entry.sql.includes('INSERT INTO secret_rotation_provider_verifications'))).toBe(false);
    expect(client.statements.at(-1)?.sql).toBe('ROLLBACK');
  });
});
