import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { Pool } from 'pg';

import { OciKmsReceiptSigner } from '../api/src/security/rotation-verifier/oci-kms-receipt.signer.js';
import { RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';
import { produceRotationProviderReceipt } from '../api/src/security/rotation-verifier/rotation-verifier.receipt-producer.js';
import { WebPushRotationVerifier } from '../api/src/security/rotation-verifier/web-push-rotation-verifier.adapter.js';
import { parseRotationVerifierKeyring } from '../api/src/security/rotation-attestations/rotation-attestation.receipt.js';
import { rotationFingerprintMatches, rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { importRotationProviderReceipt, loadRotationAttestationForVerification } from './secret-rotation-provider-receipt.js';
import { secretRotationScopeRules } from './secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

export async function runWebPushRotationVerifier(
  env: NodeJS.ProcessEnv,
  attestationId: string,
): Promise<{ attestationId: string; runId: string; componentCount: number }> {
  if (env.DATABASE_MIGRATION_URL?.trim()) throw new Error('ROTATION_VERIFIER_MIGRATOR_CREDENTIAL_FORBIDDEN');
  const verifierPool = new Pool({
    connectionString: required(env, 'ROTATION_VERIFIER_DATABASE_URL'),
    max: 1,
    connectionTimeoutMillis: 5_000,
  });
  try {
    const record = await loadRotationAttestationForVerification(verifierPool, attestationId);
    if (!record) throw new Error('ROTATION_VERIFIER_ATTESTATION_NOT_FOUND');
    assertWebPushRotationAttestationBinding(record, env);

    const registry = new RotationVerifierRegistry();
    registry.register(new WebPushRotationVerifier(
      required(env, 'VAPID_PUBLIC_KEY'),
      required(env, 'VAPID_PRIVATE_KEY'),
    ));
    const runId = randomUUID();
    const signer = new OciKmsReceiptSigner({
      cryptoEndpoint: required(env, 'ROTATION_VERIFIER_OCI_KMS_CRYPTO_ENDPOINT'),
      keyId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_ID'),
      keyVersionId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_VERSION_ID'),
    });
    const receipt = await produceRotationProviderReceipt(record, registry.resolve('web-push'), signer, {
      runId,
      verifierId: required(env, 'ROTATION_VERIFIER_IDENTITY'),
      sourceCommit: required(env, 'SOURCE_COMMIT'),
      imageDigest: required(env, 'ROTATION_VERIFIER_IMAGE_DIGEST'),
      verifiedAt: new Date(),
    });
    return await importRotationProviderReceipt(
      verifierPool,
      receipt,
      parseRotationVerifierKeyring(required(env, 'ROTATION_VERIFIER_PUBLIC_KEYS_JSON')),
    );
  } finally {
    await verifierPool.end();
  }
}

export function assertWebPushRotationAttestationBinding(record: RotationAttestationRecord, env: NodeJS.ProcessEnv): void {
  if (record.scope !== 'web-push') throw new Error('ROTATION_VERIFIER_SCOPE_MISMATCH');
  const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'web-push');
  if (!rule) throw new Error('ROTATION_VERIFIER_SCOPE_RULE_MISSING');
  const currentFingerprint = rotationScopeFingerprintHmac(
    required(env, 'SECRET_ROTATION_FINGERPRINT_KEY'),
    'web-push',
    rule.envKeys,
    env,
  );
  if (!rotationFingerprintMatches(record.secretFingerprintHmac, currentFingerprint)) {
    throw new Error('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  }
  const expectedManifest = rule.envKeys.filter((key) => Boolean(env[key]?.trim())).sort(asciiCompare);
  const actualManifest = [...record.componentManifest].sort(asciiCompare);
  if (expectedManifest.length !== actualManifest.length
    || !expectedManifest.every((key, index) => key === actualManifest[index])) {
    throw new Error('ROTATION_VERIFIER_COMPONENT_COVERAGE_MISMATCH');
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`ROTATION_VERIFIER_REQUIRED_${key}`);
  return value;
}

function asciiCompare(left: string, right: string): number { return left < right ? -1 : left > right ? 1 : 0; }

function safeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z0-9_]+$/u.test(message) ? message : 'ROTATION_VERIFIER_WEB_PUSH_RUN_FAILED';
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  const attestationId = process.argv[2];
  if (!attestationId) {
    console.error(JSON.stringify({ ok: false, code: 'ROTATION_VERIFIER_ATTESTATION_ID_REQUIRED' }));
    process.exitCode = 1;
  } else {
    runWebPushRotationVerifier(process.env, attestationId)
      .then((result) => console.log(JSON.stringify({ ok: true, ...result })))
      .catch((error: unknown) => {
        console.error(JSON.stringify({ ok: false, code: safeErrorCode(error) }));
        process.exitCode = 1;
      });
  }
}
