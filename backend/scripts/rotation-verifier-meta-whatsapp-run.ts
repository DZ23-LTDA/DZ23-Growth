import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { Pool } from 'pg';

import { MetaWhatsAppRotationVerifier } from '../api/src/security/rotation-verifier/meta-whatsapp-rotation-verifier.adapter.js';
import { OciKmsReceiptSigner } from '../api/src/security/rotation-verifier/oci-kms-receipt.signer.js';
import { RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';
import { produceRotationProviderReceipt } from '../api/src/security/rotation-verifier/rotation-verifier.receipt-producer.js';
import { parseRotationVerifierKeyring } from '../api/src/security/rotation-attestations/rotation-attestation.receipt.js';
import { rotationFingerprintMatches, rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { importRotationProviderReceipt, loadRotationAttestationForVerification } from './secret-rotation-provider-receipt.js';
import { secretRotationScopeRules } from './secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

export async function runMetaWhatsAppRotationVerifier(env: NodeJS.ProcessEnv, attestationId: string): Promise<{ attestationId: string; runId: string; componentCount: number }> {
  if (env.DATABASE_MIGRATION_URL?.trim()) throw new Error('ROTATION_VERIFIER_MIGRATOR_CREDENTIAL_FORBIDDEN');
  const pool = new Pool({ connectionString: required(env, 'ROTATION_VERIFIER_DATABASE_URL'), max: 1, connectionTimeoutMillis: 5_000 });
  try {
    const record = await loadRotationAttestationForVerification(pool, attestationId);
    if (!record) throw new Error('ROTATION_VERIFIER_ATTESTATION_NOT_FOUND');
    assertMetaWhatsAppRotationAttestationBinding(record, env);
    const registry = new RotationVerifierRegistry();
    registry.register(new MetaWhatsAppRotationVerifier(env, pool));
    const runId = randomUUID();
    const signer = new OciKmsReceiptSigner({
      cryptoEndpoint: required(env, 'ROTATION_VERIFIER_OCI_KMS_CRYPTO_ENDPOINT'),
      keyId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_ID'),
      keyVersionId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_VERSION_ID'),
    });
    const receipt = await produceRotationProviderReceipt(record, registry.resolve('meta-whatsapp'), signer, metadata(env, runId));
    return await importRotationProviderReceipt(pool, receipt, parseRotationVerifierKeyring(required(env, 'ROTATION_VERIFIER_PUBLIC_KEYS_JSON')));
  } finally {
    await pool.end();
  }
}
export function assertMetaWhatsAppRotationAttestationBinding(record: RotationAttestationRecord, env: NodeJS.ProcessEnv): void {
  assertBinding(record, env, 'meta-whatsapp');
}

function metadata(env: NodeJS.ProcessEnv, runId: string) {
  return { runId, verifierId: required(env, 'ROTATION_VERIFIER_IDENTITY'), sourceCommit: required(env, 'SOURCE_COMMIT'), imageDigest: required(env, 'ROTATION_VERIFIER_IMAGE_DIGEST'), verifiedAt: new Date() };
}
function assertBinding(record: RotationAttestationRecord, env: NodeJS.ProcessEnv, scope: 'meta-whatsapp'): void {
  if (record.scope !== scope) throw new Error('ROTATION_VERIFIER_SCOPE_MISMATCH');
  const rule = secretRotationScopeRules.find((candidate) => candidate.scope === scope);
  if (!rule) throw new Error('ROTATION_VERIFIER_SCOPE_RULE_MISSING');
  const fingerprint = rotationScopeFingerprintHmac(required(env, 'SECRET_ROTATION_FINGERPRINT_KEY'), scope, rule.envKeys, env);
  if (!rotationFingerprintMatches(record.secretFingerprintHmac, fingerprint)) throw new Error('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  const expected = rule.envKeys.filter((key) => Boolean(env[key]?.trim())).sort(asciiCompare);
  const actual = [...record.componentManifest].sort(asciiCompare);
  if (expected.length !== actual.length || !expected.every((key, index) => key === actual[index])) throw new Error('ROTATION_VERIFIER_COMPONENT_MANIFEST_MISMATCH');
}
function required(env: NodeJS.ProcessEnv, key: string): string { const value = env[key]?.trim(); if (!value) throw new Error(`ROTATION_VERIFIER_REQUIRED_${key}`); return value; }
function asciiCompare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }
function safeErrorCode(error: unknown): string { const message = error instanceof Error ? error.message : ''; return /^[A-Z0-9_]+$/u.test(message) ? message : 'ROTATION_VERIFIER_META_WHATSAPP_RUN_FAILED'; }

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  const attestationId = process.argv[2];
  if (!attestationId) { console.error(JSON.stringify({ ok: false, code: 'ROTATION_VERIFIER_ATTESTATION_ID_REQUIRED' })); process.exitCode = 1; }
  else runMetaWhatsAppRotationVerifier(process.env, attestationId)
    .then((result) => console.log(JSON.stringify({ ok: true, ...result })))
    .catch((error: unknown) => { console.error(JSON.stringify({ ok: false, code: safeErrorCode(error) })); process.exitCode = 1; });
}
