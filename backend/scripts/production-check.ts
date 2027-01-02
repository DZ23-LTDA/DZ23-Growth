import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

import { Client } from 'pg';

import { passkeyConfigFrom, PasskeyConfigError } from '../api/src/auth/passkeys/passkey-config.js';
import { envSchema, normalizeBuildMetadataSource } from '../api/src/config/env.js';

type CommandResult = {
  command: string;
  ok: boolean;
  exitCode: number;
};

type ProductionCheckIssue = {
  code: string;
  message: string;
  target: string;
};

type ProductionCheckResult = {
  ok: boolean;
  checkedAt: string;
  commands: CommandResult[];
  issues: ProductionCheckIssue[];
  warnings: ProductionCheckIssue[];
};

type ProductionCheckOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
  /** O banco restaurado já foi liberado? Quem roda pelo terminal sempre pergunta. */
  recoveryState?: (env: NodeJS.ProcessEnv) => Promise<string>;
  runCommand?: (command: string, args: string[], cwd: string) => Promise<CommandResult>;
};

const packageScripts = [
  'start',
  'build',
  'db:migration:validate',
  'db:migration:run',
  'platform:owner:create',
  'platform:owner:verify',
] as const;

const productionRequiredEnvKeys = [
  'NODE_ENV',
  'SERVICE_VERSION',
  'BUILD_SHA',
  'API_PUBLIC_URL',
  'APP_PUBLIC_URL',
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'DATABASE_SCHEDULER_URL',
  'REDIS_URL',
  'JWT_SECRET',
  'JWT_ISSUER',
  'JWT_AUDIENCE',
  'CORS_ORIGIN',
  'WEBAUTHN_ORIGIN',
  'WEBAUTHN_ADMIN_ORIGIN',
  'WEBAUTHN_RP_ID',
  'MINIO_INTERNAL_ENDPOINT',
  'MINIO_ENDPOINT',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'MINIO_BUCKET_DZ23_STORAGE',
  'QDRANT_URL',
  'QDRANT_INTERNAL_URL',
  'INTERNAL_SERVICE_TOKEN',
] as const;

const productionSecretEnvKeys = [
  'DATABASE_URL',
  'DATABASE_MIGRATION_URL',
  'DATABASE_SCHEDULER_URL',
  'JWT_SECRET',
  'MINIO_ACCESS_KEY',
  'MINIO_SECRET_KEY',
  'QDRANT_API_KEY',
  'INTERNAL_SERVICE_TOKEN',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'DEEPSEEK_API_KEY',
  'OLLAMA_API_KEY',
  'WHATSAPP_ACCESS_TOKEN',
  'WHATSAPP_APP_SECRET',
  'EVOLUTION_API_KEY',
  'EVOLUTION_WEBHOOK_SECRET',
] as const;

const forbiddenProductionEnvKeys = [
  'PLATFORM_OWNER_PASSWORD',
  'PLATFORM_OWNER_CREATE_CONFIRM',
  'AUTH_PASSWORD',
  'AUTH_PASSWORD_FILE',
  'E2E_AUTH_PASSWORD',
  'SMOKE_AUTH_PASSWORD',
] as const;

// D22: DeepSeek é o LLM principal da Sofia e o Ollama (Cloud ou próprio) a alternativa.
const sofiaLlmProviderKeys = {
  deepseek: 'DEEPSEEK_API_KEY',
} as const;

const sofiaAutoProviderOrder = [
  'deepseek',
  'ollama',
] as const;

type SofiaSecretBackedLlmProvider = keyof typeof sofiaLlmProviderKeys;
type SofiaLlmProvider = SofiaSecretBackedLlmProvider | 'ollama';

const readinessRequiredKeys = [
  'database',
  'redis',
  'storage',
  'users',
  'credentials',
  'sessions',
  'membership',
  'companies',
] as const;

const placeholderPattern = /(placeholder|replace-with|changeme|change-me|example|dummy|your-|<|>)/iu;
const gitShaPattern = /^[a-f0-9]{7,40}$/iu;

function runProcess(command: string, args: string[], cwd: string): Promise<CommandResult> {
  const commandLabel = [command, ...args].join(' ');
  return new Promise((resolveCommand) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        shell: false,
        stdio: 'ignore',
      });
    } catch {
      resolveCommand({
        command: commandLabel,
        ok: false,
        exitCode: 1,
      });
      return;
    }

    child.on('error', () => {
      resolveCommand({
        command: commandLabel,
        ok: false,
        exitCode: 1,
      });
    });

    child.on('close', (exitCode) => {
      resolveCommand({
        command: commandLabel,
        ok: exitCode === 0,
        exitCode: exitCode ?? 1,
      });
    });
  });
}

function issue(code: string, target: string, message: string): ProductionCheckIssue {
  return { code, target, message };
}

function hasPlaceholderValue(value: string): boolean {
  return placeholderPattern.test(value);
}

function isSet(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isOllamaUrlSet(env: NodeJS.ProcessEnv): boolean {
  return isSet(env.OLLAMA_URL) || isSet(env.OLLAMA_BASE_URL);
}

function isOllamaCloudSet(env: NodeJS.ProcessEnv): boolean {
  return isSet(env.OLLAMA_CLOUD_URL) && isSet(env.OLLAMA_CLOUD_MODEL) && hasUsableSecret(env, 'OLLAMA_API_KEY');
}

function secretLooksPlaceholder(key: string, value: string): boolean {
  if (hasPlaceholderValue(value)) {
    return true;
  }

  if (key === 'DATABASE_URL' || key === 'DATABASE_MIGRATION_URL' || key === 'DATABASE_SCHEDULER_URL') {
    try {
      const parsed = new URL(value);
      return hasPlaceholderValue(parsed.username) || hasPlaceholderValue(parsed.password);
    } catch {
      return false;
    }
  }

  return false;
}

function hasUsableSecret(env: NodeJS.ProcessEnv, key: string): boolean {
  const value = env[key];
  return isSet(value) && !secretLooksPlaceholder(key, value);
}

function selectSofiaLlmProvider(env: NodeJS.ProcessEnv): SofiaLlmProvider | undefined {
  const configured = env.SOFIA_LLM_PROVIDER;
  if (configured && configured !== 'auto' && configured !== 'disabled') {
    if (configured === 'ollama') return 'ollama';
    return configured in sofiaLlmProviderKeys ? configured as SofiaSecretBackedLlmProvider : undefined;
  }

  for (const provider of sofiaAutoProviderOrder) {
    if (provider === 'ollama') {
      if (isOllamaCloudSet(env) || (isOllamaUrlSet(env) && isSet(env.OLLAMA_MODEL))) return 'ollama';
      continue;
    }

    if (hasUsableSecret(env, sofiaLlmProviderKeys[provider])) {
      return provider;
    }
  }

  return undefined;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function validateDockerfile(cwd: string, issues: ProductionCheckIssue[]): Promise<void> {
  const dockerfilePath = resolve(cwd, 'Dockerfile');
  if (!(await fileExists(dockerfilePath))) {
    return;
  }

  const dockerfile = await readFile(dockerfilePath, 'utf8');
  if (!dockerfile.includes('NODE_ENV=production')) {
    issues.push(issue('DOCKERFILE_NODE_ENV', 'Dockerfile', 'Dockerfile must set NODE_ENV=production in the runtime image.'));
  }

  if (!dockerfile.includes('npm ci --omit=dev --omit=optional')) {
    issues.push(issue('DOCKERFILE_PROD_DEPS', 'Dockerfile', 'API runtime must exclude development and optional verifier-only dependencies.'));
  }

  if (!dockerfile.includes('node dist/api/src/database/migration/runner.js && DATABASE_URL=$DATABASE_MIGRATION_URL node dist/scripts/billing-plans-seed.js && node dist/scripts/importar-regras-fiscais.js && unset DATABASE_MIGRATION_URL && exec node dist/api/src/main.js')) {
    issues.push(issue('DOCKERFILE_START_TARGET', 'Dockerfile', 'Dockerfile must apply migrations, seed billing and load the tax rules through the migrator, and remove the migrator credential before starting Fastify.'));
  }

  const verifierStage = dockerfile.match(
    /FROM node:22-alpine(?:@sha256:[a-f0-9]{64})? AS rotation-verifier(?<stage>[\s\S]*?)\nFROM node:22-alpine(?:@sha256:[a-f0-9]{64})? AS runner/u,
  )?.groups?.stage;
  if (!verifierStage) {
    issues.push(issue('DOCKERFILE_ROTATION_VERIFIER_TARGET', 'Dockerfile', 'Dockerfile must provide the isolated Node 22 rotation-verifier target.'));
  } else {
    if (!verifierStage.includes('npm ci --omit=dev') || verifierStage.includes('--omit=optional')) {
      issues.push(issue('DOCKERFILE_ROTATION_VERIFIER_DEPS', 'Dockerfile', 'Rotation verifier must retain optional production dependencies for OCI KMS.'));
    }
    if (!verifierStage.includes('USER node')) {
      issues.push(issue('DOCKERFILE_ROTATION_VERIFIER_USER', 'Dockerfile', 'Rotation verifier must run as the non-root node user.'));
    }
    if (!verifierStage.includes('ENTRYPOINT ["node", "dist/scripts/rotation-verifier-core-run.js"]')) {
      issues.push(issue('DOCKERFILE_ROTATION_VERIFIER_ENTRYPOINT', 'Dockerfile', 'Rotation verifier must execute the compiled one-shot verifier.'));
    }
  }
}

async function validatePackageScripts(cwd: string, issues: ProductionCheckIssue[]): Promise<void> {
  const packageJson = JSON.parse(await readFile(resolve(cwd, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };

  for (const script of packageScripts) {
    if (!packageJson.scripts?.[script]) {
      issues.push(issue('PACKAGE_SCRIPT_MISSING', `package.json scripts.${script}`, `Missing required package script ${script}.`));
    }
  }
}

function validateProductionEnv(env: NodeJS.ProcessEnv, issues: ProductionCheckIssue[]): void {
  for (const key of productionRequiredEnvKeys) {
    if (!isSet(env[key])) {
      issues.push(issue('ENV_MISSING', key, `Missing required production environment variable ${key}.`));
    }
  }

  if (isSet(env.DATABASE_URL) && isSet(env.DATABASE_MIGRATION_URL) && isSet(env.DATABASE_SCHEDULER_URL)) {
    try {
      const appDatabase = new URL(env.DATABASE_URL);
      const migrationDatabase = new URL(env.DATABASE_MIGRATION_URL);
      const schedulerDatabase = new URL(env.DATABASE_SCHEDULER_URL);
      const roles = [appDatabase.username, migrationDatabase.username, schedulerDatabase.username];
      if (roles.some((role) => !role) || new Set(roles).size !== roles.length) {
        issues.push(issue(
          'DATABASE_ROLE_SEPARATION_REQUIRED',
          'DATABASE_URL',
          'Runtime, migration, and scheduler database credentials must use three different PostgreSQL roles.',
        ));
      }
    } catch {
      // URL validation is reported by envSchema below.
    }
  }

  for (const key of forbiddenProductionEnvKeys) {
    if (isSet(env[key])) {
      issues.push(issue(
        'ENV_FORBIDDEN_RUNTIME_SECRET',
        key,
        `${key} is an operational or temporary secret and must not be present in the production API runtime.`,
      ));
    }
  }

  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    for (const item of parsed.error.issues) {
      issues.push(issue('ENV_INVALID', item.path.join('.') || 'env', item.message));
    }
  }

  if (env.NODE_ENV !== 'production') {
    issues.push(issue('ENV_NODE_ENV', 'NODE_ENV', 'Production check requires NODE_ENV=production.'));
  }

  if (isSet(env.BUILD_SHA) && !gitShaPattern.test(env.BUILD_SHA.trim())) {
    issues.push(issue(
      'ENV_BUILD_SHA_INVALID',
      'BUILD_SHA',
      'BUILD_SHA must be the deployed Git commit hash in production. In Coolify, set BUILD_SHA=$SOURCE_COMMIT.',
    ));
  }

  for (const key of productionSecretEnvKeys) {
    const value = env[key];
    if (isSet(value) && secretLooksPlaceholder(key, value)) {
      issues.push(issue('ENV_PLACEHOLDER_SECRET', key, `${key} must be configured with a non-placeholder value in production.`));
    }
  }
}

async function validateProductionDocs(cwd: string, issues: ProductionCheckIssue[]): Promise<void> {
  const docsPath = resolve(cwd, 'docs', 'production-deploy-readiness.md');
  if (!(await fileExists(docsPath))) {
    issues.push(issue('DOCS_MISSING', 'docs/production-deploy-readiness.md', 'Production deploy readiness documentation is required.'));
    return;
  }

  const docs = await readFile(docsPath, 'utf8');
  for (const endpoint of ['/api/health', '/api/ready']) {
    if (!docs.includes(endpoint)) {
      issues.push(issue('DOCS_HEALTH_ENDPOINT_MISSING', endpoint, `Documentation must mention ${endpoint}.`));
    }
  }
}

async function validateReadinessContract(cwd: string, issues: ProductionCheckIssue[]): Promise<void> {
  const systemRoutes = await readFile(resolve(cwd, 'api', 'src', 'routes', 'system.ts'), 'utf8');
  for (const key of readinessRequiredKeys) {
    if (!systemRoutes.includes(key)) {
      issues.push(issue('READINESS_SERVICE_MISSING', key, `/api/ready must include ${key}.`));
    }
  }
}

function requireSofiaSecret(
  env: NodeJS.ProcessEnv,
  issues: ProductionCheckIssue[],
  key: string,
  capability: string,
): void {
  if (!hasUsableSecret(env, key)) {
    issues.push(issue(
      'SOFIA_PROVIDER_SECRET_MISSING',
      key,
      `Sofia Enterprise ${capability} requires a non-placeholder ${key}, or the provider must be disabled explicitly.`,
    ));
  }
}

function validateSofiaRuntime(
  env: NodeJS.ProcessEnv,
  issues: ProductionCheckIssue[],
  warnings: ProductionCheckIssue[],
): void {
  const sofiaEnabled = env.SOFIA_ENTERPRISE_ENABLED ?? 'true';

  if (sofiaEnabled !== 'true') {
    warnings.push(issue('SOFIA_ENTERPRISE_DISABLED', 'SOFIA_ENTERPRISE_ENABLED', 'Sofia Enterprise is disabled in this runtime.'));
    return;
  }

  const provider = selectSofiaLlmProvider(env);
  if (!provider) {
    issues.push(issue(
      'SOFIA_LLM_NOT_CONFIGURED',
      'SOFIA_LLM_PROVIDER',
      'Sofia Enterprise is enabled but no usable LLM provider secret is configured.',
    ));
  } else if (provider === 'ollama') {
    // Ollama Cloud completo (URL, modelo e chave) já basta; sem ele, exige a URL do Ollama próprio.
    if (!isOllamaCloudSet(env) && !isOllamaUrlSet(env)) {
      issues.push(issue(
        'SOFIA_OLLAMA_NOT_CONFIGURED',
        'OLLAMA_URL|OLLAMA_BASE_URL',
        'Sofia Enterprise is configured for Ollama but no Ollama URL is set.',
      ));
    }
    // O Ollama próprio usa só OLLAMA_MODEL: SOFIA_LLM_MODEL é o modelo do DeepSeek (F0-B6).
    if (!isOllamaCloudSet(env) && !isSet(env.OLLAMA_MODEL)) {
      issues.push(issue(
        'SOFIA_OLLAMA_MODEL_NOT_CONFIGURED',
        'OLLAMA_MODEL',
        'Sofia Enterprise is configured for Ollama but no Ollama model is set.',
      ));
    }
  } else {
    requireSofiaSecret(env, issues, sofiaLlmProviderKeys[provider], `LLM provider ${provider}`);
  }

  if (env.AI_MEMORY_ENABLED !== 'true') {
    warnings.push(issue('SOFIA_MEMORY_DISABLED', 'AI_MEMORY_ENABLED', 'Sofia Enterprise memory/RAG is disabled.'));
  }

  if (isSet(env.WHATSAPP_PHONE_NUMBER_ID) && !hasUsableSecret(env, 'WHATSAPP_ACCESS_TOKEN')) {
    issues.push(issue(
      'SOFIA_WHATSAPP_OUTBOUND_NOT_CONFIGURED',
      'WHATSAPP_ACCESS_TOKEN',
      'WhatsApp Meta outbound requires WHATSAPP_ACCESS_TOKEN when WHATSAPP_PHONE_NUMBER_ID is configured.',
    ));
  }

  if (isSet(env.WHATSAPP_VERIFY_TOKEN) && !hasUsableSecret(env, 'WHATSAPP_APP_SECRET')) {
    warnings.push(issue(
      'SOFIA_WHATSAPP_SIGNATURE_OPTIONAL',
      'WHATSAPP_APP_SECRET',
      'WHATSAPP_APP_SECRET is recommended so Meta webhook POST signatures are verified.',
    ));
  }

  if (isSet(env.EVOLUTION_INSTANCE_DEFAULT) && !hasUsableSecret(env, 'EVOLUTION_API_KEY')) {
    issues.push(issue(
      'SOFIA_EVOLUTION_NOT_CONFIGURED',
      'EVOLUTION_API_KEY',
      'Evolution outbound requires EVOLUTION_API_KEY when EVOLUTION_INSTANCE_DEFAULT is configured.',
    ));
  }
}

// Cobrança só pelo Stripe (D10): BILLING_CHECKOUT_PROVIDER só aceita 'stripe'.
function validateBillingCheckoutRuntime(
  env: NodeJS.ProcessEnv,
  issues: ProductionCheckIssue[],
  warnings: ProductionCheckIssue[],
): void {
  // Mesma validação do enum da API (config/env.ts): ausente vira 'stripe'; '' ou ' stripe ' a API recusa.
  const providerCheck = envSchema.shape.BILLING_CHECKOUT_PROVIDER.safeParse(env.BILLING_CHECKOUT_PROVIDER);
  const enterpriseCheckoutRequired = env.REQUIRE_ENTERPRISE_CHECKOUT === 'true';

  if (!providerCheck.success || providerCheck.data !== 'stripe') {
    issues.push(issue(
      'BILLING_CHECKOUT_PROVIDER_INVALID',
      'BILLING_CHECKOUT_PROVIDER',
      'BILLING_CHECKOUT_PROVIDER only accepts stripe; the API refuses to start with another value.',
    ));
  }

  const hasEnterpriseMonthly = isSet(env.STRIPE_PRICE_ENTERPRISE_MONTHLY);
  const hasEnterpriseYearly = isSet(env.STRIPE_PRICE_ENTERPRISE_YEARLY);
  if (!hasEnterpriseMonthly && !hasEnterpriseYearly) {
    const finding = issue(
      'ENTERPRISE_CHECKOUT_NOT_CONFIGURED',
      'STRIPE_PRICE_ENTERPRISE_MONTHLY|STRIPE_PRICE_ENTERPRISE_YEARLY',
      'Enterprise checkout is not automatic until at least one Stripe Enterprise price id is configured.',
    );

    if (enterpriseCheckoutRequired) {
      issues.push(finding);
    } else {
      warnings.push(finding);
    }
  }
}

/** Mesma regra com que a API sobe, mais o que só aparece com as telas abertas: cada endereço precisa poder chamar a API. */
function validatePasskeyOrigins(env: NodeJS.ProcessEnv, issues: ProductionCheckIssue[]): void {
  const keys = ['WEBAUTHN_ORIGIN', 'WEBAUTHN_ADMIN_ORIGIN', 'WEBAUTHN_RP_ID'] as const;
  if (!keys.every((key) => isSet(env[key]))) return;
  const [WEBAUTHN_ORIGIN, WEBAUTHN_ADMIN_ORIGIN, WEBAUTHN_RP_ID] = keys.map((key) => env[key]!.trim());
  try {
    const { origins } = passkeyConfigFrom({ NODE_ENV: 'production', WEBAUTHN_ORIGIN, WEBAUTHN_ADMIN_ORIGIN, WEBAUTHN_RP_ID });
    const allowed = (env.CORS_ORIGIN ?? '').split(',').map((item) => item.trim().replace(/\/$/u, ''));
    for (const origin of Object.values(origins)) {
      if (!allowed.includes(origin)) issues.push(issue('PASSKEY_ORIGIN_NOT_IN_CORS', 'CORS_ORIGIN', `CORS_ORIGIN must include the passkey origin ${origin}.`));
    }
  } catch (error) {
    if (!(error instanceof PasskeyConfigError)) throw error;
    issues.push(issue(error.code, error.key, 'Passkeys accept only exact https origins (site and platform admin) under a registrable WEBAUTHN_RP_ID; no wildcard, shared suffix or localhost.'));
  }
}

function validateSecretRotationAttestation(env: NodeJS.ProcessEnv, issues: ProductionCheckIssue[], warnings: ProductionCheckIssue[]): void {
  const findings = [
    !hasUsableSecret(env, 'SECRET_ROTATION_FINGERPRINT_KEY')
      ? issue('SECRET_ROTATION_LEDGER_KEY_MISSING', 'SECRET_ROTATION_FINGERPRINT_KEY', 'The persistent rotation ledger requires its dedicated HMAC key. The release gate validates provider-verified rows with npm run security:rotation.')
      : null,
    !isSet(env.ROTATION_VERIFIER_DATABASE_ROLE)
      ? issue('ROTATION_VERIFIER_DATABASE_ROLE_MISSING', 'ROTATION_VERIFIER_DATABASE_ROLE', 'Migrations require a dedicated database role for the isolated rotation verifier.')
      : null,
    !isSet(env.ROTATION_VERIFIER_PUBLIC_KEYS_JSON)
      ? issue('ROTATION_VERIFIER_PUBLIC_KEY_MISSING', 'ROTATION_VERIFIER_PUBLIC_KEYS_JSON', 'Provider verification receipts require the trusted verifier public-key ring.')
      : null,
  ].filter((finding): finding is ProductionCheckIssue => finding !== null);

  if (env.REQUIRE_SECRET_ROTATION_ATTESTATION === 'true') {
    issues.push(...findings);
  } else {
    warnings.push(...findings);
  }
}

export function formatProductionCheckResult(result: ProductionCheckResult): string {
  return JSON.stringify({
    ok: result.ok,
    checkedAt: result.checkedAt,
    commands: result.commands,
    issues: result.issues,
    warnings: result.warnings,
  }, null, 2);
}

export async function runProductionCheck(options: ProductionCheckOptions = {}): Promise<ProductionCheckResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = normalizeBuildMetadataSource(options.env ?? process.env);
  const runCommand = options.runCommand ?? runProcess;
  const issues: ProductionCheckIssue[] = [];
  const warnings: ProductionCheckIssue[] = [];

  await validateDockerfile(cwd, issues);
  await validatePackageScripts(cwd, issues);
  validateProductionEnv(env, issues);
  validateSofiaRuntime(env, issues, warnings);
  validateBillingCheckoutRuntime(env, issues, warnings);
  validatePasskeyOrigins(env, issues);
  await validateProductionDocs(cwd, issues);
  await validateReadinessContract(cwd, issues);
  validateSecretRotationAttestation(env, issues, warnings);

  for (const key of ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET']) {
    if (!isSet(env[key])) {
      warnings.push(issue('STRIPE_NOT_CONFIGURED', key, `${key} is not required until billing is enabled, but must be configured in Coolify before Stripe production use.`));
    }
  }

  if (options.recoveryState) {
    const state = await options.recoveryState(env).catch(() => 'desconhecido');
    if (state !== 'liberado') issues.push(issue('DATABASE_NOT_RELEASED', 'DATABASE_URL', `The database recovery state is "${state}". Apply the migrations and follow docs/disaster-recovery-runbook.md before publishing.`));
  }

  const commands = [
    await runCommand(process.execPath, ['dist/api/src/database/migration/validate.js'], cwd),
    await runCommand(process.execPath, ['dist/scripts/check-production-image.js'], cwd),
  ];

  for (const command of commands) {
    if (!command.ok) {
      issues.push(issue('COMMAND_FAILED', command.command, `${command.command} failed.`));
    }
  }

  // D6b: preço cobrado = preço mostrado. Com Stripe ligado, a prova é obrigatória
  // antes do go-live (só leitura de prices na Stripe; aceita a chave live aqui).
  if (isSet(env.STRIPE_SECRET_KEY)) {
    const proof = await runCommand(process.execPath, ['dist/scripts/stripe-price-proof.js', '--allow-live'], cwd);
    commands.push(proof);
    if (!proof.ok) {
      issues.push(issue(
        'STRIPE_PRICE_PROOF_FAILED',
        'STRIPE_PRICE_*',
        'Stripe prices do not match PLAN_PRICES_CENTS (amount, BRL currency or recurrence). Run npm run billing:stripe:price-proof.',
      ));
    }
  } else {
    warnings.push(issue(
      'STRIPE_PRICE_PROOF_NOT_RUN',
      'STRIPE_PRICE_*',
      'The Stripe price proof did not run because STRIPE_SECRET_KEY is not set; it is required before go-live.',
    ));
  }

  return {
    ok: issues.length === 0,
    checkedAt: (options.now ?? new Date()).toISOString(),
    commands,
    issues,
    warnings,
  };
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

export async function readRecoveryState(env: NodeJS.ProcessEnv): Promise<string> {
  const client = new Client({ connectionString: env.DATABASE_URL, ssl: env.DATABASE_SSL === 'true' ? { rejectUnauthorized: true } : false, connectionTimeoutMillis: 10_000 });
  try {
    await client.connect();
    return (await client.query<{ state: string }>('SELECT dz23_private.privacy_recovery_state() AS state')).rows[0]!.state;
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function runCli(): Promise<void> {
  const result = await runProductionCheck({ recoveryState: readRecoveryState });
  const output = formatProductionCheckResult(result);

  if (result.ok) {
    console.log(output);
    return;
  }

  console.error(output);
  process.exit(1);
}

if (isDirectExecution) {
  void runCli();
}
