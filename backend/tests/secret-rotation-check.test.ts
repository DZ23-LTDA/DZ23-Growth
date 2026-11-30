import { describe, expect, it } from 'vitest';

import {
  createSecretRuntimeInventory,
  createOperationalSecretRuntimeInventory,
  reconcileSecretRuntimeInventoryWithLedger,
} from '../scripts/secret-runtime-inventory.js';
import {
  createOperationalSecretRotationPlan,
  createSecretRotationPlan,
} from '../scripts/secret-rotation-plan.js';
import { runSecretRotationCheck } from '../scripts/secret-rotation-check.js';
import { secretRotationScopeRules } from '../scripts/secret-rotation-check.js';
import { envSchema } from '../api/src/config/env.js';

describe('secret rotation check', () => {
  it('keeps every fingerprinted environment key in the typed runtime contract', () => {
    const schemaKeys = new Set(envSchema.keyof().options);
    const fingerprintedKeys = new Set(secretRotationScopeRules.flatMap((rule) => rule.envKeys));
    expect([...fingerprintedKeys].filter((key) => !schemaKeys.has(key as never))).toEqual([]);
    expect(fingerprintedKeys).toContain('DEEPSEEK_API_KEY');
  });
  it('requires attestation for configured secret scopes', () => {
    const result = runSecretRotationCheck({
      JWT_SECRET: 'strong-runtime-jwt-secret-with-enough-length',
      STRIPE_SECRET_KEY: 'rk_live_test_value',
      WHATSAPP_ACCESS_TOKEN: 'meta-token-value',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(false);
    expect(result.requiredScopes).toEqual(['core', 'meta-whatsapp', 'stripe']);
    expect(result.missingScopes).toEqual(['core', 'meta-whatsapp', 'stripe']);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_ATTESTED_AT_MISSING' }),
      expect.objectContaining({ target: 'SECRET_ROTATION_ATTESTED_SCOPES:stripe' }),
    ]));
  });

  it('passes when all required scopes are attested without exposing values', () => {
    const result = runSecretRotationCheck({
      JWT_SECRET: 'strong-runtime-jwt-secret-with-enough-length',
      STRIPE_WEBHOOK_SECRET: 'stripe-webhook-placeholder-value',
      SECRET_ROTATION_ATTESTED_AT: '2026-07-06T10:00:00.000Z',
      SECRET_ROTATION_ATTESTED_SCOPES: 'core,stripe',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('strong-runtime-jwt-secret');
    expect(JSON.stringify(result)).not.toContain('stripe-webhook-placeholder-value');
  });

  it('requires Stripe rotation when Stripe secrets are configured', () => {
    const result = runSecretRotationCheck({
      STRIPE_SECRET_KEY: 'stripe-runtime-value-that-must-never-appear',
      STRIPE_WEBHOOK_SECRET: 'stripe-webhook-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(false);
    expect(result.requiredScopes).toEqual(['stripe']);
    expect(result.missingScopes).toEqual(['stripe']);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: 'SECRET_ROTATION_ATTESTED_SCOPES:stripe' }),
    ]));
    expect(JSON.stringify(result)).not.toContain('stripe-runtime-value');
    expect(JSON.stringify(result)).not.toContain('stripe-webhook-value');
  });

  it('rejects broad all-scope attestation', () => {
    const result = runSecretRotationCheck({
      DEEPSEEK_API_KEY: 'sk-test-value',
      EVOLUTION_API_KEY: 'evolution-test-value',
      SECRET_ROTATION_ATTESTED_AT: '2026-07-06T10:00:00.000Z',
      SECRET_ROTATION_ATTESTED_SCOPES: 'all',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(false);
    expect(result.requiredScopes).toEqual(['ai-providers', 'evolution']);
    expect(result.missingScopes).toEqual(['ai-providers', 'evolution']);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_SCOPE_ALL_FORBIDDEN' }),
    ]));
  });

  it('rejects an attestation timestamp in the future', () => {
    const result = runSecretRotationCheck({
      JWT_SECRET: 'strong-runtime-jwt-secret-with-enough-length',
      SECRET_ROTATION_ATTESTED_AT: '2026-07-06T12:00:00.001Z',
      SECRET_ROTATION_ATTESTED_SCOPES: 'core',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_ATTESTED_AT_FUTURE' }),
    ]));
  });

  it('rejects an attestation older than 90 days', () => {
    const result = runSecretRotationCheck({
      JWT_SECRET: 'strong-runtime-jwt-secret-with-enough-length',
      SECRET_ROTATION_ATTESTED_AT: '2026-04-07T11:59:59.999Z',
      SECRET_ROTATION_ATTESTED_SCOPES: 'core',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_ATTESTED_AT_EXPIRED' }),
    ]));
  });

  it('accepts an attestation exactly 90 days old', () => {
    const result = runSecretRotationCheck({
      JWT_SECRET: 'strong-runtime-jwt-secret-with-enough-length',
      SECRET_ROTATION_ATTESTED_AT: '2026-04-07T12:00:00.000Z',
      SECRET_ROTATION_ATTESTED_SCOPES: 'core',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(result.ok).toBe(true);
  });

  it('creates a sanitized runtime inventory without exposing configured values', () => {
    const result = createSecretRuntimeInventory({
      JWT_SECRET: 'runtime-jwt-value-that-must-never-appear',
      DATABASE_URL: 'postgres://runtime-db-value-that-must-never-appear',
      STRIPE_SECRET_KEY: 'stripe-runtime-value-that-must-never-appear',
      WHATSAPP_ACCESS_TOKEN: 'whatsapp-runtime-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));
    const output = JSON.stringify(result);

    expect(result.rotationGateOk).toBe(false);
    expect(result.rotationEvidenceSource).toBe('legacy-environment');
    expect(result.totals.requiredScopes).toBe(3);
    expect(result.totals.requiredConfiguredEnvKeys).toBe(4);
    expect(result.totals.requiredMissingEnvKeys).toBe(7);
    expect(result.totals.optionalConfiguredEnvKeys).toBe(0);
    expect(result.totals.optionalMissingEnvKeys).toBeGreaterThan(0);
    expect(result.scopes.find((scope) => scope.scope === 'core')).toEqual(expect.objectContaining({
      required: true,
      configuredEnvKeys: 2,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'stripe')).toEqual(expect.objectContaining({
      required: true,
      configuredEnvKeys: 1,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'meta-whatsapp')).toEqual(expect.objectContaining({
      required: true,
      configuredEnvKeys: 1,
      requiredMissingEnvKeys: 2,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'core')?.env).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'JWT_SECRET', present: true, requiredForActiveRuntime: true }),
      expect.objectContaining({ key: 'DATABASE_MIGRATION_URL', present: false, requiredForActiveRuntime: false }),
      expect.objectContaining({ key: 'REDIS_URL', present: false, requiredForActiveRuntime: true }),
    ]));
    expect(output).toContain('"JWT_SECRET"');
    expect(output).toContain('"present":true');
    expect(output).not.toContain('runtime-jwt-value');
    expect(output).not.toContain('runtime-db-value');
    expect(output).not.toContain('stripe-runtime-value');
    expect(output).not.toContain('whatsapp-runtime-value');
  });

  it('uses the persistent provider-verified ledger as the authoritative rotation status', () => {
    const inventory = createSecretRuntimeInventory({
      QDRANT_API_KEY: 'qdrant-runtime-value-that-must-never-appear',
      JWT_SECRET: 'core-runtime-value-that-must-never-appear',
    }, new Date('2026-08-13T12:00:00.000Z'));

    const result = reconcileSecretRuntimeInventoryWithLedger(inventory, {
      ok: false,
      checkedAt: '2026-08-13T12:01:00.000Z',
      requiredScopes: ['core', 'qdrant'],
      scopes: [
        { scope: 'core', status: 'missing', expiresAt: null },
        { scope: 'qdrant', status: 'provider_verified', expiresAt: '2026-11-07T00:00:00.000Z' },
      ],
      issues: [{ code: 'SECRET_ROTATION_LEDGER_SCOPE_MISSING', scope: 'core' }],
    });

    expect(result.rotationEvidenceSource).toBe('persistent-ledger');
    expect(result.checkedAt).toBe('2026-08-13T12:01:00.000Z');
    expect(result.rotationGateOk).toBe(false);
    expect(result.attestation.attestedScopes).toEqual(['qdrant']);
    expect(result.attestation.missingScopes).toEqual(['core']);
    expect(result.issues).toEqual([expect.objectContaining({
      code: 'SECRET_ROTATION_LEDGER_SCOPE_MISSING',
      target: 'core',
    })]);
    expect(JSON.stringify(result)).not.toContain('qdrant-runtime-value');
    expect(JSON.stringify(result)).not.toContain('core-runtime-value');
  });

  it('keeps local inventory usable without pretending to have persistent evidence', async () => {
    const result = await createOperationalSecretRuntimeInventory({
      JWT_SECRET: 'local-runtime-value-that-must-never-appear',
    }, new Date('2026-08-13T12:00:00.000Z'));

    expect(result.rotationEvidenceSource).toBe('legacy-environment');
    expect(result.rotationGateOk).toBe(false);
    expect(JSON.stringify(result)).not.toContain('local-runtime-value');
  });

  it('fails closed instead of falling back to legacy evidence in production', async () => {
    await expect(createOperationalSecretRuntimeInventory({
      NODE_ENV: 'production',
      JWT_SECRET: 'production-runtime-value-that-must-never-appear',
    }, new Date('2026-08-13T12:00:00.000Z'))).rejects.toThrow();
  });

  it('does not count inactive provider alternatives as required missing keys', () => {
    const active = createSecretRuntimeInventory({
      DEEPSEEK_API_KEY: 'runtime-deepseek-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));
    const ollamaOnly = createSecretRuntimeInventory({
      SOFIA_LLM_PROVIDER: 'ollama',
      DEEPSEEK_API_KEY: 'runtime-deepseek-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));

    expect(active.scopes.find((scope) => scope.scope === 'ai-providers')).toEqual(expect.objectContaining({
      required: true,
      requiredMissingEnvKeys: 0,
    }));
    expect(active.scopes.find((scope) => scope.scope === 'ai-providers')?.env).toEqual([
      expect.objectContaining({ key: 'DEEPSEEK_API_KEY', present: true, requiredForActiveRuntime: true }),
      expect.objectContaining({ key: 'OLLAMA_API_KEY', present: false, requiredForActiveRuntime: false }),
    ]);
    expect(ollamaOnly.scopes.find((scope) => scope.scope === 'ai-providers')?.env).toEqual([
      expect.objectContaining({ key: 'DEEPSEEK_API_KEY', present: true, requiredForActiveRuntime: false }),
      expect.objectContaining({ key: 'OLLAMA_API_KEY', present: false, requiredForActiveRuntime: false }),
    ]);
    expect(JSON.stringify([active, ollamaOnly])).not.toContain('runtime-deepseek-value');
  });

  it('lists the Ollama Cloud key when Sofia runs on Ollama, and auto with only Ollama does not require DeepSeek', () => {
    const ollamaCloud = {
      OLLAMA_CLOUD_URL: 'https://ollama.com',
      OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
      OLLAMA_API_KEY: 'runtime-ollama-value-that-must-never-appear',
    };
    const forced = createSecretRuntimeInventory({ SOFIA_LLM_PROVIDER: 'ollama', ...ollamaCloud }, new Date('2026-07-06T12:00:00.000Z'));
    const auto = createSecretRuntimeInventory({ SOFIA_LLM_PROVIDER: 'auto', ...ollamaCloud }, new Date('2026-07-06T12:00:00.000Z'));
    const missingCloudKey = createSecretRuntimeInventory({
      SOFIA_LLM_PROVIDER: 'ollama',
      OLLAMA_CLOUD_URL: 'https://ollama.com',
      OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
      DEEPSEEK_API_KEY: 'runtime-deepseek-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));

    for (const inventory of [forced, auto]) {
      const scope = inventory.scopes.find((item) => item.scope === 'ai-providers');
      expect(scope).toEqual(expect.objectContaining({ required: true, requiredMissingEnvKeys: 0 }));
      expect(scope?.env).toEqual([
        expect.objectContaining({ key: 'DEEPSEEK_API_KEY', present: false, requiredForActiveRuntime: false }),
        expect.objectContaining({ key: 'OLLAMA_API_KEY', present: true, requiredForActiveRuntime: true }),
      ]);
    }
    // Ollama Cloud configurado sem a chave: o inventário acusa a chave do Ollama que falta.
    expect(missingCloudKey.scopes.find((item) => item.scope === 'ai-providers')).toEqual(expect.objectContaining({ requiredMissingEnvKeys: 1 }));
    expect(JSON.stringify([forced, auto, missingCloudKey])).not.toMatch(/runtime-(ollama|deepseek)-value/);
  });

  it('does not count independent optional integrations as required missing keys', () => {
    const result = createSecretRuntimeInventory({
      GOOGLE_CLIENT_SECRET: 'runtime-google-oauth-value-that-must-never-appear',
      RESEND_API_KEY: 'runtime-resend-value-that-must-never-appear',
      SENTRY_AUTH_TOKEN: 'runtime-sentry-value-that-must-never-appear',
    }, new Date('2026-07-06T12:00:00.000Z'));
    const output = JSON.stringify(result);

    expect(result.rotationGateOk).toBe(false);
    expect(result.attestation.missingScopes).toEqual(['email', 'oauth', 'observability']);

    expect(result.scopes.find((scope) => scope.scope === 'oauth')).toEqual(expect.objectContaining({
      required: true,
      requiredMissingEnvKeys: 0,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'oauth')?.env).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'GOOGLE_CLIENT_SECRET', present: true, requiredForActiveRuntime: true }),
    ]));

    expect(result.scopes.find((scope) => scope.scope === 'email')).toEqual(expect.objectContaining({
      required: true,
      requiredMissingEnvKeys: 0,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'email')?.env).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'RESEND_API_KEY', present: true, requiredForActiveRuntime: true }),
      expect.objectContaining({ key: 'SMTP_PASSWORD', present: false, requiredForActiveRuntime: false }),
    ]));

    expect(result.scopes.find((scope) => scope.scope === 'observability')).toEqual(expect.objectContaining({
      required: true,
      requiredMissingEnvKeys: 0,
    }));
    expect(result.scopes.find((scope) => scope.scope === 'observability')?.env).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: 'GRAFANA_API_TOKEN', present: false, requiredForActiveRuntime: false }),
      expect.objectContaining({ key: 'SENTRY_AUTH_TOKEN', present: true, requiredForActiveRuntime: true }),
    ]));

    expect(output).not.toContain('runtime-google-oauth-value');
    expect(output).not.toContain('runtime-resend-value');
    expect(output).not.toContain('runtime-sentry-value');
  });

  it('creates an operator rotation plan without exposing secret values', () => {
    const result = createSecretRotationPlan({
      JWT_SECRET: 'runtime-jwt-value-that-must-never-appear',
      DATABASE_URL: 'postgres://runtime-db-value-that-must-never-appear',
      STRIPE_SECRET_KEY: 'stripe-runtime-value-that-must-never-appear',
      DEEPSEEK_API_KEY: 'deepseek-key-that-must-never-appear',
    }, new Date('2026-07-08T12:00:00.000Z'));
    const output = JSON.stringify(result);

    expect(result.rotationGateOk).toBe(false);
    expect(result.summary.requiredScopes).toBe(3);
    expect(result.summary.missingAttestationScopes).toBe(3);
    expect(result.summary.requiredMissingEnvKeys).toBe(5);
    expect(result.scopes.map((scope) => scope.scope)).toEqual(['core', 'stripe', 'ai-providers']);
    expect(result.scopes.find((scope) => scope.scope === 'ai-providers')?.env).toEqual([
      expect.objectContaining({ key: 'DEEPSEEK_API_KEY', present: true, requiredForActiveRuntime: true }),
      expect.objectContaining({ key: 'OLLAMA_API_KEY', present: false, requiredForActiveRuntime: false }),
    ]);
    expect(output).toContain('Stripe Dashboard');
    expect(output).toContain('Painel do DeepSeek');
    expect(output).toContain('JWT_SECRET');
    expect(output).not.toContain('runtime-jwt-value');
    expect(output).not.toContain('runtime-db-value');
    expect(output).not.toContain('stripe-runtime-value');
    expect(output).not.toContain('deepseek-key-that');
  });

  it('builds the operational plan from the persistent inventory source', async () => {
    const now = new Date('2026-08-13T19:00:00.000Z');
    const legacy = createSecretRuntimeInventory({
      JWT_SECRET: 'legacy-secret-that-must-not-appear',
      DATABASE_URL: 'postgresql://runtime',
      DATABASE_SCHEDULER_URL: 'postgresql://scheduler',
      REDIS_URL: 'redis://runtime',
      MINIO_SECRET_KEY: 'minio-secret',
      INTERNAL_SERVICE_TOKEN: 'internal-token',
      SECRET_ROTATION_ATTESTED_AT: now.toISOString(),
      SECRET_ROTATION_ATTESTED_SCOPES: 'core',
    }, now);
    const persistent = {
      ...legacy,
      rotationEvidenceSource: 'persistent-ledger' as const,
      rotationGateOk: false,
      attestation: {
        attestedScopes: ['qdrant'],
        missingScopes: ['core'] as const,
      },
    };

    const result = await createOperationalSecretRotationPlan(
      { NODE_ENV: 'production' },
      now,
      async () => persistent,
    );

    expect(result.attestation.attestedScopes).toEqual(['qdrant']);
    expect(result.attestation.missingScopes).toEqual(['core']);
    expect(result.summary.missingAttestationScopes).toBe(1);
    expect(result.scopes.find((scope) => scope.scope === 'core')?.status).toBe('pending-attestation');
  });
});
