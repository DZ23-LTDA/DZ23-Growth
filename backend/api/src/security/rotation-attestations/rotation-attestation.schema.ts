import { index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

export const secretRotationAttestations = pgTable('secret_rotation_attestations', {
  id: uuid('id').primaryKey(),
  scope: text('scope').notNull(),
  actorId: uuid('actor_id').notNull(),
  secretFingerprintHmac: text('secret_fingerprint_hmac').notNull(),
  componentManifest: text('component_manifest').array().notNull(),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }).notNull(),
  attestedAt: timestamp('attested_at', { withTimezone: true }).notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  evidenceRef: text('evidence_ref').notNull(),
  evidenceSha256: text('evidence_sha256').notNull(),
  revocationEvidenceRef: text('revocation_evidence_ref').notNull(),
  revocationEvidenceSha256: text('revocation_evidence_sha256').notNull(),
  validationState: text('validation_state').notNull(),
  validationEvidenceRef: text('validation_evidence_ref').notNull(),
  validationEvidenceSha256: text('validation_evidence_sha256').notNull(),
}, (table) => [
  index('ix_secret_rotation_attestations_scope_time').on(table.scope, table.attestedAt),
  uniqueIndex('uq_secret_rotation_attestations_fingerprint_time').on(table.scope, table.secretFingerprintHmac, table.attestedAt),
]);

export const secretRotationProviderVerifications = pgTable('secret_rotation_provider_verifications', {
  id: uuid('id').primaryKey(),
  attestationId: uuid('attestation_id').notNull(),
  verifierId: text('verifier_id').notNull(),
  verificationMethod: text('verification_method').notNull(),
  providerEventSha256: text('provider_event_sha256').notNull(),
  receiptSha256: text('receipt_sha256').notNull(),
  receiptSignature: text('receipt_signature').notNull(),
  signatureAlgorithm: text('signature_algorithm').notNull(),
  signingKeyId: text('signing_key_id').notNull(),
  runId: uuid('run_id').notNull(),
  sourceCommit: text('source_commit').notNull(),
  imageDigest: text('image_digest').notNull(),
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
}, (table) => [
  uniqueIndex('uq_secret_rotation_provider_verifications_attestation').on(table.attestationId),
  uniqueIndex('uq_secret_rotation_provider_verifications_run').on(table.runId),
  uniqueIndex('uq_secret_rotation_provider_verifications_event').on(table.providerEventSha256),
  uniqueIndex('uq_secret_rotation_provider_verifications_receipt').on(table.receiptSha256),
]);

export const secretRotationProviderVerificationComponents = pgTable('secret_rotation_provider_verification_components', {
  id: uuid('id').primaryKey(),
  verificationId: uuid('verification_id').notNull(),
  componentKey: text('component_key').notNull(),
  providerAccountHash: text('provider_account_hash').notNull(),
  evidenceSha256: text('evidence_sha256').notNull(),
  outcome: text('outcome').notNull(),
}, (table) => [
  uniqueIndex('uq_secret_rotation_provider_verification_component').on(table.verificationId, table.componentKey),
]);
