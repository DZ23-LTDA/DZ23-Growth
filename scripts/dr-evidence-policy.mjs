export const DEFAULT_MAX_BACKUP_AGE_HOURS = 26;
export const DEFAULT_MAX_RESTORE_AGE_DAYS = 30;

const SENSITIVE = /(password|token|secret|authorization|api[_-]?key|private[_-]?key|pix|qr|payload|cookie|database_url|:\/\/[^/\s]+:[^@\s]+@)/iu;

export function looksSensitive(value) {
  return SENSITIVE.test(String(value ?? ""));
}

export function parsePositiveNumber(value, label) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return { ok: false, error: `${label}_INVALID` };
  return { ok: true, value: parsed };
}

export function validateBackupEvidence({ createdAt, maxAgeHours = DEFAULT_MAX_BACKUP_AGE_HOURS, now = new Date() }) {
  return validateAge({ value: createdAt, label: "BACKUP_CREATED_AT", maxAgeMs: maxAgeHours * 3_600_000, now });
}

export function validateRestoreEvidence(input) {
  const age = validateAge({
    value: input.rehearsalAt,
    label: "DR_RESTORE_REHEARSAL_AT",
    maxAgeMs: (input.maxAgeDays ?? DEFAULT_MAX_RESTORE_AGE_DAYS) * 86_400_000,
    now: input.now ?? new Date(),
  });
  if (!age.ok) return age;

  const missingScopes = [...new Set(input.requiredScopes ?? [])]
    .filter((scope) => !(input.scopes ?? []).includes(scope));
  if (missingScopes.length) return failure(`DR_RESTORE_REHEARSAL_SCOPE_MISSING:${missingScopes.join(",")}`);
  if (!input.artifact || looksSensitive(input.artifact)) return failure("DR_RESTORE_REHEARSAL_ARTIFACT_UNSAFE");

  const rpo = parsePositiveNumber(input.rpoMinutes, "DR_RPO_MINUTES");
  if (!rpo.ok) return rpo;
  const rto = parsePositiveNumber(input.rtoMinutes, "DR_RTO_MINUTES");
  if (!rto.ok) return rto;

  const build = normalizeSha(input.buildSha);
  const expectedBuild = normalizeSha(input.expectedBuildSha);
  if (!build) return failure("DR_RESTORE_REHEARSAL_BUILD_SHA_INVALID");
  if (!expectedBuild) return failure("DR_EXPECTED_BUILD_SHA_INVALID");
  if (build !== expectedBuild) return failure("DR_RESTORE_REHEARSAL_BUILD_SHA_MISMATCH");

  const migrationCount = parsePositiveInteger(input.migrationCount);
  const expectedMigrationCount = parsePositiveInteger(input.expectedMigrationCount);
  if (!migrationCount) return failure("DR_RESTORE_REHEARSAL_MIGRATION_COUNT_INVALID");
  if (!expectedMigrationCount) return failure("DR_EXPECTED_MIGRATION_COUNT_INVALID");
  if (migrationCount !== expectedMigrationCount) return failure("DR_RESTORE_REHEARSAL_MIGRATION_COUNT_MISMATCH");

  return {
    ok: true,
    data: { ageMs: age.data.ageMs, rpoMinutes: rpo.value, rtoMinutes: rto.value, buildSha: build, migrationCount },
  };
}

function validateAge({ value, label, maxAgeMs, now }) {
  const limit = Number(maxAgeMs);
  if (!Number.isFinite(limit) || limit <= 0) return failure(`${label}_MAX_AGE_INVALID`);
  const instant = new Date(value ?? "");
  if (Number.isNaN(instant.getTime())) return failure(`${label}_INVALID`);
  const ageMs = now.getTime() - instant.getTime();
  if (ageMs < 0) return failure(`${label}_FUTURE`);
  if (ageMs > limit) return failure(`${label}_STALE`);
  return { ok: true, data: { ageMs } };
}

function normalizeSha(value) {
  const normalized = String(value ?? "").trim().toLowerCase();
  return /^[a-f0-9]{40}$/u.test(normalized) ? normalized : "";
}

function parsePositiveInteger(value) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function failure(error) {
  return { ok: false, error };
}
