import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { Pool } from 'pg';
import { z } from 'zod';

import { parseRotationVerifierKeyring, verifyRotationProviderReceipt } from '../api/src/security/rotation-attestations/rotation-attestation.receipt.js';
import { rotationAttestationScopes } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

import type { RotationAttestationRecord, RotationProviderVerification } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const receiptSchema = z.object({
  attestationId: z.string().uuid(),
  scope: z.enum(rotationAttestationScopes),
  secretFingerprintHmac: sha256,
  verifierId: z.string().min(3).max(200),
  verificationMethod: z.enum(['provider_api', 'provider_webhook']),
  providerEventSha256: sha256,
  receiptSha256: sha256,
  receiptSignature: z.string().min(40).max(2048),
  signatureAlgorithm: z.literal('ECDSA_SHA_256'),
  signingKeyId: z.string().min(3).max(300),
  runId: z.string().uuid(),
  sourceCommit: z.string().regex(/^[0-9a-f]{7,40}$/u),
  imageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u),
  verifiedAt: z.coerce.date(),
  components: z.array(z.object({
    componentKey: z.string().regex(/^[A-Z][A-Z0-9_]{1,99}$/u),
    providerAccountHash: sha256,
    evidenceSha256: sha256,
    outcome: z.literal('verified'),
  }).strict()).min(1).superRefine((components, context) => {
    if (new Set(components.map((component) => component.componentKey)).size !== components.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'ROTATION_VERIFIER_COMPONENT_DUPLICATE' });
    }
  }),
}).strict();

export type RotationProviderReceiptInput = z.infer<typeof receiptSchema>;

export type RotationVerifierClient = {
  query<Row extends Record<string, unknown> = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<{ rows: Row[] }>;
};

export async function importRotationProviderReceipt(
  client: RotationVerifierClient,
  rawReceipt: unknown,
  publicKeys: Readonly<Record<string, string>>,
): Promise<{ attestationId: string; runId: string; componentCount: number }> {
  const receipt = receiptSchema.parse(rawReceipt);
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [receipt.attestationId]);
    const record = await loadRotationAttestationForVerification(client, receipt.attestationId);
    if (!record) throw new Error('ROTATION_VERIFIER_ATTESTATION_NOT_FOUND');
    if (record.scope !== receipt.scope || record.secretFingerprintHmac !== receipt.secretFingerprintHmac) {
      throw new Error('ROTATION_VERIFIER_ATTESTATION_BINDING_MISMATCH');
    }
    const verification = mapVerification(receipt);
    const expectedComponents = [...record.componentManifest].sort(asciiCompare);
    const actualComponents = receipt.components.map((component) => component.componentKey).sort(asciiCompare);
    if (expectedComponents.length !== actualComponents.length || !expectedComponents.every((key, index) => key === actualComponents[index])) {
      throw new Error('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
    }
    if (!verifyRotationProviderReceipt(record, verification, publicKeys)) {
      throw new Error('ROTATION_VERIFIER_RECEIPT_SIGNATURE_INVALID');
    }
    const verificationId = randomUUID();
    await client.query(
      `INSERT INTO secret_rotation_provider_verifications
       (id, attestation_id, verifier_id, verification_method, provider_event_sha256, receipt_sha256,
        receipt_signature, signature_algorithm, signing_key_id, run_id, source_commit, image_digest, verified_at)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8, $9, $10::uuid, $11, $12, $13)`,
      [verificationId, receipt.attestationId, receipt.verifierId, receipt.verificationMethod,
        receipt.providerEventSha256, receipt.receiptSha256, receipt.receiptSignature, receipt.signatureAlgorithm, receipt.signingKeyId,
        receipt.runId, receipt.sourceCommit, receipt.imageDigest, receipt.verifiedAt.toISOString()],
    );
    for (const component of receipt.components) {
      await client.query(
        `INSERT INTO secret_rotation_provider_verification_components
         (id, verification_id, component_key, provider_account_hash, evidence_sha256, outcome)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'verified')`,
        [randomUUID(), verificationId, component.componentKey, component.providerAccountHash, component.evidenceSha256],
      );
    }
    await client.query('COMMIT');
    return { attestationId: receipt.attestationId, runId: receipt.runId, componentCount: receipt.components.length };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function loadRotationAttestationForVerification(client: RotationVerifierClient, attestationId: string): Promise<RotationAttestationRecord | undefined> {
  const id = z.string().uuid().parse(attestationId);
  const result = await client.query<AttestationRow>(
      `SELECT id, scope, actor_id, secret_fingerprint_hmac, component_manifest, rotated_at, attested_at, expires_at,
        evidence_ref, evidence_sha256, revocation_evidence_ref, revocation_evidence_sha256,
        validation_state, validation_evidence_ref, validation_evidence_sha256
       FROM secret_rotation_attestations WHERE id = $1::uuid`,
      [id],
    );
  return result.rows[0] ? mapAttestation(result.rows[0]) : undefined;
}

type AttestationRow = {
  id: string; scope: string; actor_id: string; secret_fingerprint_hmac: string; component_manifest: string[];
  rotated_at: Date; attested_at: Date; expires_at: Date;
  evidence_ref: string; evidence_sha256: string; revocation_evidence_ref: string; revocation_evidence_sha256: string;
  validation_state: string; validation_evidence_ref: string; validation_evidence_sha256: string;
};

function mapAttestation(row: AttestationRow): RotationAttestationRecord {
  return {
    id: row.id, scope: z.enum(rotationAttestationScopes).parse(row.scope), actorId: row.actor_id,
    secretFingerprintHmac: row.secret_fingerprint_hmac, componentManifest: row.component_manifest,
    rotatedAt: row.rotated_at, attestedAt: row.attested_at, expiresAt: row.expires_at,
    evidenceRef: row.evidence_ref, evidenceSha256: row.evidence_sha256,
    revocationEvidenceRef: row.revocation_evidence_ref, revocationEvidenceSha256: row.revocation_evidence_sha256,
    validationState: z.literal('operator_attested').parse(row.validation_state),
    validationEvidenceRef: row.validation_evidence_ref, validationEvidenceSha256: row.validation_evidence_sha256,
  };
}

function asciiCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function mapVerification(receipt: RotationProviderReceiptInput): RotationProviderVerification {
  return {
    id: '', verifierId: receipt.verifierId, verificationMethod: receipt.verificationMethod,
    providerEventSha256: receipt.providerEventSha256, receiptSha256: receipt.receiptSha256,
    receiptSignature: receipt.receiptSignature, signatureAlgorithm: receipt.signatureAlgorithm,
    signingKeyId: receipt.signingKeyId, runId: receipt.runId,
    sourceCommit: receipt.sourceCommit, imageDigest: receipt.imageDigest, verifiedAt: receipt.verifiedAt,
    components: receipt.components,
  };
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  const receiptPath = process.argv[2];
  const databaseUrl = process.env.ROTATION_VERIFIER_DATABASE_URL?.trim();
  const publicKeysJson = process.env.ROTATION_VERIFIER_PUBLIC_KEYS_JSON?.trim();
  if (!receiptPath || !databaseUrl || !publicKeysJson) {
    console.error(JSON.stringify({ ok: false, code: 'ROTATION_VERIFIER_INPUT_REQUIRED' }));
    process.exitCode = 1;
  } else {
    const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 5_000 });
    Promise.resolve(readFile(resolve(receiptPath), 'utf8'))
      .then((contents) => importRotationProviderReceipt(pool, JSON.parse(contents), parseRotationVerifierKeyring(publicKeysJson)))
      .then((result) => console.log(JSON.stringify({ ok: true, ...result })))
      .catch((error: unknown) => {
        console.error(JSON.stringify({ ok: false, code: error instanceof Error ? error.message : 'ROTATION_VERIFIER_IMPORT_FAILED' }));
        process.exitCode = 1;
      })
      .finally(() => pool.end());
  }
}
