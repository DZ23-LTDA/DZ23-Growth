export const rotationAttestationScopes = [
  'core', 'stripe', 'meta-whatsapp', 'evolution', 'ai-providers',
  'oauth', 'email', 'qdrant', 'observability', 'web-push',
] as const;

export type RotationAttestationScope = typeof rotationAttestationScopes[number];
export type RotationValidationState = 'operator_attested';
export type RotationPublicState = 'missing' | 'expired' | 'version_changed' | 'operator_attested' | 'provider_verified';

export interface RotationAttestationRecord {
  id: string;
  scope: RotationAttestationScope;
  actorId: string;
  secretFingerprintHmac: string;
  componentManifest: string[];
  rotatedAt: Date;
  attestedAt: Date;
  expiresAt: Date;
  evidenceRef: string;
  evidenceSha256: string;
  revocationEvidenceRef: string;
  revocationEvidenceSha256: string;
  validationState: RotationValidationState;
  validationEvidenceRef: string;
  validationEvidenceSha256: string;
  providerVerification?: RotationProviderVerification;
}

export interface RotationProviderVerificationComponent {
  componentKey: string;
  providerAccountHash: string;
  evidenceSha256: string;
  outcome: 'verified';
}

export interface RotationProviderVerification {
  id: string;
  verifierId: string;
  verificationMethod: 'provider_api' | 'provider_webhook';
  providerEventSha256: string;
  receiptSha256: string;
  receiptSignature: string;
  signatureAlgorithm: 'ECDSA_SHA_256';
  signingKeyId: string;
  runId: string;
  sourceCommit: string;
  imageDigest: string;
  verifiedAt: Date;
  components: RotationProviderVerificationComponent[];
}

export interface RotationAttestationPublicStatus {
  scope: RotationAttestationScope;
  status: RotationPublicState;
  actorId: string | null;
  rotatedAt: string | null;
  attestedAt: string | null;
  expiresAt: string | null;
  evidenceRef: string | null;
  revocationEvidenceRef: string | null;
  validationState: RotationValidationState | null;
  validationEvidenceRef: string | null;
}

export interface RotationAttestationRepository {
  insert(record: RotationAttestationRecord): Promise<void>;
  findLatest(scope: RotationAttestationScope): Promise<RotationAttestationRecord | undefined>;
}
