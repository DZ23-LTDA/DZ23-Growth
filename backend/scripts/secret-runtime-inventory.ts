import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import {
  runSecretRotationCheck,
  secretRotationScopeRules,
  type SecretRotationScope,
} from './secret-rotation-check.js';
import {
  runRotationLedgerCheck,
  type RotationLedgerCheckResult,
} from './secret-rotation-ledger-check.js';

export type SecretRuntimeInventoryResult = {
  checkedAt: string;
  rotationGateOk: boolean;
  rotationEvidenceSource: 'legacy-environment' | 'persistent-ledger';
  attestation: {
    attestedAt?: string;
    attestedScopes: string[];
    missingScopes: SecretRotationScope[];
  };
  totals: {
    scopes: number;
    requiredScopes: number;
    configuredEnvKeys: number;
    missingEnvKeys: number;
    requiredConfiguredEnvKeys: number;
    requiredMissingEnvKeys: number;
    optionalConfiguredEnvKeys: number;
    optionalMissingEnvKeys: number;
  };
  scopes: Array<{
    scope: SecretRotationScope;
    required: boolean;
    description: string;
    configuredEnvKeys: number;
    missingEnvKeys: number;
    requiredMissingEnvKeys: number;
    env: Array<{
      key: string;
      present: boolean;
      requiredForActiveRuntime: boolean;
    }>;
  }>;
  issues: Array<{
    code: string;
    target: string;
    message: string;
  }>;
};

function isSet(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function activeRequiredKeysForScope(scope: SecretRotationScope, env: NodeJS.ProcessEnv): Set<string> {
  switch (scope) {
    case 'core': {
      const required = new Set([
        'JWT_SECRET',
        'DATABASE_URL',
        'DATABASE_SCHEDULER_URL',
        'REDIS_URL',
        'MINIO_SECRET_KEY',
        'INTERNAL_SERVICE_TOKEN',
      ]);
      // F0-B7: com envio pelo worker dedicado, o token próprio dele é segredo ativo.
      if (env.OMNICHANNEL_OUTBOX_DISPATCH_MODE?.trim().toLowerCase() === 'dedicated') {
        required.add('OMNICHANNEL_WORKER_SERVICE_TOKEN');
      }
      return required;
    }
    case 'stripe': {
      const required = new Set(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']);
      if (isSet(env.STRIPE_CONNECT_WEBHOOK_SECRET)) required.add('STRIPE_CONNECT_WEBHOOK_SECRET');
      return required;
    }
    case 'meta-whatsapp':
      return new Set(['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_APP_SECRET']);
    case 'evolution':
      return isSet(env.EVOLUTION_INSTANCE_DEFAULT)
        ? new Set(['EVOLUTION_API_KEY'])
        : new Set();
    case 'ai-providers': {
      // D22: a Sofia usa DeepSeek e, como alternativa, o Ollama Cloud. As duas chaves são variáveis
      // da plataforma (DEEPSEEK_API_KEY e OLLAMA_API_KEY); o Ollama próprio (OLLAMA_URL) não tem chave.
      const llmProvider = env.SOFIA_LLM_PROVIDER?.trim().toLowerCase() || 'auto';
      const ollamaCloudActive = isSet(env.OLLAMA_CLOUD_URL) || isSet(env.OLLAMA_API_KEY);
      const ollamaActive = ollamaCloudActive || isSet(env.OLLAMA_URL);
      const required = new Set<string>();
      if (llmProvider === 'deepseek') required.add('DEEPSEEK_API_KEY');
      if (llmProvider === 'ollama' && ollamaCloudActive) required.add('OLLAMA_API_KEY');
      if (llmProvider === 'auto') {
        // Sem DeepSeek, um Ollama configurado basta; sem nenhum dos dois, o DeepSeek é o padrão.
        if (isSet(env.DEEPSEEK_API_KEY) || !ollamaActive) required.add('DEEPSEEK_API_KEY');
        if (ollamaCloudActive) required.add('OLLAMA_API_KEY');
      }
      return required;
    }
    case 'oauth':
      return new Set([
        ...(isSet(env.GOOGLE_CLIENT_SECRET) ? ['GOOGLE_CLIENT_SECRET'] : []),
      ]);
    case 'email':
      return new Set([
        ...(isSet(env.RESEND_API_KEY) ? ['RESEND_API_KEY'] : []),
        ...(isSet(env.SMTP_PASSWORD) ? ['SMTP_PASSWORD'] : []),
      ]);
    case 'qdrant':
      return isSet(env.QDRANT_API_KEY) ? new Set(['QDRANT_API_KEY']) : new Set();
    case 'observability':
      return new Set([
        ...(isSet(env.GRAFANA_API_TOKEN) ? ['GRAFANA_API_TOKEN'] : []),
        ...(isSet(env.SENTRY_AUTH_TOKEN) ? ['SENTRY_AUTH_TOKEN'] : []),
      ]);
    case 'web-push':
      return new Set(['VAPID_PRIVATE_KEY']);
  }
}

export function createSecretRuntimeInventory(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): SecretRuntimeInventoryResult {
  const rotation = runSecretRotationCheck(env, now);
  let configuredEnvKeys = 0;
  let missingEnvKeys = 0;
  let requiredConfiguredEnvKeys = 0;
  let requiredMissingEnvKeys = 0;
  let optionalConfiguredEnvKeys = 0;
  let optionalMissingEnvKeys = 0;

  const scopes = secretRotationScopeRules.map((rule) => {
    const isRequired = rotation.requiredScopes.includes(rule.scope);
    const activeRequiredKeys = activeRequiredKeysForScope(rule.scope, env);
    const envEntries = rule.envKeys.map((key) => ({
      key,
      present: isSet(env[key]),
      requiredForActiveRuntime: isRequired && activeRequiredKeys.has(key),
    }));
    const configuredForScope = envEntries.filter((entry) => entry.present).length;
    const missingForScope = envEntries.length - configuredForScope;
    const requiredMissingForScope = envEntries
      .filter((entry) => entry.requiredForActiveRuntime && !entry.present)
      .length;

    configuredEnvKeys += configuredForScope;
    missingEnvKeys += missingForScope;

    if (isRequired) {
      requiredConfiguredEnvKeys += configuredForScope;
      requiredMissingEnvKeys += requiredMissingForScope;
    } else {
      optionalConfiguredEnvKeys += configuredForScope;
      optionalMissingEnvKeys += missingForScope;
    }

    return {
      scope: rule.scope,
      required: isRequired,
      description: rule.description,
      configuredEnvKeys: configuredForScope,
      missingEnvKeys: missingForScope,
      requiredMissingEnvKeys: requiredMissingForScope,
      env: envEntries,
    };
  });

  return {
    checkedAt: rotation.checkedAt,
    rotationGateOk: rotation.ok,
    rotationEvidenceSource: 'legacy-environment',
    attestation: {
      ...(rotation.attestedAt ? { attestedAt: rotation.attestedAt } : {}),
      attestedScopes: rotation.attestedScopes,
      missingScopes: rotation.missingScopes,
    },
    totals: {
      scopes: scopes.length,
      requiredScopes: rotation.requiredScopes.length,
      configuredEnvKeys,
      missingEnvKeys,
      requiredConfiguredEnvKeys,
      requiredMissingEnvKeys,
      optionalConfiguredEnvKeys,
      optionalMissingEnvKeys,
    },
    scopes,
    issues: rotation.issues,
  };
}

export function reconcileSecretRuntimeInventoryWithLedger(
  inventory: SecretRuntimeInventoryResult,
  ledger: RotationLedgerCheckResult,
): SecretRuntimeInventoryResult {
  const verifiedScopes = ledger.scopes
    .filter((entry) => entry.status === 'provider_verified')
    .map((entry) => entry.scope);
  const missingScopes = ledger.scopes
    .filter((entry) => entry.status !== 'provider_verified')
    .map((entry) => entry.scope);

  return {
    ...inventory,
    checkedAt: ledger.checkedAt,
    rotationGateOk: ledger.ok,
    rotationEvidenceSource: 'persistent-ledger',
    attestation: {
      attestedScopes: verifiedScopes,
      missingScopes,
    },
    issues: ledger.issues.map((issue) => ({
      code: issue.code,
      target: issue.scope ?? 'rotation-ledger',
      message: issue.scope
        ? `${issue.scope} does not have a current provider-verified rotation receipt in the persistent ledger.`
        : 'The persistent rotation ledger is not ready.',
    })),
  };
}

export async function createPersistentSecretRuntimeInventory(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): Promise<SecretRuntimeInventoryResult> {
  const inventory = createSecretRuntimeInventory(env, now);
  const ledger = await runRotationLedgerCheck(env);
  return reconcileSecretRuntimeInventoryWithLedger(inventory, ledger);
}

export async function createOperationalSecretRuntimeInventory(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): Promise<SecretRuntimeInventoryResult> {
  const isProduction = env.NODE_ENV === 'production';
  const hasLedgerConnection = isSet(env.DATABASE_URL) && isSet(env.SECRET_ROTATION_FINGERPRINT_KEY);

  if (!isProduction && !hasLedgerConnection) {
    return createSecretRuntimeInventory(env, now);
  }

  return createPersistentSecretRuntimeInventory(env, now);
}

export function formatSecretRuntimeInventory(result: SecretRuntimeInventoryResult): string {
  return JSON.stringify(result, null, 2);
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  createOperationalSecretRuntimeInventory().then((result) => {
    console.log(formatSecretRuntimeInventory(result));
  }).catch((error: unknown) => {
    console.error(JSON.stringify({
      rotationGateOk: false,
      rotationEvidenceSource: 'persistent-ledger',
      code: error instanceof Error ? error.message : 'SECRET_RUNTIME_INVENTORY_FAILED',
    }));
    process.exitCode = 1;
  });
}
