import { randomUUID } from 'node:crypto';

import { rotationFingerprintMatches, rotationScopeFingerprintHmac } from './rotation-attestation.fingerprint.js';
import { parseRotationVerifierKeyring, verifyRotationProviderReceipt } from './rotation-attestation.receipt.js';
import { assertRotationAttestationTimeline, rotationAttestationBodySchema } from './rotation-attestation.validation.js';

import type { RotationAttestationBody } from './rotation-attestation.validation.js';
import type { RotationAttestationPublicStatus, RotationAttestationRecord, RotationAttestationRepository, RotationAttestationScope } from './rotation-attestation.types.js';

export type RotationScopeRule = { scope: RotationAttestationScope; envKeys: readonly string[] };

export class RotationAttestationService {
  private readonly rules: ReadonlyMap<RotationAttestationScope, readonly string[]>;

  constructor(
    private readonly repository: RotationAttestationRepository,
    private readonly hmacKey: string,
    rules: readonly RotationScopeRule[],
    private readonly env: NodeJS.ProcessEnv,
    private readonly clock = () => new Date(),
    private readonly verifierPublicKeysJson?: string,
    private readonly receiptVerifier = verifyRotationProviderReceipt,
  ) {
    if (hmacKey.length < 32) throw new Error('ROTATION_ATTESTATION_HMAC_KEY_TOO_SHORT');
    this.rules = new Map(rules.map((rule) => [rule.scope, rule.envKeys]));
  }

  async attest(scope: RotationAttestationScope | 'all', actorId: string, rawBody: unknown): Promise<RotationAttestationPublicStatus> {
    if (scope === 'all') throw new Error('ROTATION_ATTESTATION_SCOPE_ALL_FORBIDDEN');
    const input = rotationAttestationBodySchema.parse(rawBody);
    const attestedAt = this.clock();
    assertRotationAttestationTimeline(input, attestedAt);
    const record = this.record(scope, actorId, input, attestedAt);
    await this.repository.insert(record);
    return publicStatus(record, record.validationState);
  }

  async status(scope: RotationAttestationScope | 'all'): Promise<RotationAttestationPublicStatus> {
    if (scope === 'all') throw new Error('ROTATION_ATTESTATION_SCOPE_ALL_FORBIDDEN');
    const record = await this.repository.findLatest(scope);
    if (!record) return emptyStatus(scope, 'missing');
    const now = this.clock();
    if (record.expiresAt.getTime() <= now.getTime()) return publicStatus(record, 'expired');
    const matches = rotationFingerprintMatches(record.secretFingerprintHmac, this.currentFingerprint(scope));
    const verification = record.providerVerification;
    const verifiedAt = verification?.verifiedAt.getTime();
    const expectedComponents = [...record.componentManifest].sort(asciiCompare);
    const actualComponents = verification?.components.map((component) => component.componentKey).sort(asciiCompare) ?? [];
    const exactCoverage = expectedComponents.length > 0
      && expectedComponents.length === actualComponents.length
      && expectedComponents.every((key, index) => key === actualComponents[index]);
    const keyring = this.verifierPublicKeysJson ? parseRotationVerifierKeyring(this.verifierPublicKeysJson) : {};
    const signedReceipt = Boolean(verification && this.receiptVerifier(record, verification, keyring));
    const providerVerified = verifiedAt !== undefined
      && verifiedAt >= record.attestedAt.getTime()
      && verifiedAt <= record.expiresAt.getTime()
      && verifiedAt <= now.getTime()
      && exactCoverage
      && signedReceipt;
    return publicStatus(record, matches ? (providerVerified ? 'provider_verified' : 'operator_attested') : 'version_changed');
  }

  async statuses(scopes: readonly RotationAttestationScope[]): Promise<RotationAttestationPublicStatus[]> {
    return Promise.all(scopes.map((scope) => this.status(scope)));
  }

  private currentFingerprint(scope: RotationAttestationScope): string {
    const envKeys = this.rules.get(scope);
    if (!envKeys) throw new Error('ROTATION_ATTESTATION_SCOPE_RULE_MISSING');
    return rotationScopeFingerprintHmac(this.hmacKey, scope, envKeys, this.env);
  }

  private record(scope: RotationAttestationScope, actorId: string, input: RotationAttestationBody, attestedAt: Date): RotationAttestationRecord {
    const componentManifest = [...(this.rules.get(scope) ?? [])].filter((key) => Boolean(this.env[key]?.trim())).sort(asciiCompare);
    if (componentManifest.length === 0) throw new Error('ROTATION_ATTESTATION_SCOPE_NOT_CONFIGURED');
    return {
      id: randomUUID(), scope, actorId, secretFingerprintHmac: this.currentFingerprint(scope),
      componentManifest,
      rotatedAt: input.rotatedAt, attestedAt, expiresAt: input.expiresAt,
      evidenceRef: input.evidenceRef, evidenceSha256: input.evidenceSha256,
      revocationEvidenceRef: input.revocationEvidenceRef, revocationEvidenceSha256: input.revocationEvidenceSha256,
      validationState: input.validationState,
      validationEvidenceRef: input.validationEvidenceRef, validationEvidenceSha256: input.validationEvidenceSha256,
    };
  }
}

function asciiCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function publicStatus(record: RotationAttestationRecord, status: RotationAttestationPublicStatus['status']): RotationAttestationPublicStatus {
  return {
    scope: record.scope, status, actorId: record.actorId,
    rotatedAt: record.rotatedAt.toISOString(), attestedAt: record.attestedAt.toISOString(), expiresAt: record.expiresAt.toISOString(),
    evidenceRef: record.evidenceRef, revocationEvidenceRef: record.revocationEvidenceRef,
    validationState: record.validationState, validationEvidenceRef: record.validationEvidenceRef,
  };
}

function emptyStatus(scope: RotationAttestationScope, status: 'missing'): RotationAttestationPublicStatus {
  return { scope, status, actorId: null, rotatedAt: null, attestedAt: null, expiresAt: null, evidenceRef: null, revocationEvidenceRef: null, validationState: null, validationEvidenceRef: null };
}
