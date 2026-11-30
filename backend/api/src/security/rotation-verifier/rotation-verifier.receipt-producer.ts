import { createHash } from 'node:crypto';

import { canonicalReceipt } from '../rotation-attestations/rotation-attestation.receipt.js';

import type { RotationAttestationRecord, RotationProviderVerificationComponent, RotationProviderVerification } from '../rotation-attestations/rotation-attestation.types.js';
import type { RotationVerifierAdapter, RotationVerifierContext } from './rotation-verifier.contracts.js';
import type { OciKmsReceiptSignature } from './oci-kms-receipt.signer.js';

export interface RotationReceiptSigner {
  readonly signingKeyId: string;
  sign(canonicalReceipt: string, runId: string): Promise<OciKmsReceiptSignature>;
}

export interface RotationReceiptMetadata {
  runId: string;
  verifierId: string;
  sourceCommit: string;
  imageDigest: string;
  verifiedAt: Date;
}

export async function produceRotationProviderReceipt(
  record: RotationAttestationRecord,
  adapters: readonly RotationVerifierAdapter[],
  signer: RotationReceiptSigner,
  metadata: RotationReceiptMetadata,
  timeoutMs = 5_000,
): Promise<Record<string, unknown>> {
  assertMetadata(record, adapters, metadata, timeoutMs);
  const context: RotationVerifierContext = {
    runIdHash: createHash('sha256').update(metadata.runId).digest('hex'),
    expectedVersionHash: record.secretFingerprintHmac,
    expectedSourceCommit: metadata.sourceCommit,
    attestedAt: record.attestedAt,
    checkedAt: metadata.verifiedAt,
    timeoutMs,
  };
  const results = await Promise.all(adapters.map((adapter) => adapter.verify(context)));
  if (results.some((result) => result.status !== 'verified')) throw new Error('ROTATION_VERIFIER_PROVIDER_CHECK_FAILED');
  const components = results.flatMap<RotationProviderVerificationComponent>((result) => result.componentKeys.map((componentKey) => ({
    componentKey, providerAccountHash: result.providerAccountHash, evidenceSha256: result.evidenceHash, outcome: 'verified',
  }))).sort((left, right) => asciiCompare(left.componentKey, right.componentKey));
  const expected = [...record.componentManifest].sort(asciiCompare);
  const actual = components.map((component) => component.componentKey);
  if (expected.length !== actual.length || !expected.every((key, index) => key === actual[index])) {
    throw new Error('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
  }
  const providerEventSha256 = createHash('sha256').update(JSON.stringify(results.map((result) => result.evidenceHash).sort(asciiCompare))).digest('hex');
  const verification: RotationProviderVerification = {
    id: '', verifierId: metadata.verifierId, verificationMethod: 'provider_api', providerEventSha256,
    receiptSha256: '0'.repeat(64), receiptSignature: Buffer.alloc(64).toString('base64'),
    signatureAlgorithm: 'ECDSA_SHA_256', signingKeyId: signer.signingKeyId, runId: metadata.runId,
    sourceCommit: metadata.sourceCommit, imageDigest: metadata.imageDigest, verifiedAt: metadata.verifiedAt, components,
  };
  const canonical = canonicalReceipt(record, verification);
  verification.receiptSha256 = createHash('sha256').update(canonical).digest('hex');
  const signature = await signer.sign(canonical, metadata.runId);
  if (signature.signingKeyId !== verification.signingKeyId || signature.signatureAlgorithm !== verification.signatureAlgorithm) {
    throw new Error('ROTATION_VERIFIER_SIGNER_BINDING_MISMATCH');
  }
  verification.receiptSignature = signature.signature;
  return {
    attestationId: record.id, scope: record.scope, secretFingerprintHmac: record.secretFingerprintHmac,
    verifierId: verification.verifierId, verificationMethod: verification.verificationMethod,
    providerEventSha256: verification.providerEventSha256, receiptSha256: verification.receiptSha256,
    receiptSignature: verification.receiptSignature, signatureAlgorithm: verification.signatureAlgorithm,
    signingKeyId: verification.signingKeyId, runId: verification.runId, sourceCommit: verification.sourceCommit,
    imageDigest: verification.imageDigest, verifiedAt: verification.verifiedAt.toISOString(), components: verification.components,
  };
}

function assertMetadata(record: RotationAttestationRecord, adapters: readonly RotationVerifierAdapter[], metadata: RotationReceiptMetadata, timeoutMs: number): void {
  if (!/^[0-9a-f-]{36}$/u.test(metadata.runId) || !/^[a-f0-9]{7,40}$/u.test(metadata.sourceCommit)
    || !/^sha256:[0-9a-f]{64}$/u.test(metadata.imageDigest) || metadata.verifierId.length < 3) {
    throw new Error('ROTATION_VERIFIER_METADATA_INVALID');
  }
  if (metadata.verifiedAt < record.attestedAt || metadata.verifiedAt > record.expiresAt || metadata.verifiedAt > new Date()) {
    throw new Error('ROTATION_VERIFIER_TIMELINE_INVALID');
  }
  if (adapters.length === 0 || adapters.some((adapter) => adapter.scope !== record.scope)) throw new Error('ROTATION_VERIFIER_ADAPTER_SCOPE_INVALID');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) throw new Error('ROTATION_VERIFIER_TIMEOUT_INVALID');
}

function asciiCompare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
