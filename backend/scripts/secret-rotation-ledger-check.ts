import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/database.service.js';
import {
  DrizzleRotationAttestationRepository,
  RotationAttestationService,
  rotationScopeSchema,
} from '../api/src/security/rotation-attestations/index.js';
import { runSecretRotationCheck, secretRotationScopeRules } from './secret-rotation-check.js';

import type { RotationAttestationPublicStatus, RotationAttestationScope } from '../api/src/security/rotation-attestations/index.js';

export type RotationLedgerCheckResult = {
  ok: boolean;
  checkedAt: string;
  requiredScopes: RotationAttestationScope[];
  scopes: Array<{ scope: RotationAttestationScope; status: RotationAttestationPublicStatus['status']; expiresAt: string | null }>;
  issues: Array<{ code: string; scope?: RotationAttestationScope }>;
};

export async function evaluateRotationLedger(
  requiredScopes: readonly RotationAttestationScope[],
  loadStatuses: (scopes: readonly RotationAttestationScope[]) => Promise<RotationAttestationPublicStatus[]>,
  now = new Date(),
): Promise<RotationLedgerCheckResult> {
  const statuses = await loadStatuses(requiredScopes);
  const byScope = new Map(statuses.map((status) => [status.scope, status]));
  const issues: RotationLedgerCheckResult['issues'] = [];
  for (const scope of requiredScopes) {
    const status = byScope.get(scope);
    if (!status) issues.push({ code: 'SECRET_ROTATION_LEDGER_SCOPE_MISSING', scope });
    else if (status.status !== 'provider_verified') issues.push({ code: `SECRET_ROTATION_LEDGER_${status.status.toUpperCase()}`, scope });
  }
  return {
    ok: issues.length === 0,
    checkedAt: now.toISOString(),
    requiredScopes: [...requiredScopes],
    scopes: requiredScopes.map((scope) => {
      const status = byScope.get(scope);
      return { scope, status: status?.status ?? 'missing', expiresAt: status?.expiresAt ?? null };
    }),
    issues,
  };
}

export async function runRotationLedgerCheck(env: NodeJS.ProcessEnv = process.env): Promise<RotationLedgerCheckResult> {
  const config = ConfigService.fromEnv(env);
  const hmacKey = config.env.SECRET_ROTATION_FINGERPRINT_KEY;
  if (!hmacKey) throw new Error('SECRET_ROTATION_FINGERPRINT_KEY_REQUIRED');
  const runtimeEnv = rotationRuntimeEnv(config.env);
  const requiredScopes = runSecretRotationCheck(runtimeEnv).requiredScopes
    .map((scope) => rotationScopeSchema.parse(scope));
  const database = new DatabaseService(config);
  try {
    const service = new RotationAttestationService(
      new DrizzleRotationAttestationRepository(database), hmacKey, secretRotationScopeRules, runtimeEnv,
      undefined, config.env.ROTATION_VERIFIER_PUBLIC_KEYS_JSON,
    );
    return await evaluateRotationLedger(requiredScopes, (scopes) => service.statuses(scopes));
  } finally {
    await database.shutdown();
  }
}

function rotationRuntimeEnv(env: ReturnType<typeof ConfigService.fromEnv>['env']): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const key of new Set(secretRotationScopeRules.flatMap((rule) => rule.envKeys))) {
    const value = env[key as keyof typeof env];
    if (typeof value === 'string' && value.trim()) result[key] = value;
  }
  return result;
}

const isDirectExecution = process.argv[1] ? fileURLToPath(import.meta.url) === resolve(process.argv[1]) : false;
if (isDirectExecution) {
  runRotationLedgerCheck().then((result) => {
    const output = JSON.stringify(result, null, 2);
    if (result.ok) console.log(output);
    else { console.error(output); process.exitCode = 1; }
  }).catch((error: unknown) => {
    console.error(JSON.stringify({ ok: false, code: error instanceof Error ? error.message : 'SECRET_ROTATION_LEDGER_CHECK_FAILED' }));
    process.exitCode = 1;
  });
}
