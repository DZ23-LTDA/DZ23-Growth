import { createHash, createPublicKey, verify } from 'node:crypto';

import type { RotationAttestationRecord, RotationProviderVerification } from './rotation-attestation.types.js';

export function verifyRotationProviderReceipt(
  record: RotationAttestationRecord,
  verification: RotationProviderVerification,
  publicKeys: Readonly<Record<string, string>>,
): boolean {
  try {
    const receipt = canonicalReceipt(record, verification);
    const digest = createHash('sha256').update(receipt).digest('hex');
    if (digest !== verification.receiptSha256) return false;
    const publicKeyBase64 = publicKeys[verification.signingKeyId];
    if (!publicKeyBase64) return false;
    const publicKey = createPublicKey({ key: Buffer.from(publicKeyBase64, 'base64'), format: 'der', type: 'spki' });
    if (verification.signatureAlgorithm !== 'ECDSA_SHA_256') return false;
    return verify('sha256', Buffer.from(receipt), publicKey, Buffer.from(verification.receiptSignature, 'base64'));
  } catch {
    return false;
  }
}

export function parseRotationVerifierKeyring(raw: string): Readonly<Record<string, string>> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('ROTATION_VERIFIER_KEYRING_INVALID');
  const entries = Object.entries(parsed);
  if (entries.length === 0 || entries.some(([keyId, value]) => keyId.length < 3 || typeof value !== 'string' || value.length < 32)) {
    throw new Error('ROTATION_VERIFIER_KEYRING_INVALID');
  }
  return Object.fromEntries(entries) as Readonly<Record<string, string>>;
}

export function canonicalReceipt(record: RotationAttestationRecord, verification: RotationProviderVerification): string {
  const components = [...verification.components]
    .sort((left, right) => left.componentKey < right.componentKey ? -1 : left.componentKey > right.componentKey ? 1 : 0)
    .map((component) => ({
      componentKey: component.componentKey,
      evidenceSha256: component.evidenceSha256,
      outcome: component.outcome,
      providerAccountHash: component.providerAccountHash,
    }));
  return JSON.stringify({
    attestationId: record.id,
    components,
    imageDigest: verification.imageDigest,
    providerEventSha256: verification.providerEventSha256,
    runId: verification.runId,
    scope: record.scope,
    secretFingerprintHmac: record.secretFingerprintHmac,
    signingKeyId: verification.signingKeyId,
    signatureAlgorithm: verification.signatureAlgorithm,
    sourceCommit: verification.sourceCommit,
    verificationMethod: verification.verificationMethod,
    verifiedAt: verification.verifiedAt.toISOString(),
    verifierId: verification.verifierId,
    version: 1,
  });
}
