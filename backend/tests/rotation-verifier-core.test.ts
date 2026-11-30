import { describe, expect, it, vi } from 'vitest';

import { CoreInternalTokenRotationVerifier, CoreJwtRotationVerifier, CoreMinioRotationVerifier, CorePostgresRotationVerifier, CoreRedisRotationVerifier } from '../api/src/security/rotation-verifier/core-rotation-verifier.adapters.js';
import { rotationVerifierScopeRegistry, RotationVerifierRegistry } from '../api/src/security/rotation-verifier/rotation-verifier.registry.js';
import { rotationScopeFingerprintHmac } from '../api/src/security/rotation-attestations/rotation-attestation.fingerprint.js';
import { assertCoreRotationAttestationBinding } from '../scripts/rotation-verifier-core-run.js';
import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';

import type { RotationAttestationRecord } from '../api/src/security/rotation-attestations/rotation-attestation.types.js';

const context = { runIdHash: 'a'.repeat(64), expectedVersionHash: 'b'.repeat(64), expectedSourceCommit: 'abcdef1234567', attestedAt: new Date('2026-08-03T11:59:00.000Z'), checkedAt: new Date('2026-08-03T12:00:00.000Z'), timeoutMs: 500 };

describe('isolated rotation verifier foundation', () => {
  it('cryptographically binds the verifier runtime values to the attested fingerprint', () => {
    const env = {
      JWT_SECRET: 'jwt-secret-value-at-least-32-characters',
      DATABASE_URL: 'postgresql://dz23_app:placeholder@db.example.test/dz23',
      DATABASE_SCHEDULER_URL: 'postgresql://dz23_scheduler:placeholder@db.example.test/dz23',
      REDIS_URL: 'rediss://default:placeholder@redis.example.test:6379',
      MINIO_SECRET_KEY: 'minio-secret-value-at-least-32-chars',
      INTERNAL_SERVICE_TOKEN: 'internal-service-token-at-least-32-chars',
      SECRET_ROTATION_FINGERPRINT_KEY: 'fingerprint-hmac-key-at-least-32-chars',
    };
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === 'core')!;
    const record = {
      id: '11111111-1111-4111-8111-111111111111', scope: 'core', actorId: '22222222-2222-4222-8222-222222222222',
      secretFingerprintHmac: rotationScopeFingerprintHmac(env.SECRET_ROTATION_FINGERPRINT_KEY, 'core', rule.envKeys, env),
      componentManifest: rule.envKeys.filter((key) => Boolean(env[key as keyof typeof env])),
      rotatedAt: new Date(), attestedAt: new Date(), expiresAt: new Date(Date.now() + 60_000),
      evidenceRef: 'audit://evidence', evidenceSha256: 'a'.repeat(64), revocationEvidenceRef: 'audit://revocation', revocationEvidenceSha256: 'b'.repeat(64),
      validationState: 'operator_attested', validationEvidenceRef: 'audit://validation', validationEvidenceSha256: 'c'.repeat(64),
    } satisfies RotationAttestationRecord;

    expect(() => assertCoreRotationAttestationBinding(record, env)).not.toThrow();
    expect(() => assertCoreRotationAttestationBinding(record, { ...env, JWT_SECRET: 'different-secret-value-at-least-32-chars' })).toThrow('ROTATION_VERIFIER_SECRET_VERSION_MISMATCH');
  });

  it('registers every governed scope and fails closed until every core adapter exists', () => {
    expect(rotationVerifierScopeRegistry).toHaveLength(secretRotationScopeRules.length);
    expect(new Set(rotationVerifierScopeRegistry.map((entry) => entry.scope)).size).toBe(secretRotationScopeRules.length);
    const registry = new RotationVerifierRegistry();
    expect(() => registry.resolve('core')).toThrow('ROTATION_VERIFIER_SCOPE_INCOMPLETE');
    expect(() => registry.resolve('stripe')).toThrow('ROTATION_VERIFIER_SCOPE_INCOMPLETE');
  });

  it('performs PostgreSQL SELECT and Redis PING without returning raw responses', async () => {
    const postgresClient = { query: vi.fn().mockResolvedValue({ rows: [{ role: 'dz23_app', rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false, rolinherit: false }] }) };
    const postgres = new CorePostgresRotationVerifier(postgresClient, 'DATABASE_URL', 'dz23_app', 'dz23_app@postgres-production/dz23');
    const redis = new CoreRedisRotationVerifier({ ping: vi.fn().mockResolvedValue('PONG') }, 'redis-production');
    await expect(postgres.verify(context)).resolves.toMatchObject({ status: 'verified', code: 'CORE_POSTGRES_ROLE_VERIFIED' });
    await expect(redis.verify(context)).resolves.toMatchObject({ status: 'verified', code: 'CORE_REDIS_PING_VERIFIED' });
  });

  it('executes authenticated MinIO HEAD and LIST probes', async () => {
    const send = vi.fn().mockResolvedValue({});
    const result = await new CoreMinioRotationVerifier({ send }, 'private-bucket').verify(context);
    expect(result).toMatchObject({ status: 'verified', code: 'CORE_MINIO_AUTHENTICATED_HEAD_LIST_VERIFIED' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([command]) => command.constructor.name)).toEqual(['HeadBucketCommand', 'ListObjectsV2Command']);
    expect(JSON.stringify(result)).not.toContain('private-bucket');
  });

  it('signs and verifies JWT locally without returning token or secret', async () => {
    const secret = 'jwt-rotation-test-secret-value-000000000000';
    const result = await new CoreJwtRotationVerifier(secret).verify(context);
    expect(result).toMatchObject({ status: 'verified', code: 'CORE_JWT_SIGN_VERIFY_VERIFIED' });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toMatch(/eyJ[A-Za-z0-9_-]+\./u);
  });

  it('calls an authenticated internal health endpoint without exposing its token', async () => {
    const token = 'internal-rotation-token-value-000000000000';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({
      success: true,
      data: { status: 'authenticated', purpose: 'rotation-verifier', serviceName: 'dz23-internal', build: 'abcdef1234567' },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await new CoreInternalTokenRotationVerifier('https://internal.example.test/api/internal/rotation-verifier/probe', token, ['https://internal.example.test'], fetcher).verify(context);
    expect(fetcher).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ method: 'GET', redirect: 'error' }));
    expect(result).toMatchObject({ status: 'verified', code: 'CORE_INTERNAL_TOKEN_HEALTH_VERIFIED' });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it('rejects a generic 200 response that does not prove token authentication', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
    const result = await new CoreInternalTokenRotationVerifier('https://internal.example.test/api/internal/rotation-verifier/probe', 'x'.repeat(32), ['https://internal.example.test'], fetcher).verify(context);

    expect(result).toMatchObject({ status: 'failed', code: 'CORE_INTERNAL_TOKEN_FAILED' });
  });

  it('sanitizes dependency failures and enforces timeout/cancellation', async () => {
    const leaking = new CoreRedisRotationVerifier({ ping: vi.fn().mockRejectedValue(new Error('redis://user:placeholder@host')) }, 'redis-production');
    const failure = await leaking.verify(context);
    expect(failure).toMatchObject({ status: 'failed', code: 'CORE_REDIS_FAILED' });
    expect(JSON.stringify(failure)).not.toContain('secret');

    const pending = new CoreRedisRotationVerifier({ ping: vi.fn(() => new Promise(() => undefined)) }, 'redis-production');
    const timeout = await pending.verify({ ...context, timeoutMs: 100 });
    expect(timeout).toMatchObject({ status: 'timeout', code: 'ROTATION_VERIFIER_TIMEOUT' });
  });

  it('rejects unsafe internal URLs and weak credentials before network use', () => {
    expect(() => new CoreInternalTokenRotationVerifier('http://internal.example.test/api/internal/rotation-verifier/probe', 'x'.repeat(32), ['http://internal.example.test'])).toThrow('CORE_INTERNAL_HEALTH_URL_INSECURE');
    expect(() => new CoreInternalTokenRotationVerifier('https://internal.example.test/health', 'x'.repeat(32), ['https://internal.example.test'])).toThrow('CORE_INTERNAL_HEALTH_URL_INVALID');
    expect(() => new CoreInternalTokenRotationVerifier('https://attacker.example.test/api/internal/rotation-verifier/probe', 'x'.repeat(32), ['https://internal.example.test'])).toThrow('CORE_INTERNAL_HEALTH_ORIGIN_FORBIDDEN');
    expect(() => new CoreInternalTokenRotationVerifier('https://internal.example.test/api/internal/rotation-verifier/probe', 'short', ['https://internal.example.test'])).toThrow('CORE_INTERNAL_TOKEN_TOO_SHORT');
    expect(() => new CoreJwtRotationVerifier('short')).toThrow('CORE_JWT_SECRET_TOO_SHORT');
    expect(() => new CorePostgresRotationVerifier({ query: vi.fn() }, 'DATABASE_URL', 'invalid-role', 'postgres-production/dz23')).toThrow('CORE_POSTGRES_ROLE_INVALID');
  });
});
