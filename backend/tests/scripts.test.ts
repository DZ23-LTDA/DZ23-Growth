import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { runInfraDiagnostics } from '../scripts/infra-diagnostics.js';
import { runTestUserUpsertCommand } from '../scripts/test-user-upsert.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const migrationsDir = resolve(process.cwd(), 'api', 'src', 'database', 'migration', 'scripts');

function runNpmScript(script: string, timeout = 30_000): string {
  const executable = process.platform === 'win32' ? 'cmd.exe' : 'npm';
  const args = process.platform === 'win32'
    ? ['/d', '/s', '/c', `npm.cmd run ${script}`]
    : ['run', script];
  return execFileSync(executable, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout,
  });
}

function expectedMigrationCount(): number {
  return readdirSync(migrationsDir)
    .filter((file) => /^\d+_.+\.sql$/u.test(file))
    .length;
}

describe('CLI scripts', () => {
  it('reconciles billing with the migrator before starting the runtime role', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const main = readFileSync(resolve(process.cwd(), 'api', 'src', 'main.ts'), 'utf8');

    expect(dockerfile).toContain('DATABASE_URL=$DATABASE_MIGRATION_URL node dist/scripts/billing-plans-seed.js');
    expect(dockerfile).toContain('unset DATABASE_MIGRATION_URL && exec node dist/api/src/main.js');
    expect(main).not.toContain('reconcileBillingPlans');
    expect(main).not.toContain('SeedBillingPlansUseCase');
  });

  it('does not confuse ordinary re_ identifiers with fixed-length Resend credentials in operational logs', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'ops-evidence-preflight.mjs'), 'utf8');

    expect(script).toContain('re_[A-Za-z0-9_-]{32,}');
    expect(script).not.toContain('re_[A-Za-z0-9_-]{20,}');
    expect(script).toContain('if ($0 ~ /"level":40/) warn++');
    expect(script).toContain('if ($0 ~ /"level":(50|60)/) err++');
  });

  it('keeps production operational scripts runtime-safe', () => {
    const packageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const runtimeScripts = [
      'db:migration:status',
      'db:migration:validate',
      'db:migration:run',
      'db:seed',
      'production:check',
      'production:smoke',
      'security:rotation',
      'security:rotation-env',
      'security:rotation-plan',
      'security:rotation:verify-ai-providers',
      'security:rotation:verify-email',
      'security:rotation:verify-oauth',
      'security:runtime-inventory',
      'infra:diagnostics',
      'sofia:whatsapp:diagnostics',
      'sofia:whatsapp:smoke',
      'go-live:evidence',
      'go-live:validate',
      'openapi:generate',
      'openapi:validate',
      'billing:plans:seed',
      'billing:provisioning:verify',
      'check:production-image',
      'platform:owner:create',
      'platform:owner:create:dry-run',
      'platform:owner:upsert',
      'platform:owner:upsert:dry-run',
      'platform:owner:verify',
      'platform:owner:verify:dry-run',
      'test-user:upsert',
      'test-user:upsert:dry-run',
      'test-user:cleanup',
      'test-user:cleanup:dry-run',
    ];

    for (const script of runtimeScripts) {
      expect(packageJson.scripts[script]).toMatch(/^node dist\//u);
      expect(packageJson.scripts[script]).not.toContain('tsx');
    }
  });

  it('builds compiled operational scripts for the production image', () => {
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'production-check.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'platform-owner-create.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'platform-owner-upsert.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'platform-owner-verify.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'test-user-upsert.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'test-user-cleanup.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'billing-provisioning-verify.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'secret-rotation-plan.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'secret-rotation-ledger-check.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'rotation-verifier-ai-providers-run.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'rotation-verifier-email-run.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'rotation-verifier-oauth-run.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'secret-runtime-inventory.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'infra-diagnostics.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'sofia-whatsapp-diagnostics.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'go-live-provider-evidence.js'))).toBe(true);
    expect(existsSync(resolve(process.cwd(), 'dist', 'scripts', 'go-live-validate.js'))).toBe(true);
  });

  it('runs the backend go-live gate without requiring npm in the runtime image', () => {
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'go-live-validate.ts'), 'utf8');

    expect(script).toContain('command: process.execPath');
    expect(script).toContain("new URL('./production-check.js', import.meta.url)");
    expect(script).toContain("new URL('../api/src/database/migration/status.js', import.meta.url)");
    expect(script).toContain("new URL('./secret-rotation-ledger-check.js', import.meta.url)");
    expect(script).not.toContain("command: 'npm'");
  });

  it('keeps infra diagnostics sanitized and production-safe', () => {
    const packageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'infra-diagnostics.ts'), 'utf8');

    expect(packageJson.scripts['infra:diagnostics']).toBe('node dist/scripts/infra-diagnostics.js');
    expect(script).toContain("nativePipeline: 'available'");
    expect(script).not.toMatch(new RegExp(['n', '8n'].join(''), 'iu'));
    expect(script).toContain('EVOLUTION_DEFAULT_FALLBACK_NOT_OPEN');
    expect(script).toContain("scope: 'default-fallback'");
    expect(script).toContain('OLLAMA_UNAVAILABLE');
    expect(script).toContain('buildSofiaMultimodalInventory');
    expect(script).toContain('credentialConfigured');
    expect(script).toContain('WHATSAPP_ACCESS_TOKEN');
    expect(script).not.toMatch(new RegExp(
      String.raw`console\.log\(.*process\.env|sk-(proj|or|ant)|whsec_|rk_live_|pk_live_|EAAV|GOCSPX|glsa_|re_[A-Za-z0-9]`,
      'u',
    ));
  });

  it('labels a closed default Evolution instance as fallback instead of declaring tenant connections down', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      expect(String(input)).toContain('/instance/connectionState/legacy-default');
      return Response.json({ instance: { state: 'close' } });
    });

    const result = await runInfraDiagnostics({
      live: true,
      fetchImpl,
      env: {
        EVOLUTION_URL: 'https://evolution.example',
        EVOLUTION_API_KEY: 'secret-not-printed',
        EVOLUTION_INSTANCE_DEFAULT: 'legacy-default',
      },
    });

    expect(result.evolution).toMatchObject({
      scope: 'default-fallback',
      connection: { state: 'close', ok: false },
    });
    expect(result.warnings).toContainEqual(expect.objectContaining({
      code: 'EVOLUTION_DEFAULT_FALLBACK_NOT_OPEN',
      target: 'EVOLUTION_INSTANCE_DEFAULT',
    }));
    expect(JSON.stringify(result)).not.toContain('secret-not-printed');
    expect(result.warnings.find((warning) => warning.code === 'EVOLUTION_DEFAULT_FALLBACK_NOT_OPEN')?.message)
      .toContain('Tenant-managed instances are independent');
  });

  it('reports Sofia media readiness as booleans without leaking provider secrets (text only, F0-B5b)', async () => {
    const result = await runInfraDiagnostics({
      live: false,
      env: {
        STORAGE_PROVIDER: 'minio',
        MINIO_ENDPOINT: 'https://storage.internal',
        MINIO_ACCESS_KEY: 'secret-minio-access',
        MINIO_SECRET_KEY: 'secret-minio-secret',
        MINIO_BUCKET_DZ23_STORAGE: 'dz23-storage',
        WHATSAPP_ACCESS_TOKEN: 'secret-whatsapp-token',
      },
    });

    expect(Object.keys(result.sofia.multimodal).sort()).toEqual(['mediaStorage', 'metaMediaFetch', 'text']);
    expect(result.sofia.multimodal.text).toEqual({ provider: 'native-text', ready: true });
    expect(result.sofia.multimodal.mediaStorage.configured).toBe(true);
    expect(result.sofia.multimodal.metaMediaFetch.credentialConfigured).toBe(true);
    expect(JSON.stringify(result)).not.toMatch(/secret-minio|secret-whatsapp/u);
  });

  it('does not copy Dockerfile metadata into the production runtime image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');

    expect(dockerfile).not.toContain('COPY Dockerfile ./');
    expect(dockerfile.match(/apk upgrade --no-cache/gu)).toHaveLength(3);
  });

  it('defines a conservative local API liveness probe only on the runner image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const runner = dockerfile.slice(dockerfile.indexOf(' AS runner'));

    expect(runner).toContain('HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3');
    expect(runner).toContain("fetch('http://127.0.0.1:3333/api/health')");
    expect(runner).not.toMatch(/HEALTHCHECK[^\n]*(?:api\.dz23\.com\.br|\/api\/ready|https:\/\/)/u);
    expect(dockerfile.slice(0, dockerfile.indexOf(' AS runner'))).not.toContain('HEALTHCHECK');
  });

  it('keeps production build metadata available in the runtime image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');

    expect(dockerfile).toContain('ARG SERVICE_VERSION=');
    expect(dockerfile).toContain('ARG SOURCE_COMMIT=');
    expect(dockerfile).toContain('ARG BUILD_SHA=');
    expect(dockerfile).toContain('ENV SERVICE_VERSION=${SERVICE_VERSION}');
    expect(dockerfile).toContain('ENV SOURCE_COMMIT=${SOURCE_COMMIT}');
    expect(dockerfile).toContain('ENV BUILD_SHA=${BUILD_SHA}');
  });

  it('isolates OCI KMS dependencies in a non-root one-shot verifier image', () => {
    const dockerfile = readFileSync(resolve(process.cwd(), 'Dockerfile'), 'utf8');

    expect(dockerfile).toMatch(/^FROM node:22-alpine@sha256:[0-9a-f]{64} AS rotation-verifier$/mu);
    expect(dockerfile).toContain('ENTRYPOINT ["node", "dist/scripts/rotation-verifier-core-run.js"]');
    expect(dockerfile).toContain('npm ci --omit=dev --omit=optional');
    const verifierStage = dockerfile.match(/FROM node:22-alpine@sha256:[0-9a-f]{64} AS rotation-verifier(?<stage>[\s\S]*?)\nFROM node:22-alpine@sha256:[0-9a-f]{64} AS runner/u)?.groups?.stage;
    expect(verifierStage).toContain('apk upgrade --no-cache');
    expect(verifierStage).toContain('npm ci --omit=dev');
    expect(verifierStage).not.toContain('--omit=optional');
    expect(verifierStage).toContain('USER node');
  });

  it('ships a hardened one-shot runner for provider rotation verification', () => {
    const runner = readFileSync(resolve(repoRoot, 'infra', 'rotation-verifier', 'run-one-shot.sh'), 'utf8');

    expect(runner).toContain('Verifier image must be pinned by registry digest or immutable local sha256 image id.');
    expect(runner).toContain('|sha256:????????????????????????????????????????????????????????????????)');
    expect(runner).toContain('Verifier env file must not be readable or writable by group or other users.');
    expect(runner).toContain('--read-only');
    expect(runner).toContain('--cap-drop ALL');
    expect(runner).toContain('--security-opt no-new-privileges:true');
    expect(runner).toContain('--pids-limit 128');
    expect(runner).toContain('--memory 512m');
    expect(runner).toContain('--cpus 1');
    expect(runner).toContain('observability|web-push');
    expect(runner).toContain('qdrant|observability)');
    expect(runner).not.toMatch(new RegExp(['n', '8n'].join(''), 'iu'));
    expect(runner).not.toContain('set -x');
  });

  it('builds the rotation verifier only from the backend context and validates its identity', () => {
    const builder = readFileSync(resolve(repoRoot, 'infra', 'rotation-verifier', 'build-image.sh'), 'utf8');

    expect(builder).toContain('backend_context="$repo_root/backend"');
    expect(builder).toContain('--file "$dockerfile"');
    expect(builder).toContain('"$backend_context"');
    expect(builder).not.toContain('\n  "$repo_root"\n');
    expect(builder).toContain('expected_image_tag="dz23-rotation-verifier:$source_commit"');
    expect(builder).toContain('platform web-push');
    expect(builder).toContain('rotation-verifier-${runner}-run.js');
    expect(builder).toContain('org.opencontainers.image.revision=$source_commit');
    expect(builder).toContain("image_user=\"$(docker image inspect");
    expect(builder).toContain('if [ "$image_user" != "node" ]');
    expect(builder).not.toContain('set -x');
  });

  it('pins and hardens the self-hosted Qdrant runtime without publishing a host port', () => {
    const compose = readFileSync(resolve(repoRoot, 'infra', 'qdrant', 'compose.production.yml'), 'utf8');

    expect(compose).toContain('qdrant/qdrant@sha256:75eab8c4ba42096724fdcfde8b4de0b5713d529dde32f285a1f86fdcb2c9e50c');
    expect(compose).toContain('read_only: true');
    expect(compose).toContain('no-new-privileges:true');
    expect(compose).toContain('- ALL');
    expect(compose).toContain('/opt/dz23/qdrant/production.yaml:/qdrant/config/production.yaml:ro');
    expect(compose).toContain("com.dz23.security.auth: api-key");
    expect(compose).toContain('- /usr/bin/bash');
    expect(compose).not.toMatch(/^\s*ports:/mu);
    expect(compose).not.toMatch(/api_key:\s*[^\s]/u);
  });

  it('validates env examples through npm script', () => {
    expect(runNpmScript('env:validate:examples')).toContain('Validated 4 environment example files.');
  });

  it('runs migration status script', () => {
    expect(runNpmScript('db:migration:status')).toContain(`"total": ${expectedMigrationCount()}`);
  });

  it('runs migration validate script', () => {
    expect(runNpmScript('db:migration:validate')).toContain('"valid": true');
  });

  it('validates the committed backend OpenAPI artifact', () => {
    expect(runNpmScript('openapi:validate', 60_000)).toContain('"ok": true');
  }, 65_000);

  it('runs empty seed script', () => {
    expect(runNpmScript('db:seed')).toContain('"enabled": false');
  });

  it('exposes a final go-live validation gate without embedding secrets', () => {
    const rootPackageJson = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(repoRoot, 'scripts', 'go-live-validate.mjs'), 'utf8');
    const drEvidencePolicy = readFileSync(resolve(repoRoot, 'scripts', 'dr-evidence-policy.mjs'), 'utf8');

    expect(rootPackageJson.scripts['go-live:validate']).toBe('node scripts/go-live-validate.mjs');
    expect(script).toContain('AUTH_EMAIL');
    expect(script).toContain('AUTH_PASSWORD');
    expect(script).toContain('AUTH_PASSWORD_FILE');
    expect(script).toContain('provider-verified secret rotation ledger');
    expect(script).toContain('Persistent secret rotation ledger');
    expect(script).toContain('GO_LIVE_REQUIRED_ROTATION_SCOPES');
    expect(script).toContain('CHECKOUT_SESSION_ID');
    expect(script).toContain('WHATSAPP_MESSAGE_ID');
    expect(script).toContain('WHATSAPP_PROVIDER');
    expect(script).toContain('GO_LIVE_ENTERPRISE_CHECKOUT_MODE');
    expect(script).toContain('DR_RESTORE_REHEARSAL_AT');
    expect(script).toContain('DR_RESTORE_REHEARSAL_SCOPES');
    expect(script).toContain('DR_RESTORE_REHEARSAL_ARTIFACT');
    expect(script).toContain('readRuntimeRotationRequirements');
    expect(script).toContain('Runtime required rotation scopes');
    expect(script).toContain('printRotationGuidance');
    expect(script).toContain('runtime-derived via security:rotation');
    expect(script).toContain('provider-origin go-live evidence');
    expect(script).toContain('validateEnterpriseCheckoutMode');
    expect(script).toContain('Enterprise self-service checkout requires a Stripe Enterprise monthly or yearly price');
    expect(script).toContain('validateDrRestoreAttestation');
    expect(script).toContain('GO_LIVE_REQUIRED_DR_RESTORE_SCOPES');
    expect(drEvidencePolicy).toContain('looksSensitive');
    expect(drEvidencePolicy).toContain('DR_RESTORE_REHEARSAL_ARTIFACT_UNSAFE');
    expect(script).toContain('childProcessInvocation');
    expect(script).toContain('childProcessEnv');
    expect(script).not.toContain('SECRET_ROTATION_ATTESTED_SCOPES');
    expect(script).not.toContain('meta-whatsapp');
    expect(script).toContain('REQUIRE_ENTERPRISE_CHECKOUT');
    expect(script).toContain('production:smoke');
    expect(script).not.toMatch(/sk-(proj|or|ant)|whsec_|rk_live_|pk_live_|EAAV|GOCSPX|glsa_|re_[A-Za-z0-9]/u);
  });

  it('keeps public and ops go-live blockers fail-closed without printing secrets', () => {
    const publicSmoke = readFileSync(resolve(repoRoot, 'scripts', 'qa-public-safe-smoke.mjs'), 'utf8');
    const publicSiteSmoke = readFileSync(resolve(repoRoot, 'scripts', 'public-site-smoke.mjs'), 'utf8');
    const preflight = readFileSync(resolve(repoRoot, 'scripts', 'go-live-preflight.mjs'), 'utf8');
    const opsEvidence = readFileSync(resolve(repoRoot, 'scripts', 'ops-evidence-preflight.mjs'), 'utf8');
    const drEvidencePolicy = readFileSync(resolve(repoRoot, 'scripts', 'dr-evidence-policy.mjs'), 'utf8');

    expect(publicSmoke).toContain('SMOKE_REQUIRE_ENTERPRISE_CHECKOUT');
    expect(publicSmoke).toContain('REQUIRE_ENTERPRISE_CHECKOUT');
    expect(publicSmoke).toContain('Enterprise self-service checkout requires a Stripe Enterprise monthly or yearly price');
    expect(publicSmoke).toContain('enterprise=${enterpriseCheckoutReady ? "self-service" : "manual-or-unconfigured"}');
    expect(publicSiteSmoke).toContain('googleIdentityCspCheck("app Google Identity CSP"');
    expect(publicSiteSmoke).toContain('googleAuthConfigCheck("google auth config"');
    expect(publicSiteSmoke).toContain('https://accounts.google.com');
    expect(publicSiteSmoke).toContain('Google client secret must not be public');

    expect(preflight).toContain('exact CHECKOUT_SESSION_ID');
    expect(preflight).toContain('exact WHATSAPP_MESSAGE_ID and WHATSAPP_PROVIDER');
    expect(preflight).toContain('DR restore rehearsal attestation');

    expect(opsEvidence).toContain('dr restore rehearsal attestation');
    expect(opsEvidence).toContain('DR_RESTORE_REHEARSAL_AT');
    expect(opsEvidence).toContain('DR_RESTORE_REHEARSAL_SCOPES');
    expect(opsEvidence).toContain('DR_RESTORE_REHEARSAL_ARTIFACT');
    expect(opsEvidence).toContain('GO_LIVE_REQUIRED_DR_RESTORE_SCOPES');
    expect(drEvidencePolicy).toContain('DR_RESTORE_REHEARSAL_ARTIFACT_UNSAFE');
    expect(drEvidencePolicy).toContain('looksSensitive');
    expect(opsEvidence).toContain('node dist/scripts/production-check.js');
    expect(opsEvidence).toContain('node dist/api/src/database/migration/status.js');
    expect(opsEvidence).not.toContain('docker exec ${shellQuote(apiContainer)} npm run');
    expect(opsEvidence).toContain('sudo -n gzip -t "$latest/$dump"');
    expect(opsEvidence).toContain("sudo -n sh -c 'cd \"$1\" && sha256sum -c SHA256SUMS");
    expect(opsEvidence).toContain('sudo -n test -f');
    expect(opsEvidence).toContain('LOG_CREDENTIAL_LIKE_LINES_PRESENT');
    expect(opsEvidence).not.toContain('|SECRET|TOKEN|PASSWORD|AUTHORIZATION|API[_-]?KEY|DATABASE_URL|JWT_SECRET|PRIVATE_KEY');
    expect(opsEvidence).not.toMatch(/console\.log\(.*process\.env|console\.log\(.*DATABASE_URL|console\.log\(.*SECRET|console\.log\(.*TOKEN|console\.log\(.*PASSWORD|console\.log\(.*API[_-]?KEY/iu);
  });

  it('exposes provider-origin go-live evidence without leaking sensitive values', () => {
    const rootPackageJson = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const backendPackageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'go-live-provider-evidence.ts'), 'utf8');
    const queries = readFileSync(resolve(process.cwd(), 'scripts', 'go-live-provider-evidence.queries.ts'), 'utf8');

    expect(rootPackageJson.scripts['go-live:evidence']).toBe('npm --prefix backend run go-live:evidence');
    expect(backendPackageJson.scripts['go-live:evidence']).toBe('node dist/scripts/go-live-provider-evidence.js');
    // F0-B7: o banco das evidências é o do migrador (evidence-database-url.test.ts).
    expect(script).toContain('readEvidenceDatabaseUrl(process.env)');
    expect(script).toContain('collectBillingEvidence');
    expect(script).toContain('collectWhatsappEvidence');
    expect(script).toContain('--scope');
    expect(script).toContain("EVIDENCE_SCOPE_BILLING");
    expect(script).toContain("EVIDENCE_SCOPE_WHATSAPP");
    expect(script).toContain('maskEmail');
    expect(script).toContain('maskPhoneish');
    expect(script).toContain('maskId');
    expect(script).toContain('setupTokenHashOnly');
    expect(script).toContain('COALESCE(');
    expect(script).toContain("subscriptions.status IN ('active', 'trialing')");
    expect(queries).toContain("WHERE stripe_event_id LIKE 'evt\\\\_%'");
    expect(queries).toContain("metadata ->> 'checkoutSessionId'");
    expect(queries).not.toMatch(/ILIKE/u);
    expect(script).toContain('buildWebhookEventsQuery');
    expect(script).toContain('readEvidenceScope');
    expect(script).toContain('nextProofNeeded');
    expect(script).toContain('queryWorkspaceWhatsappEvidence');
    expect(script).toContain('anchor.raw_event_hash');
    expect(script).toContain("anchor.direction = 'in'");
    expect(script).toContain("provider IN ('meta_whatsapp', 'evolution')");
    expect(script).toContain('WHATSAPP_EVIDENCE_PROVIDER_INVALID');
    expect(script).not.toContain("provider IN ('meta_whatsapp', 'evolution', 'web_chat')");
    expect(script).not.toMatch(/console\.log\(.*DATABASE_URL|setup\.token|accessToken|refreshToken|passwordHash|refreshTokenHash/u);
    expect(script).not.toMatch(/sk-(proj|or|ant)|whsec_|rk_live_|pk_live_|EAAV|GOCSPX|glsa_|re_[A-Za-z0-9]/u);
  });

  it('exposes Sofia WhatsApp diagnostics by provider and channel without leaking sensitive values', () => {
    const backendPackageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'sofia-whatsapp-diagnostics.ts'), 'utf8');

    expect(backendPackageJson.scripts['sofia:whatsapp:diagnostics']).toBe('node dist/scripts/sofia-whatsapp-diagnostics.js');
    expect(script).toContain('DATABASE_URL_REQUIRED');
    expect(script).toContain('channel_routing');
    expect(script).toContain('sofia_conversation_log');
    expect(script).toContain('buildMetaConfigStatus');
    expect(script).toContain('buildEvolutionConfigStatus');
    expect(script).toContain('readEvolutionInstanceStatus');
    expect(script).toContain('readEvolutionWebhookStatus');
    expect(script).toContain('parseEvolutionConnectionState');
    expect(script).toContain('parseEvolutionWebhookStatus');
    expect(script).toContain('providerConfigured');
    expect(script).toContain('instanceOpen');
    expect(script).toContain('webhookConfigured');
    expect(script).toContain('qrPairingRequired');
    expect(script).toContain('operatorAction');
    expect(script).toContain('reconnect_or_scan_qr');
    expect(script).toContain('lastInbound');
    expect(script).toContain('lastOutbound');
    expect(script).toContain('nextChecks');
    expect(script).toContain('WHATSAPP_ACCESS_TOKEN');
    expect(script).toContain('EVOLUTION_API_KEY');
    expect(script).toContain('x-dz23-webhook-secret');
    expect(script).toContain("return { checked: false, open: null, state: 'not_checked' }");
    expect(script).toContain("return { found: false, status: 'missing' }");
    expect(script).toContain('configured(value: string | undefined)');
    expect(script).not.toContain('AS message_text');
    expect(script).not.toContain('messageText:');
    expect(script).not.toContain("data -> 'messages' AS");
    expect(script).not.toContain('console.log(process.env');
    expect(script).not.toContain('console.error(error');
    expect(script).not.toMatch(/console\.log\(.*(?:DATABASE_URL|process\.env|SECRET|TOKEN|PASSWORD|API[_-]?KEY)/iu);
    expect(script).not.toMatch(/console\.error\(.*(?:DATABASE_URL|process\.env|SECRET|TOKEN|PASSWORD|API[_-]?KEY)/iu);
    expect(script).not.toMatch(/sk-(proj|or|ant)|whsec_|rk_live_|pk_live_|EAAV|GOCSPX|glsa_|re_[A-Za-z0-9]/u);
  });

  it('exposes a safe Sofia WhatsApp smoke that separates provider, route, delivery and inbox failures', () => {
    const backendPackageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'sofia-whatsapp-smoke.ts'), 'utf8');

    expect(backendPackageJson.scripts['sofia:whatsapp:smoke']).toBe('node dist/scripts/sofia-whatsapp-smoke.js');
    expect(script).toContain('readEvidenceDatabaseUrl(process.env)'); // F0-B7: banco do migrador
    expect(script).toContain('channel_routing');
    expect(script).toContain('sofia_conversation_log');
    expect(script).toContain('sofia_human_queue');
    expect(script).toContain('workspace_records');
    expect(script).toContain('meta_webhook_delivery');
    expect(script).toContain('evolution_webhook_delivery');
    expect(script).toContain('native_sofia_delivery');
    expect(script).toContain('workspace_records_whatsapp_inbox');
    expect(script).toContain('DZ23_API_URL');
    expect(script).toContain('DZ23_ADMIN_BEARER');
    expect(script).toContain('--check-meta-unsigned');
    expect(script).toContain('signatureValidationConfigured');
    expect(script).toContain('deliveryFailureReasons');
    expect(script).toContain('deliveryReasonCode');
    expect(script).toContain('operatorAction');
    expect(script).toContain('runtimeProviderReady');
    expect(script).toContain('EVOLUTION_NOT_OPEN');
    expect(script).toContain('route_missing');
    expect(script).toContain('not_company_scoped');
    expect(script).toContain('auto_reply_disabled');
    expect(script).toContain('provider_not_open');
    expect(script).toContain('delivery_failed');
    expect(script).toContain('inbox_sync_skipped');
    expect(script).toContain('waiting_for_real_inbound');
    expect(script).toContain('proof_complete_for_message');
    expect(script).toContain('connectionState=open');
    expect(script).toContain('one real external customer message');
    expect(script).toContain('<provider-message-id>');
    expect(script).not.toContain('AS message_text');
    expect(script).not.toContain('messageText:');
    // F0-B3/B6: o segredo do webhook de automação externa removida não volta (nome montado por partes).
    expect(script).not.toContain(['N', '8N_WEBHOOK_SECRET'].join(''));
    expect(script).not.toMatch(new RegExp(['n', '8n'].join(''), 'iu'));
    expect(script).not.toContain('contact_wa_id AS');
    expect(script).not.toMatch(/console\.log\(.*DZ23_ADMIN_BEARER|console\.log\(.*DATABASE_URL|accessToken|refreshToken|passwordHash|refreshTokenHash/u);
    expect(script).not.toMatch(/sk-(proj|or|ant)|whsec_|rk_live_|pk_live_|EAAV|GOCSPX|glsa_|re_[A-Za-z0-9]/u);
  });

  it('keeps the production route audit resilient to navigation failures', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'production-route-audit.mjs'), 'utf8');

    expect(script).toContain('serviceWorkers: "block"');
    expect(script).toContain('Service Worker registration blocked by Playwright');
    expect(script).toContain('navigateForAudit');
    expect(script).toContain('window.history.pushState');
    expect(script).toContain('window.dispatchEvent(new PopStateEvent("popstate"))');
    expect(script).toContain('route navigation failed');
    expect(script).toContain('severity: "HIGH"');
    expect(script).toContain('type: "navigation"');
    expect(script).toContain('return {');
    expect(script).toContain('ok: false');
  });

  it('diagnoses browser CORS request failures with a safe preflight recheck', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'production-route-audit.mjs'), 'utf8');

    expect(script).toContain('pendingDiagnostics');
    expect(script).toContain('await Promise.allSettled(pendingDiagnostics)');
    expect(script).toContain('has been blocked by CORS policy');
    expect(script).toContain('shouldDiagnoseCorsPreflight');
    expect(script).toContain('addCorsAwareRequestFailure');
    expect(script).toContain('checkCorsPreflight');
    expect(script).toContain('method: "OPTIONS"');
    expect(script).toContain('Access-Control-Request-Method');
    expect(script).toContain('Access-Control-Request-Headers');
    expect(script).toContain('requestfailed-transient');
    expect(script).toContain('CORS preflight recheck passed');
    expect(script).toContain('CORS preflight recheck failed');
    expect(script).toContain('"cookie"');
    expect(script).not.toMatch(/Authorization:\s*`Bearer|Cookie:/u);
  });

  it('keeps the production route audit resilient to scoped login fallback responses', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'production-route-audit.mjs'), 'utf8');

    expect(script).toContain('loginStatuses');
    expect(script).toContain('recordLoginResponse');
    expect(script).toContain('targetPage.on("response", recordLoginResponse)');
    expect(script).toContain('targetPage.off("response", recordLoginResponse)');
    expect(script).toContain('targetPage.waitForLoadState("networkidle"');
    expect(script).toContain('await delay(1_000)');
    expect(script).toContain('!loginStatuses.includes(200)');
    expect(script).not.toContain('login failed with HTTP');
  });

  it('allows non-runtime test changes when comparing public API build versions', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'public-version-smoke.mjs'), 'utf8');
    const policy = readFileSync(resolve(repoRoot, 'scripts', 'lib', 'public-version-policy.mjs'), 'utf8');

    expect(script).toContain('API_STRICT_BUILD_MATCH');
    expect(script).toContain('API_ALLOW_NON_API_RUNTIME_AHEAD');
    expect(script).toContain('API_ALLOW_NON_API_RUNTIME_AHEAD !== "false"');
    expect(script).toContain('fetchVersionWithRetry');
    expect(script).toContain('isTransientStatus');
    expect(script).toContain('[502, 503, 504]');
    expect(script).toContain('isNonApiRuntimePath');
    expect(policy).toContain('file.startsWith("backend/tests/")');
    // F0-B6: o app mobile saiu; apps/ deixa de ser caminho "sem runtime da API".
    expect(policy).not.toContain('apps/mobile');
    expect(policy).toContain('file.startsWith("src/")');
    expect(policy).toContain('file.startsWith("public/")');
    expect(policy).toContain('file.startsWith("scripts/")');
    expect(policy).toContain('file.startsWith("backend/docs/")');
    expect(policy).toContain('file === "nginx.conf"');
  });

  it('keeps public smoke resilient to rolling-update gateway errors', () => {
    const script = readFileSync(resolve(repoRoot, 'scripts', 'public-site-smoke.mjs'), 'utf8');

    expect(script).toContain('SMOKE_RETRIES');
    expect(script).toContain('isRetryableFailure');
    expect(script).toContain('[502, 503, 504]');
    expect(script).toContain('versioned asset request failed');
    expect(script).toContain('invalidLoginOrigin: "https://app.dz23.com.br"');
    expect(script).toContain('canonicalRedirectCheck("marketing private route"');
    expect(script).toContain('canonicalRedirectCheck("apex private route"');
    expect(script).not.toContain('id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app');
    expect(script).not.toContain('"http://localhost:8080"');
    expect(script).not.toContain('"http://localhost:5173"');
  });

  it('keeps authenticated E2E and real Starter signup behind explicit opt-in envs', () => {
    const rootPackageJson = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const smokeWrapper = readFileSync(resolve(repoRoot, 'scripts', 'e2e-production-smoke.mjs'), 'utf8');
    const smokeSpec = readFileSync(resolve(repoRoot, 'e2e', 'smoke.spec.ts'), 'utf8');
    const usersWrapper = readFileSync(resolve(repoRoot, 'scripts', 'e2e-authenticated-users.mjs'), 'utf8');
    const usersSpec = readFileSync(resolve(repoRoot, 'e2e', 'authenticated-users.spec.ts'), 'utf8');
    const authenticatedSmoke = readFileSync(resolve(repoRoot, 'scripts', 'authenticated-production-smoke.mjs'), 'utf8');
    const tenantBoundarySpec = readFileSync(resolve(repoRoot, 'e2e', 'cross-tenant-production.spec.ts'), 'utf8');
    const playwrightConfig = readFileSync(resolve(repoRoot, 'playwright.config.ts'), 'utf8');

    expect(rootPackageJson.scripts['smoke:e2e:prod']).toBe('node scripts/e2e-production-smoke.mjs');
    expect(smokeWrapper).toContain('E2E_AUTH_EMAIL');
    expect(smokeWrapper).toContain('E2E_AUTH_PASSWORD_FILE');
    expect(smokeWrapper).toContain('Dry run only. No browser test was executed.');
    expect(smokeWrapper).toContain('Production E2E smoke configuration:');
    expect(smokeWrapper).not.toMatch(/console\.(log|error)\([^)]*(process\.env\.E2E_AUTH_PASSWORD|resolvePassword\(\))/u);
    expect(smokeWrapper).not.toMatch(/sk-(proj|or|ant)|whsec_|rk_live_|pk_live_/u);
    expect(smokeWrapper).toContain('E2E_PROJECTS');
    expect(usersWrapper).toContain('E2E_PROJECTS');
    expect(smokeWrapper).not.toContain('E2E_AUTH_PASSWORD: resolvePassword()');
    expect(usersWrapper).not.toContain('E2E_ADMIN_PASSWORD: resolvePassword(');
    expect(usersWrapper).not.toContain('E2E_TEST_PASSWORD: resolvePassword(');
    expect(usersWrapper).toContain('e2e/cross-tenant-production.spec.ts');
    expect(tenantBoundarySpec).toContain('/api/dashboard/summary');
    expect(tenantBoundarySpec).toContain('"x-tenant-id": foreignTenantId');
    expect(smokeSpec).toContain('E2E_AUTH_PASSWORD_FILE');
    expect(usersSpec).toContain('E2E_ADMIN_PASSWORD_FILE');
    expect(usersSpec).toContain('E2E_TEST_PASSWORD_FILE');
    expect(authenticatedSmoke).toContain('professionalMonthly?.checkout?.environment === "test"');
    expect(authenticatedSmoke).toContain('not_executed_live_or_unknown_provider');
    expect(usersSpec).toContain('environment !== "test"');
    expect(smokeSpec).toContain('checkoutEnvironment !== "test"');
    expect(playwrightConfig).toContain('name: "chromium"');
    expect(playwrightConfig).toContain('name: "mobile-chromium"');
    expect(playwrightConfig).toContain('name: "tablet-chromium"');
    expect(playwrightConfig).toContain('devices["Pixel 7"]');
    expect(playwrightConfig).toContain('devices["Galaxy Tab S9"]');
    expect(playwrightConfig).toContain('process.env.E2E_LOCAL_PORT');
    expect(playwrightConfig).toContain('http://127.0.0.1:${localPort}');
    expect(playwrightConfig).toContain('reuseExistingServer: false');
    expect(smokeSpec).toContain('E2E_RUN_PUBLIC_SIGNUP === "true"');
    expect(smokeSpec).toContain('Set E2E_RUN_PUBLIC_SIGNUP=true to create a real public Starter checkout session.');
    expect(smokeSpec).toContain('Set E2E_AUTH_EMAIL and E2E_AUTH_PASSWORD to run real staging auth smoke.');
  });

  it('keeps billing provisioning final verification explicit and sanitized', () => {
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'billing-provisioning-verify.ts'), 'utf8');

    expect(script).toContain('--require-completed');
    expect(script).toContain('--require-email-sent');
    expect(script).toContain('REQUIRE_ONBOARDING_COMPLETED');
    expect(script).toContain('REQUIRE_ONBOARDING_EMAIL_SENT');
    expect(script).toContain('completionMissing');
    expect(script).toContain('emailMissing');
    expect(script).toContain('emailStatus=sent');
    expect(script).toContain('setupTokenConsumedAt');
    expect(script).toContain('maskCheckoutSessionId');
    expect(script).toContain('maskEmail');
    expect(script).not.toMatch(/setupUrl|setup\.token|accessToken|refreshToken/u);
  });

  it('keeps the operational test user separate from the platform owner', () => {
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'test-user-upsert.ts'), 'utf8');

    expect(script).toContain("role: 'operator'");
    expect(script).toContain("getPlanByCode('enterprise')");
    expect(script).toContain("planCode: 'enterprise'");
    expect(script).toContain('expiresAt: null');
    expect(script).toContain('TEST_USER_EMAIL_NOT_ALLOWED');
    expect(script).toContain('^e2e(?:\\+|-route\\+)');
    expect(script).toContain('TEST_USER_TENANT_MUST_BE_NEW');
    expect(script).toContain('TEST_USER_COMPANY_MUST_BE_NEW');
    expect(script).not.toContain("role: 'platform_owner'");
    expect(script).not.toMatch(/PLATFORM_OWNER_|platform:owner|tenantRole:\s*'platform_owner'|companyRole:\s*'platform_owner'/u);
  });

  it('rejects a normal account before the operational E2E upsert can open the database', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const code = await runTestUserUpsertCommand({
      NODE_ENV: 'production',
      TEST_USER_EMAIL: 'owner@customer.example',
      TEST_USER_NAME: 'Customer Owner',
      TEST_USER_PASSWORD: 'NeverUsed-42!Safe',
      TEST_TENANT_NAME: 'E2E Tenant',
      TEST_TENANT_SLUG: 'e2e-tenant-42',
      TEST_COMPANY_NAME: 'E2E Company',
      TEST_COMPANY_SLUG: 'e2e-company-42',
      TEST_USER_CONFIRM: 'yes',
    }, ['--dry-run']);

    expect(code).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('TEST_USER_EMAIL_NOT_ALLOWED'));
    error.mockRestore();
  });

  it('keeps operational E2E test user cleanup guarded and non-destructive', () => {
    const packageJson = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const script = readFileSync(resolve(process.cwd(), 'scripts', 'test-user-cleanup.ts'), 'utf8');

    expect(packageJson.scripts['test-user:cleanup']).toBe('node dist/scripts/test-user-cleanup.js');
    expect(packageJson.scripts['test-user:cleanup:dry-run']).toBe('node dist/scripts/test-user-cleanup.js --dry-run');
    expect(script).toContain('TEST_USER_CLEANUP_CONFIRM');
    expect(script).toContain('TEST_USER_CLEANUP_EMAIL_NOT_ALLOWED');
    expect(script).toContain('^e2e(?:\\+|-route\\+)');
    expect(script).toContain('cleanup_operational_test_fixture');
    // F0-B8: a função de limpeza é um único comando atômico, numa conexão separada do migrador.
    expect(script).toContain('deps.createCleanupClient(migrationUrl)');
    expect(script).toContain('scopeCleanup.billing_customers');
    expect(script).toContain('scopeCleanup.subscriptions');
    expect(script).toContain('scopeCleanup.licenses');
    expect(script).toContain('scopeCleanup.workspaces');
    expect(script).toContain('scopeCleanup.companies');
    expect(script).toContain('scopeCleanup.tenants');
    expect(script).toContain('workspaces');
    expect(script).not.toMatch(/delete\(|DELETE FROM|truncate|DROP TABLE|passwordHash|refreshTokenHash/u);
  });
});
