import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { createClient } from 'redis';

import { CoreInternalTokenRotationVerifier, CoreJwtRotationVerifier, CoreMinioRotationVerifier, CorePostgresRotationVerifier, CoreRedisRotationVerifier } from '../api/src/security/rotation-verifier/core-rotation-verifier.adapters.js';
import { OciKmsReceiptSigner } from '../api/src/security/rotation-verifier/oci-kms-receipt.signer.js';
import { RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';
import { produceRotationProviderReceipt } from '../api/src/security/rotation-verifier/rotation-verifier.receipt-producer.js';
import { importRotationProviderReceipt, loadRotationAttestationForVerification } from './secret-rotation-provider-receipt.js';
import { parseRotationVerifierKeyring } from '../api/src/security/rotation-attestations/rotation-attestation.receipt.js';
import { rotationFingerprintMatches, rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { secretRotationScopeRules } from './secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

export async function runCoreRotationVerifier(env: NodeJS.ProcessEnv, attestationId: string): Promise<{ attestationId: string; runId: string; componentCount: number }> {
  const verifierDatabaseUrl = required(env, 'ROTATION_VERIFIER_DATABASE_URL');
  if (env.DATABASE_MIGRATION_URL?.trim()) throw new Error('ROTATION_VERIFIER_MIGRATOR_CREDENTIAL_FORBIDDEN');
  const databaseUrls = [required(env, 'DATABASE_URL'), required(env, 'DATABASE_SCHEDULER_URL')];
  const databaseIdentities = databaseUrls.map(parseDatabaseIdentity);
  if (databaseIdentities[0]?.role === databaseIdentities[1]?.role) throw new Error('ROTATION_VERIFIER_DATABASE_ROLES_MUST_BE_DISTINCT');
  const allowedOrigins = requiredOrigins(env, 'ROTATION_VERIFIER_ALLOWED_ORIGINS');
  const verifierPool = new Pool({ connectionString: verifierDatabaseUrl, max: 1, connectionTimeoutMillis: 5_000 });
  const databasePools = databaseUrls.map((connectionString) => new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5_000 }));
  const redisUrl = required(env, 'REDIS_URL');
  const redis = createClient({ url: redisUrl, socket: { connectTimeout: 5_000 } });
  const s3 = new S3Client({
    endpoint: requiredUrl(env, 'MINIO_ENDPOINT', allowedOrigins).toString(), region: required(env, 'MINIO_REGION'), forcePathStyle: true,
    credentials: { accessKeyId: required(env, 'MINIO_ACCESS_KEY'), secretAccessKey: required(env, 'MINIO_SECRET_KEY') },
  });
  try {
    await redis.connect();
    const record = await loadRotationAttestationForVerification(verifierPool, attestationId);
    if (!record) throw new Error('ROTATION_VERIFIER_ATTESTATION_NOT_FOUND');
    assertCoreRotationAttestationBinding(record, env);
    const registry = new RotationVerifierRegistry();
    registry.register(new CorePostgresRotationVerifier(databasePools[0]!, 'DATABASE_URL', databaseIdentities[0]!.role, databaseIdentities[0]!.identity));
    registry.register(new CorePostgresRotationVerifier(databasePools[1]!, 'DATABASE_SCHEDULER_URL', databaseIdentities[1]!.role, databaseIdentities[1]!.identity));
    registry.register(new CoreRedisRotationVerifier(redis, endpointIdentity(redisUrl)));
    registry.register(new CoreMinioRotationVerifier(s3, required(env, 'MINIO_BUCKET_DZ23_STORAGE')));
    registry.register(new CoreJwtRotationVerifier(required(env, 'JWT_SECRET'), required(env, 'JWT_ISSUER'), required(env, 'JWT_AUDIENCE')));
    registry.register(new CoreInternalTokenRotationVerifier(required(env, 'ROTATION_VERIFIER_INTERNAL_PROBE_URL'), required(env, 'INTERNAL_SERVICE_TOKEN'), allowedOrigins));
    const runId = randomUUID();
    const signer = new OciKmsReceiptSigner({
      cryptoEndpoint: required(env, 'ROTATION_VERIFIER_OCI_KMS_CRYPTO_ENDPOINT'),
      keyId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_ID'),
      keyVersionId: required(env, 'ROTATION_VERIFIER_OCI_KMS_KEY_VERSION_ID'),
    });
    const receipt = await produceRotationProviderReceipt(record, registry.resolve('core'), signer, {
      runId, verifierId: required(env, 'ROTATION_VERIFIER_IDENTITY'),
      sourceCommit: required(env, 'SOURCE_COMMIT'), imageDigest: required(env, 'ROTATION_VERIFIER_IMAGE_DIGEST'), verifiedAt: new Date(),
    });
    return await importRotationProviderReceipt(verifierPool, receipt, parseRotationVerifierKeyring(required(env, 'ROTATION_VERIFIER_PUBLIC_KEYS_JSON')));
  } finally {
    s3.destroy();
    if (redis.isOpen) await redis.quit();
    await Promise.all(databasePools.map((pool) => pool.end()));
    await verifierPool.end();
  }
}

export function assertCoreRotationAttestationBinding(record: RotationAttestationRecord, env: NodeJS.ProcessEnv): void {
  if (record.scope !== 'core') throw new Error('ROTATION_VERIFIER_SCOPE_MISMATCH');
  const coreRule = secretRotationScopeRules.find((rule) => rule.scope === 'core');
  if (!coreRule) throw new Error('ROTATION_VERIFIER_SCOPE_RULE_MISSING');
  const currentFingerprint = rotationScopeFingerprintHmac(required(env, 'SECRET_ROTATION_FINGERPRINT_KEY'), 'core', coreRule.envKeys, env);
  if (!rotationFingerprintMatches(record.secretFingerprintHmac, currentFingerprint)) throw new Error('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim();
  if (!value) throw new Error(`ROTATION_VERIFIER_REQUIRED_${key}`);
  return value;
}

function requiredUrl(env: NodeJS.ProcessEnv, key: string, allowedOrigins: readonly string[]): URL {
  const url = new URL(required(env, key));
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error(`ROTATION_VERIFIER_URL_INVALID_${key}`);
  if (!allowedOrigins.includes(url.origin)) throw new Error(`ROTATION_VERIFIER_ORIGIN_FORBIDDEN_${key}`);
  return url;
}

function requiredOrigins(env: NodeJS.ProcessEnv, key: string): string[] {
  const origins = required(env, key).split(',').map((value) => {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
      throw new Error(`ROTATION_VERIFIER_ORIGIN_INVALID_${key}`);
    }
    return url.origin;
  });
  if (origins.length === 0 || new Set(origins).size !== origins.length) throw new Error(`ROTATION_VERIFIER_ORIGIN_INVALID_${key}`);
  return origins;
}

function endpointIdentity(value: string): string {
  const url = new URL(value);
  return `${url.protocol}//${url.hostname}:${url.port || 'default'}`;
}

function parseDatabaseIdentity(value: string): { role: string; identity: string } {
  const url = new URL(value);
  const role = decodeURIComponent(url.username);
  if (!/^[a-z_][a-z0-9_]{0,62}$/u.test(role)) throw new Error('ROTATION_VERIFIER_DATABASE_ROLE_INVALID');
  return { role, identity: `${role}@${url.hostname}:${url.port || '5432'}${url.pathname}` };
}

function safeErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return /^[A-Z0-9_]+$/u.test(message) ? message : 'ROTATION_VERIFIER_CORE_RUN_FAILED';
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  const attestationId = process.argv[2];
  if (!attestationId) {
    console.error(JSON.stringify({ ok: false, code: 'ROTATION_VERIFIER_ATTESTATION_ID_REQUIRED' }));
    process.exitCode = 1;
  } else {
    runCoreRotationVerifier(process.env, attestationId)
      .then((result) => console.log(JSON.stringify({ ok: true, ...result })))
      .catch((error: unknown) => {
        console.error(JSON.stringify({ ok: false, code: safeErrorCode(error) }));
        process.exitCode = 1;
      });
  }
}
