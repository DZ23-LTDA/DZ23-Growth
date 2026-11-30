import assert from "node:assert/strict";
import test from "node:test";
import { validateBackupEvidence, validateRestoreEvidence } from "./dr-evidence-policy.mjs";

const NOW = new Date("2026-08-15T12:00:00.000Z");
const SHA = "a".repeat(40);
const base = {
  rehearsalAt: "2026-08-14T12:00:00.000Z",
  scopes: ["database", "minio"], requiredScopes: ["database", "minio"],
  artifact: "evidence/dr-2026-08-14.json", rpoMinutes: "1440", rtoMinutes: "60",
  buildSha: SHA, expectedBuildSha: SHA, migrationCount: "172", expectedMigrationCount: 172, now: NOW,
};

test("accepts fresh backup at the exact 26 hour boundary", () => {
  assert.equal(validateBackupEvidence({ createdAt: "2026-08-14T10:00:00Z", now: NOW }).ok, true);
});

test("rejects stale and future backups", () => {
  assert.equal(validateBackupEvidence({ createdAt: "2026-08-14T09:59:59Z", now: NOW }).error, "BACKUP_CREATED_AT_STALE");
  assert.equal(validateBackupEvidence({ createdAt: "2026-08-15T12:00:01Z", now: NOW }).error, "BACKUP_CREATED_AT_FUTURE");
});

test("accepts complete current restore evidence", () => assert.equal(validateRestoreEvidence(base).ok, true));

test("rejects stale, future, incomplete and sensitive restore evidence", () => {
  assert.equal(validateRestoreEvidence({ ...base, rehearsalAt: "2026-07-15T11:59:59Z" }).error, "DR_RESTORE_REHEARSAL_AT_STALE");
  assert.equal(validateRestoreEvidence({ ...base, rehearsalAt: "2026-08-15T12:00:01Z" }).error, "DR_RESTORE_REHEARSAL_AT_FUTURE");
  assert.match(validateRestoreEvidence({ ...base, scopes: ["database"] }).error, /SCOPE_MISSING:minio/u);
  assert.equal(validateRestoreEvidence({ ...base, artifact: "authorization-reference" }).error, "DR_RESTORE_REHEARSAL_ARTIFACT_UNSAFE");
});

test("rejects invalid objectives and evidence from another release", () => {
  assert.equal(validateRestoreEvidence({ ...base, rpoMinutes: "0" }).error, "DR_RPO_MINUTES_INVALID");
  assert.equal(validateRestoreEvidence({ ...base, rtoMinutes: "NaN" }).error, "DR_RTO_MINUTES_INVALID");
  assert.equal(validateRestoreEvidence({ ...base, buildSha: "b".repeat(40) }).error, "DR_RESTORE_REHEARSAL_BUILD_SHA_MISMATCH");
  assert.equal(validateRestoreEvidence({ ...base, migrationCount: 171 }).error, "DR_RESTORE_REHEARSAL_MIGRATION_COUNT_MISMATCH");
});
