#!/usr/bin/env node
import { access, readFile } from "node:fs/promises";

const repoRoot = new URL("../", import.meta.url);
const apiBaseUrl = stripTrailingSlash(process.env.DR_SMOKE_API_BASE_URL ?? process.env.API_BASE_URL ?? "https://api.dz23.com.br");
const timeoutMs = Number(process.env.DR_SMOKE_TIMEOUT_MS ?? process.env.SMOKE_TIMEOUT_MS ?? 15_000);
const skipPublic = process.env.DR_SMOKE_SKIP_PUBLIC === "true";

const requiredFiles = [
  "docs/disaster-recovery-runbook.md",
  "docs/agent-dr-backup-evidence.md",
  "docs/infra-backup-observability-runbook.md",
  "docs/INFRA-OBSERVABILITY-DEPLOY-CHECKLIST-2026-07-15.md",
  "docs/coolify-redeploy-recovery-runbook.md",
  "docs/deploy-3980fa8-readiness-runbook.md",
  "scripts/go-live-validate.mjs",
  "scripts/ops-evidence-preflight.mjs",
  "scripts/dr-evidence-policy.mjs",
  "scripts/dr-evidence-policy.test.mjs",
  "backend/docker-compose.production.example.yml",
  "backend/.env.production.example",
  "package.json",
];

const contentChecks = [
  {
    file: "docs/disaster-recovery-runbook.md",
    patterns: [
      /PostgreSQL/u,
      /Redis/u,
      /MinIO/u,
      /Qdrant/u,
      /Coolify/u,
      /restore.*isolad|isolated.*restore/iu,
      /RPO/u,
      /RTO/u,
      /sem secrets|without secrets/iu,
    ],
  },
  {
    file: "docs/INFRA-OBSERVABILITY-DEPLOY-CHECKLIST-2026-07-15.md",
    patterns: [
      /health\/ready\/live\/version/iu,
      /SSL\/TLS/u,
      /CORS/u,
      /MinIO/u,
      /Qdrant/u,
      /Redis/u,
      /Evolution/u,
      /Ollama/u,
      /backup/iu,
      /rollback/iu,
      /observabilidade|observability/iu,
      /Nao coloque secrets|Do not/iu,
    ],
  },
  {
    file: "docs/agent-dr-backup-evidence.md",
    patterns: [
      /Nao executado restore destrutivo|No destructive restore/iu,
      /security:secrets/u,
      /dr-readiness-smoke/u,
    ],
  },
  {
    file: "scripts/dr-evidence-policy.mjs",
    patterns: [
      /DEFAULT_MAX_BACKUP_AGE_HOURS = 26/u,
      /DEFAULT_MAX_RESTORE_AGE_DAYS = 30/u,
      /DR_RPO_MINUTES/u,
      /DR_RTO_MINUTES/u,
      /BUILD_SHA_MISMATCH/u,
      /MIGRATION_COUNT_MISMATCH/u,
      /ARTIFACT_UNSAFE/u,
    ],
  },
  {
    file: "scripts/go-live-validate.mjs",
    patterns: [
      /DR_RESTORE_REHEARSAL_AT/u,
      /DR_RESTORE_REHEARSAL_SCOPES/u,
      /DR_RESTORE_REHEARSAL_ARTIFACT/u,
      /validateRestoreEvidence/u,
    ],
  },
  {
    file: "scripts/ops-evidence-preflight.mjs",
    patterns: [
      /dr restore rehearsal attestation/u,
      /statusPageUrl/u,
      /service health probes/u,
      /backup artifacts/u,
      /SHA256SUMS/u,
      /validateBackupEvidence/u,
      /validateRestoreEvidence/u,
    ],
  },
  {
    file: "backend/.env.production.example",
    patterns: [
      /DATABASE_URL/u,
      /REDIS_URL/u,
      /MINIO_ENDPOINT/u,
      /QDRANT_URL/u,
    ],
  },
  {
    file: "package.json",
    patterns: [
      /"dr:readiness": "node scripts\/dr-readiness-smoke\.mjs"/u,
      /"security:secrets"/u,
    ],
  },
];

const publicChecks = [
  { name: "api health", path: "/api/health" },
  { name: "api live", path: "/api/live" },
  { name: "api ready", path: "/api/ready" },
  { name: "api version", path: "/api/version" },
];

const results = [];

for (const file of requiredFiles) {
  results.push(await checkFileExists(file));
}

for (const check of contentChecks) {
  results.push(...await checkFileContent(check));
}

if (!skipPublic) {
  for (const check of publicChecks) {
    results.push(await checkPublicEndpoint(check));
  }
} else {
  results.push(pass("public endpoints", "skipped by DR_SMOKE_SKIP_PUBLIC=true"));
}

for (const result of results) {
  const detail = result.detail ? ` - ${result.detail}` : "";
  console.log(`${result.ok ? "OK" : "FAIL"} ${result.name}${detail}`);
}

const failed = results.filter((result) => !result.ok);
if (failed.length > 0) {
  console.error(`DR readiness smoke failed (${failed.length}/${results.length}).`);
  process.exit(1);
}

console.log(`DR readiness smoke passed (${results.length}/${results.length}).`);

async function checkFileExists(file) {
  try {
    await access(new URL(file, repoRoot));
    return pass(`file ${file}`);
  } catch {
    return fail(`file ${file}`, "missing");
  }
}

async function checkFileContent({ file, patterns }) {
  let text;

  try {
    text = await readFile(new URL(file, repoRoot), "utf8");
  } catch {
    return [fail(`content ${file}`, "unreadable")];
  }

  return patterns.map((pattern) => {
    const label = pattern.source.replaceAll("\\", "");
    return pattern.test(text)
      ? pass(`content ${file}`, label)
      : fail(`content ${file}`, `missing ${label}`);
  });
}

async function checkPublicEndpoint({ name, path }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${apiBaseUrl}${path}`, {
      method: "GET",
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        "User-Agent": "dz23-dr-readiness-smoke/1.0",
      },
    });

    if (response.status !== 200) {
      return fail(name, `HTTP ${response.status}`);
    }

    return pass(name, "HTTP 200");
  } catch (error) {
    return fail(name, error instanceof Error && error.name === "AbortError" ? "timeout" : "request failed");
  } finally {
    clearTimeout(timeout);
  }
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function pass(name, detail) {
  return { name, ok: true, ...(detail ? { detail } : {}) };
}

function fail(name, detail) {
  return { name, ok: false, detail };
}
