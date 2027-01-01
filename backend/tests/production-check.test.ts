import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  formatProductionCheckResult,
  runProductionCheck,
} from '../scripts/production-check.js';
import { validEnv } from './helpers/env.js';

function productionEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return validEnv({
    NODE_ENV: 'production',
    SERVICE_VERSION: '1.0.0',
    BUILD_SHA: 'abcdef1234567890abcdef1234567890abcdef12',
    APP_PUBLIC_URL: 'https://app.dz23.com.br',
    API_PUBLIC_URL: 'https://api.dz23.com.br',
    API_INTERNAL_URL: 'http://api-dz23:3333',
    AUTH_PUBLIC_URL: 'https://auth.dz23.com.br',
    DATABASE_URL: 'postgresql://dz23_prod_user@postgres-production:5432/dz23',
    DATABASE_MIGRATION_URL: 'postgresql://dz23_migrator@postgres-production:5432/dz23',
    DATABASE_SCHEDULER_URL: 'postgresql://dz23_scheduler@postgres-production:5432/dz23',
    REDIS_URL: 'redis://redis-production:6379',
    JWT_SECRET: 'dz23-production-check-jwt-secret-with-strong-length',
    JWT_ISSUER: 'dz23-auth-production',
    JWT_AUDIENCE: 'dz23-api-production',
    MINIO_ACCESS_KEY: 'dz23ProductionCheckMinioAccessKey',
    MINIO_SECRET_KEY: 'dz23ProductionCheckMinioSecretKey',
    QDRANT_API_KEY: undefined,
    DEEPSEEK_API_KEY: 'dz23-production-check-deepseek-api-key',
    INTERNAL_SERVICE_TOKEN: 'dz23-production-check-internal-service-token',
    SECRET_ROTATION_FINGERPRINT_KEY: 'dz23-production-check-rotation-hmac-key-strong',
    ROTATION_VERIFIER_DATABASE_ROLE: 'dz23_rotation_verifier',
    ROTATION_VERIFIER_PUBLIC_KEYS_JSON: '{"oci-kms/rotation-verifier":"dz23-production-check-verifier-public-key"}',
    CORS_ORIGIN: 'https://app.dz23.com.br,https://adm.dz23.com.br',
    WEBAUTHN_ORIGIN: 'https://app.dz23.com.br',
    WEBAUTHN_ADMIN_ORIGIN: 'https://adm.dz23.com.br',
    WEBAUTHN_RP_ID: 'dz23.com.br',
    LOG_LEVEL: 'info',
    ...overrides,
  });
}

function successfulCommand(command: string, args: string[]): Promise<{
  command: string;
  ok: boolean;
  exitCode: number;
}> {
  return Promise.resolve({
    command: [command, ...args].join(' '),
    ok: true,
    exitCode: 0,
  });
}

describe('production deploy readiness check', () => {
  it('passes with a valid fake production environment', async () => {
    const result = await runProductionCheck({
      env: productionEnv(),
      now: new Date('2026-07-02T12:00:00.000Z'),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_LEDGER_KEY_MISSING' }),
    ]));
    expect(result.commands).toHaveLength(2);
  });

  it.each([['restaurado', false], ['conferindo', false], [null, false], ['liberado', true]])('only publishes over a released database (%s)', async (state, ok) => {
    const result = await runProductionCheck({
      env: productionEnv(), runCommand: successfulCommand,
      recoveryState: () => (state === null ? Promise.reject(new Error('banco fora do ar')) : Promise.resolve(state)),
    });
    expect(result.ok).toBe(ok);
    expect(result.issues.map((found) => found.code)).toEqual(ok ? [] : ['DATABASE_NOT_RELEASED']);
  });

  it('runs compiled subchecks directly without requiring npm in the hardened runtime image', async () => {
    const invocations: Array<{ command: string; args: string[] }> = [];
    const result = await runProductionCheck({
      env: productionEnv(),
      runCommand: (command, args) => {
        invocations.push({ command, args });
        return successfulCommand(command, args);
      },
    });

    expect(result.ok).toBe(true);
    expect(invocations).toEqual([
      {
        command: process.execPath,
        args: ['dist/api/src/database/migration/validate.js'],
      },
      {
        command: process.execPath,
        args: ['dist/scripts/check-production-image.js'],
      },
    ]);
  });

  it.each([
    ['sem o endereço da Administração Master', { WEBAUTHN_ADMIN_ORIGIN: undefined }, 'WEBAUTHN_ADMIN_ORIGIN'],
    ['sem o endereço do site', { WEBAUTHN_ORIGIN: undefined }, 'WEBAUTHN_ORIGIN'],
    ['sem o domínio', { WEBAUTHN_RP_ID: undefined }, 'WEBAUTHN_RP_ID'],
    ['curinga', { WEBAUTHN_ORIGIN: 'https://*.dz23.com.br' }, 'WEBAUTHN_ORIGIN', 'WEBAUTHN_ORIGIN_INVALID'],
    ['localhost', { WEBAUTHN_ADMIN_ORIGIN: 'http://localhost:5173' }, 'WEBAUTHN_ADMIN_ORIGIN', 'WEBAUTHN_ADMIN_ORIGIN_INVALID'],
    ['domínio que muitos dividem', { WEBAUTHN_RP_ID: 'com.br' }, 'WEBAUTHN_RP_ID', 'WEBAUTHN_RP_ID_TOO_BROAD'],
    ['endereço fora do domínio', { WEBAUTHN_ADMIN_ORIGIN: 'https://adm.outro.com.br' }, 'WEBAUTHN_ADMIN_ORIGIN', 'WEBAUTHN_RP_ID_ORIGIN_MISMATCH'],
    ['endereço que não pode chamar a API', { CORS_ORIGIN: 'https://app.dz23.com.br' }, 'CORS_ORIGIN', 'PASSKEY_ORIGIN_NOT_IN_CORS'],
  ] as Array<[string, NodeJS.ProcessEnv, string, string?]>)('chave de acesso: não libera a subida com %s', async (_name, overrides, target, code) => {
    const result = await runProductionCheck({ env: productionEnv(overrides), runCommand: successfulCommand });
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ target, ...(code ? { code } : {}) })]));
  });

  it('blocks go-live when the persistent rotation ledger key is required but missing', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        REQUIRE_SECRET_ROTATION_ATTESTATION: 'true',
        SECRET_ROTATION_FINGERPRINT_KEY: undefined,
      }),
      now: new Date('2026-07-02T12:00:00.000Z'),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_LEDGER_KEY_MISSING' }),
    ]));
  });

  it('blocks required rotation when verifier identity or keyring is missing', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        REQUIRE_SECRET_ROTATION_ATTESTATION: 'true',
        ROTATION_VERIFIER_DATABASE_ROLE: undefined,
        ROTATION_VERIFIER_PUBLIC_KEYS_JSON: undefined,
      }),
      runCommand: successfulCommand,
    });
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ROTATION_VERIFIER_DATABASE_ROLE_MISSING' }),
      expect.objectContaining({ code: 'ROTATION_VERIFIER_PUBLIC_KEY_MISSING' }),
    ]));
  });

  it('passes the production configuration check with the persistent ledger key', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        REQUIRE_SECRET_ROTATION_ATTESTATION: 'true',
      }),
      now: new Date('2026-07-02T12:00:00.000Z'),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SECRET_ROTATION_LEDGER_KEY_MISSING' }),
    ]));
  });

  it('fails when a production secret still uses a placeholder value', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        JWT_SECRET: 'placeholder-jwt-secret-at-least-32-chars',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'ENV_PLACEHOLDER_SECRET',
        target: 'JWT_SECRET',
      }),
    ]));
  });

  it('blocks go-live when migrations and runtime share the same PostgreSQL role', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        DATABASE_MIGRATION_URL: 'postgresql://dz23_prod_user@postgres-production:5432/dz23',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DATABASE_ROLE_SEPARATION_REQUIRED' }),
    ]));
  });

  it('fails when temporary operational secrets are present in production runtime', async () => {
    const temporaryPassword = 'temporary-platform-owner-password-never-rendered';
    const result = await runProductionCheck({
      env: productionEnv({
        PLATFORM_OWNER_PASSWORD: temporaryPassword,
      }),
      runCommand: successfulCommand,
    });
    const output = formatProductionCheckResult(result);

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'ENV_FORBIDDEN_RUNTIME_SECRET',
        target: 'PLATFORM_OWNER_PASSWORD',
      }),
    ]));
    expect(output).toContain('PLATFORM_OWNER_PASSWORD');
    expect(output).not.toContain(temporaryPassword);
  });

  it('fails closed when the checkout provider is not Stripe', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BILLING_CHECKOUT_PROVIDER: 'auto',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'BILLING_CHECKOUT_PROVIDER_INVALID',
        target: 'BILLING_CHECKOUT_PROVIDER',
      }),
    ]));
  });

  it.each(['', ' stripe ', 'STRIPE', 'stripe\n'])('rejects the checkout provider %j exactly like the API enum does', async (value) => {
    const result = await runProductionCheck({
      env: productionEnv({ BILLING_CHECKOUT_PROVIDER: value }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'BILLING_CHECKOUT_PROVIDER_INVALID', target: 'BILLING_CHECKOUT_PROVIDER' }),
    ]));
  });

  it('accepts an unset checkout provider because the API defaults it to Stripe', async () => {
    const env = productionEnv({});
    delete env.BILLING_CHECKOUT_PROVIDER;
    const result = await runProductionCheck({ env, runCommand: successfulCommand });

    expect(result.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'BILLING_CHECKOUT_PROVIDER_INVALID' }),
    ]));
  });

  it('accepts Stripe as the only checkout provider', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BILLING_CHECKOUT_PROVIDER: 'stripe',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'BILLING_CHECKOUT_PROVIDER_INVALID' }),
    ]));
  });

  it('warns when Enterprise checkout has no configured Stripe price', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BILLING_CHECKOUT_PROVIDER: 'stripe',
        STRIPE_PRICE_ENTERPRISE_MONTHLY: '',
        STRIPE_PRICE_ENTERPRISE_YEARLY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'ENTERPRISE_CHECKOUT_NOT_CONFIGURED',
        target: 'STRIPE_PRICE_ENTERPRISE_MONTHLY|STRIPE_PRICE_ENTERPRISE_YEARLY',
      }),
    ]));
  });

  it('blocks go-live when Enterprise checkout is required but has no Stripe price', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BILLING_CHECKOUT_PROVIDER: 'stripe',
        REQUIRE_ENTERPRISE_CHECKOUT: 'true',
        STRIPE_PRICE_ENTERPRISE_MONTHLY: '',
        STRIPE_PRICE_ENTERPRISE_YEARLY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'ENTERPRISE_CHECKOUT_NOT_CONFIGURED',
        target: 'STRIPE_PRICE_ENTERPRISE_MONTHLY|STRIPE_PRICE_ENTERPRISE_YEARLY',
      }),
    ]));
  });

  it('does not warn when Enterprise checkout has at least one configured Stripe price', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BILLING_CHECKOUT_PROVIDER: 'stripe',
        REQUIRE_ENTERPRISE_CHECKOUT: 'true',
        STRIPE_PRICE_ENTERPRISE_MONTHLY: 'price_enterprise_monthly_check',
        STRIPE_PRICE_ENTERPRISE_YEARLY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ENTERPRISE_CHECKOUT_NOT_CONFIGURED' }),
    ]));
    expect(result.warnings).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'ENTERPRISE_CHECKOUT_NOT_CONFIGURED' }),
    ]));
  });

  it('fails when BUILD_SHA is not the deployed Git commit hash', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BUILD_SHA: 'coolify-staging-dry-run',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'ENV_BUILD_SHA_INVALID',
        target: 'BUILD_SHA',
      }),
    ]));
  });

  it('fails closed when Sofia Enterprise is enabled without a usable LLM provider', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        OLLAMA_URL: '',
        DEEPSEEK_API_KEY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'SOFIA_LLM_NOT_CONFIGURED',
        target: 'SOFIA_LLM_PROVIDER',
      }),
    ]));
  });

  it('accepts Ollama as the production Sofia LLM provider without external AI secrets', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'ollama',
        OLLAMA_URL: 'http://ollama-dz23:11434',
        DEEPSEEK_API_KEY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('accepts Ollama Cloud as the alternative Sofia LLM without other AI secrets (D22)', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'auto',
        DEEPSEEK_API_KEY: '',
        OLLAMA_URL: '',
        OLLAMA_CLOUD_URL: 'https://ollama.com',
        OLLAMA_CLOUD_MODEL: 'qwen3.5:397b',
        OLLAMA_API_KEY: 'dz23-production-check-ollama-cloud-key',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('accepts OLLAMA_BASE_URL as a production alias for Ollama', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'ollama',
        OLLAMA_URL: '',
        OLLAMA_BASE_URL: 'http://ollama-dz23:11434',
        DEEPSEEK_API_KEY: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('fails closed when explicit Ollama provider is missing its URL', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'ollama',
        OLLAMA_URL: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'SOFIA_OLLAMA_NOT_CONFIGURED',
        target: 'OLLAMA_URL|OLLAMA_BASE_URL',
      }),
    ]));
  });

  it('fails closed when explicit Ollama provider is missing its model', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'ollama',
        OLLAMA_URL: 'http://ollama-dz23:11434',
        OLLAMA_MODEL: '',
        SOFIA_LLM_MODEL: '',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({
        code: 'SOFIA_OLLAMA_MODEL_NOT_CONFIGURED',
        target: 'OLLAMA_MODEL',
      }),
    ]));
  });

  it('does not let the DeepSeek model stand in for the Ollama model (F0-B6)', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_LLM_PROVIDER: 'ollama',
        OLLAMA_URL: 'http://ollama-dz23:11434',
        OLLAMA_MODEL: '',
        SOFIA_LLM_MODEL: 'deepseek-flash',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SOFIA_OLLAMA_MODEL_NOT_CONFIGURED', target: 'OLLAMA_MODEL' }),
    ]));
  });

  it('passes when Sofia Enterprise is explicitly disabled', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        SOFIA_ENTERPRISE_ENABLED: 'false',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'SOFIA_ENTERPRISE_DISABLED' }),
    ]));
  });

  it('accepts SOURCE_COMMIT as the build hash when Coolify keeps a stale BUILD_SHA label', async () => {
    const result = await runProductionCheck({
      env: productionEnv({
        BUILD_SHA: 'coolify-staging-dry-run',
        SOURCE_COMMIT: 'abcdef1234567890abcdef1234567890abcdef12',
      }),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('does not print secret values in the sanitized output', async () => {
    const secret = 'dz23-production-check-secret-never-rendered';
    const result = await runProductionCheck({
      env: productionEnv({
        JWT_SECRET: secret,
      }),
      runCommand: successfulCommand,
    });

    const output = formatProductionCheckResult(result);

    expect(output).not.toContain(secret);
    expect(output).not.toContain(productionEnv().DATABASE_URL);
    expect(output).toContain('ok');
  });

  it('passes in production runtime when Dockerfile metadata is not present', async () => {
    const fixture = await createRuntimeFixture();
    const result = await runProductionCheck({
      cwd: fixture,
      env: productionEnv(),
      runCommand: successfulCommand,
    });

    expect(result.ok).toBe(true);
    expect(result.issues).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DOCKERFILE_MISSING' }),
    ]));
  });
});

describe('prova de preço Stripe antes do go-live (D6b item 5)', () => {
  it('com Stripe configurado, roda stripe-price-proof e bloqueia quando ela falha', async () => {
    const invocations: string[][] = [];
    const result = await runProductionCheck({
      env: productionEnv({ STRIPE_SECRET_KEY: ['sk', 'live', 'dz23productioncheck'].join('_'), STRIPE_WEBHOOK_SECRET: ['whsec', 'dz23productioncheck'].join('_') }),
      runCommand: (command, args) => {
        invocations.push(args);
        if (args[0] === 'dist/scripts/stripe-price-proof.js') {
          return Promise.resolve({ command: [command, ...args].join(' '), ok: false, exitCode: 1 });
        }
        return successfulCommand(command, args);
      },
    });

    expect(invocations).toContainEqual(['dist/scripts/stripe-price-proof.js', '--allow-live']);
    expect(result.ok).toBe(false);
    expect(result.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'STRIPE_PRICE_PROOF_FAILED' })]));
  });

  it('sem Stripe configurado, avisa que a prova de preço não rodou', async () => {
    const result = await runProductionCheck({ env: productionEnv(), runCommand: successfulCommand });
    expect(result.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'STRIPE_PRICE_PROOF_NOT_RUN' })]));
  });
});

async function createRuntimeFixture(): Promise<string> {
  const fixture = await mkdtemp(join(tmpdir(), 'dz23-production-check-'));
  await mkdir(resolve(fixture, 'docs'), { recursive: true });
  await mkdir(resolve(fixture, 'api', 'src', 'routes'), { recursive: true });

  await writeFile(resolve(fixture, 'package.json'), JSON.stringify({
    name: '@dz23/backend',
    version: '0.1.0',
    type: 'module',
    scripts: {
      start: 'node dist/api/src/main.js',
      build: 'tsc -p tsconfig.json',
      'db:migration:validate': 'node dist/api/src/database/migration/validate.js',
      'db:migration:run': 'node dist/api/src/database/migration/runner.js',
      'platform:owner:create': 'node dist/scripts/platform-owner-create.js',
      'platform:owner:verify': 'node dist/scripts/platform-owner-verify.js',
    },
  }));
  await writeFile(resolve(fixture, 'docs', 'production-deploy-readiness.md'), '/api/health\n/api/ready\n');
  await writeFile(resolve(fixture, 'api', 'src', 'routes', 'system.ts'), 'database redis storage users credentials sessions membership companies');

  return fixture;
}
