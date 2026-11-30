import assert from "node:assert/strict";
import test from "node:test";
import { isNonApiRuntimePath } from "./lib/public-version-policy.mjs";

test("accepts files that cannot change the API runtime image", () => {
  for (const file of [
    "docs/runbook.md",
    "src/App.tsx",
    "scripts/public-site-smoke.mjs",
    "ops/backup/dz23-postgres-backup",
    "infra/backup/dz23-postgres-backup.service",
  ]) {
    assert.equal(isNonApiRuntimePath(file), true, file);
  }
});

test("rejects API runtime and database migration changes", () => {
  for (const file of [
    "backend/api/src/server.ts",
    "backend/package.json",
    "backend/migrations/20260903000000_example.sql",
    "Dockerfile.backend",
  ]) {
    assert.equal(isNonApiRuntimePath(file), false, file);
  }
});
