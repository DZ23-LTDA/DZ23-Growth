import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export type SecretRotationScope =
  | 'core'
  | 'stripe'
  | 'meta-whatsapp'
  | 'evolution'
  | 'ai-providers'
  | 'oauth'
  | 'email'
  | 'qdrant'
  | 'observability'
  | 'web-push';

export type SecretRotationScopeRule = {
  scope: SecretRotationScope;
  envKeys: readonly string[];
  description: string;
};

export type SecretRotationCheckResult = {
  ok: boolean;
  checkedAt: string;
  requiredScopes: SecretRotationScope[];
  attestedScopes: string[];
  missingScopes: SecretRotationScope[];
  attestedAt?: string;
  issues: Array<{
    code: string;
    message: string;
    target: string;
  }>;
};

export const secretRotationScopeRules: readonly SecretRotationScopeRule[] = [
  {
    scope: 'core',
    envKeys: [
      'JWT_SECRET',
      'DATABASE_URL',
      'DATABASE_MIGRATION_URL',
      'DATABASE_SCHEDULER_URL',
      'REDIS_URL',
      'MINIO_SECRET_KEY',
      'INTERNAL_SERVICE_TOKEN',
      // F0-B7: token próprio do worker do omnichannel (rota interna de envio, modo dedicated).
      'OMNICHANNEL_WORKER_SERVICE_TOKEN',
    ],
    description: 'Core platform secrets for auth, database, redis, storage and internal service calls.',
  },
  {
    scope: 'stripe',
    envKeys: ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'],
    description: 'Stripe API and webhook secrets.',
  },
  {
    scope: 'meta-whatsapp',
    envKeys: ['META_APP_SECRET', 'WHATSAPP_APP_SECRET', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_VERIFY_TOKEN'],
    description: 'Meta app and WhatsApp Cloud API secrets.',
  },
  {
    scope: 'evolution',
    envKeys: ['EVOLUTION_API_KEY', 'EVOLUTION_WEBHOOK_SECRET'],
    description: 'Evolution API credentials and webhook secret.',
  },
  {
    scope: 'ai-providers',
    envKeys: [
      'DEEPSEEK_API_KEY',
      'OLLAMA_API_KEY',
    ],
    description: 'Sofia LLM keys of the platform (D22): DeepSeek and Ollama Cloud (OLLAMA_API_KEY).',
  },
  {
    scope: 'oauth',
    envKeys: ['GOOGLE_CLIENT_SECRET'],
    description: 'Google Workspace OAuth client secret.',
  },
  {
    scope: 'email',
    envKeys: ['RESEND_API_KEY', 'SMTP_PASSWORD'],
    description: 'Transactional e-mail and SMTP credentials.',
  },
  {
    scope: 'qdrant',
    envKeys: ['QDRANT_API_KEY'],
    description: 'Qdrant API key when Qdrant auth is enabled.',
  },
  {
    scope: 'observability',
    envKeys: ['GRAFANA_API_TOKEN', 'SENTRY_AUTH_TOKEN'],
    description: 'Private observability management credentials. Public ingest DSNs and project keys are not rotation secrets.',
  },
  {
    scope: 'web-push',
    envKeys: ['VAPID_PRIVATE_KEY'],
    description: 'Web Push private key.',
  },
] as const;

function isSet(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function parseAttestedScopes(value: string | undefined): string[] {
  if (!isSet(value)) {
    return [];
  }

  return value
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .sort();
}

const MAX_ATTESTATION_AGE_MS = 90 * 24 * 60 * 60 * 1_000;

type AttestedAtStatus = 'valid' | 'missing_or_invalid' | 'future' | 'expired';

function attestedAtStatus(value: string | undefined, now: Date): AttestedAtStatus {
  if (!isSet(value)) {
    return 'missing_or_invalid';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return 'missing_or_invalid';
  }

  const ageMs = now.getTime() - date.getTime();
  if (ageMs < 0) {
    return 'future';
  }

  return ageMs <= MAX_ATTESTATION_AGE_MS ? 'valid' : 'expired';
}

function requiredScopesFromEnv(env: NodeJS.ProcessEnv): SecretRotationScope[] {
  const scopes = new Set<SecretRotationScope>();

  for (const rule of secretRotationScopeRules) {
    if (rule.envKeys.some((key) => isSet(env[key]))) {
      scopes.add(rule.scope);
    }
  }

  return [...scopes].sort();
}

export function runSecretRotationCheck(
  env: NodeJS.ProcessEnv = process.env,
  now = new Date(),
): SecretRotationCheckResult {
  const requiredScopes = requiredScopesFromEnv(env);
  const attestedScopes = parseAttestedScopes(env.SECRET_ROTATION_ATTESTED_SCOPES);
  const missingScopes = requiredScopes.filter((scope) => !attestedScopes.includes(scope));
  const issues: SecretRotationCheckResult['issues'] = [];
  const timestampStatus = attestedAtStatus(env.SECRET_ROTATION_ATTESTED_AT, now);

  if (attestedScopes.includes('all')) {
    issues.push({
      code: 'SECRET_ROTATION_SCOPE_ALL_FORBIDDEN',
      target: 'SECRET_ROTATION_ATTESTED_SCOPES:all',
      message: 'Broad all-scope attestation is forbidden. Attest every enabled provider scope explicitly.',
    });
  }

  if (requiredScopes.length > 0 && timestampStatus === 'missing_or_invalid') {
    issues.push({
      code: 'SECRET_ROTATION_ATTESTED_AT_MISSING',
      target: 'SECRET_ROTATION_ATTESTED_AT',
      message: 'Set SECRET_ROTATION_ATTESTED_AT to a valid ISO timestamp when exposed provider secrets were rotated.',
    });
  } else if (requiredScopes.length > 0 && timestampStatus === 'future') {
    issues.push({
      code: 'SECRET_ROTATION_ATTESTED_AT_FUTURE',
      target: 'SECRET_ROTATION_ATTESTED_AT',
      message: 'SECRET_ROTATION_ATTESTED_AT cannot be in the future.',
    });
  } else if (requiredScopes.length > 0 && timestampStatus === 'expired') {
    issues.push({
      code: 'SECRET_ROTATION_ATTESTED_AT_EXPIRED',
      target: 'SECRET_ROTATION_ATTESTED_AT',
      message: 'Secret rotation attestation is older than 90 days and must be renewed.',
    });
  }

  for (const scope of missingScopes) {
    const rule = secretRotationScopeRules.find((candidate) => candidate.scope === scope);
    issues.push({
      code: 'SECRET_ROTATION_SCOPE_MISSING',
      target: `SECRET_ROTATION_ATTESTED_SCOPES:${scope}`,
      message: `${scope} requires rotation attestation because configured runtime envs indicate it is enabled. ${rule?.description ?? ''}`.trim(),
    });
  }

  return {
    ok: issues.length === 0,
    checkedAt: now.toISOString(),
    requiredScopes,
    attestedScopes,
    missingScopes,
    ...(env.SECRET_ROTATION_ATTESTED_AT ? { attestedAt: env.SECRET_ROTATION_ATTESTED_AT } : {}),
    issues,
  };
}

export function formatSecretRotationCheckResult(result: SecretRotationCheckResult): string {
  return JSON.stringify(result, null, 2);
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  const result = runSecretRotationCheck();
  const output = formatSecretRotationCheckResult(result);

  if (result.ok) {
    console.log(output);
  } else {
    console.error(output);
    process.exit(1);
  }
}
