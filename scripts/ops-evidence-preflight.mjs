#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { DEFAULT_MAX_BACKUP_AGE_HOURS, DEFAULT_MAX_RESTORE_AGE_DAYS, validateBackupEvidence, validateRestoreEvidence } from "./dr-evidence-policy.mjs";
import { findForbiddenLegacyRuntimeKeys } from "./legacy-runtime-config-policy.mjs";
import { isNonApiRuntimePath } from "./lib/public-version-policy.mjs";

/** Nomes e caminhos do servidor só existem no ambiente de quem opera: aqui, nenhum valor padrão. */
const missingOperatorSettings = [];
const operatorSetting = (name) => {
  const value = clean(process.env[name]);
  if (!value) missingOperatorSettings.push(name);
  return value ?? "";
};

const config = {
  apiBaseUrl: stripTrailingSlash(process.env.API_BASE_URL ?? "https://api.dz23.com.br"),
  expectedBuild: normalizeSha(process.env.API_EXPECTED_BUILD_SHA ?? process.env.EXPECTED_BUILD_SHA ?? readGitHead()),
  sshTarget: operatorSetting("OPS_SSH_TARGET"),
  skipSsh: process.env.OPS_SKIP_SSH === "true",
  apiApp: operatorSetting("OPS_API_APP"),
  frontendApp: operatorSetting("OPS_FRONTEND_APP"),
  statusPageUrl: stripTrailingSlash(process.env.OPS_STATUS_PAGE_URL ?? "https://status.dz23.com.br/status/dz23"),
  ollamaContainer: operatorSetting("OPS_OLLAMA_CONTAINER"),
  evolutionContainer: operatorSetting("OPS_EVOLUTION_CONTAINER"),
  uptimeKumaContainer: operatorSetting("OPS_UPTIME_KUMA_CONTAINER"),
  backupDir: operatorSetting("OPS_BACKUP_DIR"),
  statefulBackupDir: operatorSetting("OPS_STATEFUL_BACKUP_DIR"),
  logSince: process.env.OPS_LOG_SINCE ?? "30m",
  drRestoreRehearsalAt: clean(process.env.DR_RESTORE_REHEARSAL_AT),
  drRestoreRehearsalScopes: parseScopes(process.env.DR_RESTORE_REHEARSAL_SCOPES),
  drRestoreRehearsalArtifact: clean(process.env.DR_RESTORE_REHEARSAL_ARTIFACT),
  requiredDrRestoreScopes: parseScopes(process.env.GO_LIVE_REQUIRED_DR_RESTORE_SCOPES ?? "database,minio,qdrant,ollama,coolify"),
  maxBackupAgeHours: Number(process.env.OPS_MAX_BACKUP_AGE_HOURS ?? DEFAULT_MAX_BACKUP_AGE_HOURS),
  maxRestoreAgeDays: Number(process.env.GO_LIVE_MAX_DR_REHEARSAL_AGE_DAYS ?? DEFAULT_MAX_RESTORE_AGE_DAYS),
  drRpoMinutes: clean(process.env.DR_RPO_MINUTES),
  drRtoMinutes: clean(process.env.DR_RTO_MINUTES),
  drRestoreBuildSha: clean(process.env.DR_RESTORE_REHEARSAL_BUILD_SHA),
  drRestoreMigrationCount: clean(process.env.DR_RESTORE_REHEARSAL_MIGRATION_COUNT),
  expectedMigrationCount: Number(process.env.GO_LIVE_EXPECTED_MIGRATION_COUNT ?? countMigrationFiles()),
};

if (!config.skipSsh && missingOperatorSettings.length > 0) {
  console.error(`Faltam no ambiente: ${missingOperatorSettings.join(", ")}. Para conferir só o que é público, use OPS_SKIP_SSH=true.`);
  process.exit(1);
}

const startedAt = performance.now();
const results = [];

await record("public endpoints", checkPublicEndpoints);
await record("dr restore rehearsal attestation", checkDrRestoreAttestation);
if (!config.skipSsh) {
  await record("coolify containers", checkContainers);
  await record("service health probes", checkServiceHealthProbes);
  await record("legacy runtime configuration", checkLegacyRuntimeConfiguration);
  await record("runtime gates", checkRuntimeGates);
  await record("sanitized log summary", checkLogs);
  await record("backup artifacts", checkBackups);
  await record("stateful backup artifacts", checkStatefulBackups);
}

const failed = results.filter((result) => !result.ok);
console.log(JSON.stringify({
  ok: failed.length === 0,
  checkedAt: new Date().toISOString(),
  durationMs: Math.round(performance.now() - startedAt),
  config: {
    apiBaseUrl: config.apiBaseUrl,
    expectedBuild: shortSha(config.expectedBuild),
    sshTarget: config.skipSsh ? "skipped" : config.sshTarget,
    apiApp: config.apiApp,
    frontendApp: config.frontendApp,
    statusPageUrl: config.statusPageUrl,
    ollamaContainer: config.ollamaContainer,
    evolutionContainer: config.evolutionContainer,
    uptimeKumaContainer: config.uptimeKumaContainer,
    backupDir: config.backupDir,
    statefulBackupDir: config.statefulBackupDir,
    logSince: config.logSince,
    drRestoreRehearsalAt: config.drRestoreRehearsalAt ? "set" : "missing",
    drRestoreRehearsalScopes: config.drRestoreRehearsalScopes,
    drRestoreRehearsalArtifact: config.drRestoreRehearsalArtifact ? "set" : "missing",
    maxBackupAgeHours: config.maxBackupAgeHours,
    maxRestoreAgeDays: config.maxRestoreAgeDays,
    drRpoMinutes: config.drRpoMinutes ? "set" : "missing",
    drRtoMinutes: config.drRtoMinutes ? "set" : "missing",
    drRestoreBuildSha: config.drRestoreBuildSha ? shortSha(normalizeSha(config.drRestoreBuildSha)) : "missing",
    drRestoreMigrationCount: config.drRestoreMigrationCount || "missing",
    expectedMigrationCount: config.expectedMigrationCount,
  },
  results,
}, null, 2));

if (failed.length > 0) {
  process.exitCode = 1;
}

async function record(label, fn) {
  try {
    results.push({ label, ok: true, data: await fn() });
  } catch (error) {
    results.push({
      label,
      ok: false,
      error: sanitizeError(error),
    });
  }
}

async function checkPublicEndpoints() {
  const checks = [];
  for (const path of ["/api/health", "/api/live", "/api/ready", "/api/version"]) {
    const response = await fetch(`${config.apiBaseUrl}${path}`, {
      headers: {
        accept: "application/json",
        "user-agent": "dz23-ops-evidence-preflight/1.0",
      },
    });
    const item = { path, status: response.status, ok: response.ok };
    if (path === "/api/version" && response.ok) {
      const payload = await response.json();
      const build = normalizeSha(payload?.data?.build);
      item.build = shortSha(build);
      item.expectedBuild = shortSha(config.expectedBuild);
      const releaseMatch = matchApiBuildToRelease(build, config.expectedBuild);
      item.matchesExpectedBuild = releaseMatch.ok;
      item.matchMode = releaseMatch.mode;
      item.nonApiRuntimeFilesAhead = releaseMatch.changedFiles.length;
      item.environment = String(payload?.data?.environment ?? "unknown");
    }
    checks.push(item);
  }

  if (checks.some((check) => !check.ok)) {
    throw new Error("PUBLIC_ENDPOINT_CHECK_FAILED");
  }

  const version = checks.find((check) => check.path === "/api/version");
  if (config.expectedBuild && version && !version.matchesExpectedBuild) {
    throw new Error("PUBLIC_BUILD_MISMATCH");
  }

  if (config.statusPageUrl) {
    const statusResponse = await fetch(config.statusPageUrl, {
      method: "HEAD",
      headers: {
        accept: "text/html,application/json",
        "user-agent": "dz23-ops-evidence-preflight/1.0",
      },
    });
    checks.push({
      path: config.statusPageUrl,
      status: statusResponse.status,
      ok: statusResponse.ok,
      surface: "status-page",
    });
    if (!statusResponse.ok) {
      throw new Error("STATUS_PAGE_CHECK_FAILED");
    }
  }

  return checks;
}

function checkContainers() {
  const output = ssh(`
    set -eu
    sudo -n docker ps -a \
      --filter name=${shellQuote(config.apiApp)} \
      --filter name=${shellQuote(config.frontendApp)} \
      --format '{{.Names}}|{{.Image}}|{{.Status}}'
  `);
  const containers = output.split(/\r?\n/u).filter(Boolean).map((line) => {
    const [name, image, status] = line.split("|");
    const imageBuild = normalizeSha(image?.split(":").at(-1));
    const releaseMatch = matchApiBuildToRelease(imageBuild, config.expectedBuild);
    return {
      name,
      image,
      status,
      running: /^Up\b/u.test(status ?? ""),
      expectedApiImage: releaseMatch.ok,
      apiImageMatchMode: releaseMatch.mode,
      nonApiRuntimeFilesAhead: releaseMatch.changedFiles.length,
    };
  });

  const apiContainer = containers.find((container) => container.name?.includes(config.apiApp));
  const frontendContainer = containers.find((container) => container.name?.includes(config.frontendApp));
  if (!apiContainer) throw new Error("API_CONTAINER_MISSING");
  if (!frontendContainer) throw new Error("FRONTEND_CONTAINER_MISSING");
  if (!apiContainer.running) throw new Error("API_CONTAINER_NOT_RUNNING");
  if (!frontendContainer.running) throw new Error("FRONTEND_CONTAINER_NOT_RUNNING");
  if (config.expectedBuild && !apiContainer.expectedApiImage) throw new Error("API_CONTAINER_BUILD_MISMATCH");

  return containers;
}

function checkRuntimeGates() {
  const apiContainer = remoteApiContainer();
  const runtimeInventorySummary = summarizeRuntimeInventory(parseJsonOutput(
    ssh(`sudo -n docker exec ${shellQuote(apiContainer)} node dist/scripts/secret-runtime-inventory.js`),
  ));
  if (!runtimeInventorySummary.rotationGateOk) {
    throw new Error(`SECRET_ROTATION_GATE_FAILED:${runtimeInventorySummary.missingScopes.join(",") || "unknown"}`);
  }
  return {
    apiContainer,
    productionCheck: parseJsonOutput(ssh(`sudo -n docker exec ${shellQuote(apiContainer)} node dist/scripts/production-check.js`)),
    migrationStatus: parseJsonOutput(ssh(`sudo -n docker exec ${shellQuote(apiContainer)} node dist/api/src/database/migration/status.js`)),
    infraDiagnostics: parseJsonOutput(ssh(`sudo -n docker exec ${shellQuote(apiContainer)} node dist/scripts/infra-diagnostics.js`)),
    runtimeInventorySummary,
  };
}

function checkLegacyRuntimeConfiguration() {
  const apiContainer = remoteApiContainer();
  const configuredKeys = ssh(
    `sudo -n docker inspect ${shellQuote(apiContainer)} --format '{{range .Config.Env}}{{println .}}{{end}}' | sed 's/=.*//'`,
  ).split(/\r?\n/u).map((key) => key.trim()).filter(Boolean);
  const forbiddenKeys = findForbiddenLegacyRuntimeKeys(configuredKeys);
  if (forbiddenKeys.length > 0) {
    throw new Error(`LEGACY_RUNTIME_CONFIG_PRESENT:${forbiddenKeys.join(",")}`);
  }
  return { apiContainer, forbiddenKeys: [] };
}

function checkServiceHealthProbes() {
  // F0-B7: a Sofia da v1 não tem serviço de voz; o coletor não exige contêiner de fala.
  const containers = [
    config.ollamaContainer,
    config.evolutionContainer,
    config.uptimeKumaContainer,
  ].filter(Boolean);

  const dockerHealth = ssh(`
    set -eu
    for c in ${containers.map(shellQuote).join(" ")}; do
      if sudo -n docker inspect "$c" >/dev/null 2>&1; then
        sudo -n docker inspect -f '{{.Name}}|status={{.State.Status}}|health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}|restarts={{.RestartCount}}' "$c"
      else
        printf '%s|status=missing|health=missing|restarts=missing\\n' "$c"
      fi
    done
  `).split(/\r?\n/u).filter(Boolean).map(parseKeyValueLine);

  const unhealthy = dockerHealth.filter((item) => {
    if (item.status === "missing") return true;
    if (item.status !== "running") return true;
    return item.health !== "healthy" && item.health !== "none";
  });
  if (unhealthy.length > 0) {
    throw new Error(`SERVICE_HEALTH_UNHEALTHY:${unhealthy.map((item) => item.name).join(",")}`);
  }

  return {
    dockerHealth,
  };
}

function checkLogs() {
  const apiContainer = remoteApiContainer();
  const script = `
    set -eu
    sudo -n docker logs --since ${shellQuote(config.logSince)} ${shellQuote(apiContainer)} 2>&1 | awk '
      BEGIN { total=0; warn=0; err=0; secretish=0; startup=0; }
      {
        total++;
        lower=tolower($0);
        structured=($0 ~ /^[[:space:]]*\{/ && $0 ~ /"level":[0-9]+/);
        if (structured) {
          if ($0 ~ /"level":40/) warn++;
          if ($0 ~ /"level":(50|60)/) err++;
        } else {
          if (lower ~ /warn/) warn++;
          if (lower ~ /error|exception|fatal|unhandled|failed/) err++;
        }
        if ($0 ~ /(sk-(proj|or|ant)-[A-Za-z0-9_-]{12,}|whsec_[A-Za-z0-9_-]{12,}|rk_live_[A-Za-z0-9_-]{12,}|pk_live_[A-Za-z0-9_-]{12,}|EAAV[A-Za-z0-9_-]{12,}|GOCSPX-[A-Za-z0-9_-]{12,}|glsa_[A-Za-z0-9_-]{12,}|(^|[^A-Za-z0-9_])re_[A-Za-z0-9_-]{32,})/) secretish++;
        if (index($0, "://") > 0 && $0 ~ /[^[:space:]]+:[^@[:space:]]+@/) secretish++;
        if (lower ~ /(authorization|password|secret|token|api[_-]?key|database_url|jwt_secret|private_key)[\" ]*[:=][\" ]*(bearer[ ]+)?[a-z0-9+_=.-]{16,}/) secretish++;
        if (lower ~ /listening|server|started|ready/) startup++;
      }
      END {
        printf("{\\"lines\\":%d,\\"warnings\\":%d,\\"errors\\":%d,\\"secretLikeLines\\":%d,\\"startupReadinessLines\\":%d}\\n", total, warn, err, secretish, startup);
      }'
  `;
  const summary = JSON.parse(ssh(script));
  if (summary.secretLikeLines > 0) {
    throw new Error("LOG_CREDENTIAL_LIKE_LINES_PRESENT");
  }
  return summary;
}

function checkBackups() {
  const requiredDumps = [
    "dz23-postgres.dump.gz",
    "evolution-postgres.dump.gz",
    "coolify-postgres.dump.gz",
  ];
  const output = ssh(`
    set -eu
    backup_root=${shellQuote(config.backupDir)}
    test -d "$backup_root" || { echo BACKUP_ARTIFACTS_MISSING >&2; exit 6; }
    latest="$(sudo -n find "$backup_root" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????Z' -printf '%T@ %p\\n' 2>/dev/null | sort -nr | head -n 1 | cut -d' ' -f2-)"
    test -n "$latest" || { echo BACKUP_ARTIFACTS_MISSING >&2; exit 6; }
    for file in README.txt SHA256SUMS dz23-postgres.dump.gz evolution-postgres.dump.gz coolify-postgres.dump.gz; do
      sudo -n test -f "$latest/$file" || { echo "BACKUP_FILE_MISSING:$file" >&2; exit 6; }
    done
    [ "$(sudo -n sed -n 's/^backup_format=//p' "$latest/README.txt")" = 4 ] \
      || { echo BACKUP_FORMAT_UNSUPPORTED >&2; exit 6; }
    sudo -n sh -c 'cd "$1" && sha256sum -c SHA256SUMS >/dev/null 2>&1' sh "$latest" \
      || { echo BACKUP_CHECKSUM_FAILED >&2; exit 6; }
    for dump in dz23-postgres.dump.gz evolution-postgres.dump.gz coolify-postgres.dump.gz; do
      sudo -n gzip -t "$latest/$dump" >/dev/null 2>&1 \
        || { echo "BACKUP_GZIP_CHECK_FAILED:$dump" >&2; exit 6; }
    done
    printf 'backup|latest=%s\\n' "$latest"
    for file in README.txt SHA256SUMS dz23-postgres.dump.gz evolution-postgres.dump.gz coolify-postgres.dump.gz; do
      printf 'file|name=%s|sizeBytes=%s|createdAt=%s\\n' "$file" \
        "$(sudo -n stat -c %s "$latest/$file")" \
        "$(sudo -n date -u -r "$latest/$file" +%Y-%m-%dT%H:%M:%SZ)"
    done
  `)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const summary = parseKeyValueLine(output[0]);
  const files = output.slice(1).map(parseKeyValueLine).map(({ name, sizeBytes, createdAt }) => ({
    name,
    sizeBytes: Number(sizeBytes),
    createdAt,
  }));

  const dumpFreshness = requiredDumps.map((name) => {
    const createdAt = files.find((file) => file.name === name)?.createdAt;
    const validation = validateBackupEvidence({ createdAt, maxAgeHours: config.maxBackupAgeHours });
    if (!validation.ok) throw new Error(`${name}:${validation.error}`);
    return { name, createdAt, ageMs: validation.data.ageMs };
  });

  return {
    backupDirPresent: true,
    latest: summary.latest,
    files: files.map(({ name, sizeBytes }) => ({ name, sizeBytes })),
    gzipOk: requiredDumps,
    checksumChecked: true,
    dumpFreshness: dumpFreshness.map(({ name, createdAt, ageMs }) => ({
      name, createdAt, ageHours: Math.round((ageMs / 3_600_000) * 100) / 100,
    })),
    maxAgeHours: config.maxBackupAgeHours,
  };
}

function checkStatefulBackups() {
  const summary = parseKeyValueLine(ssh(`
    set -eu
    backup_root=${shellQuote(config.statefulBackupDir)}
    test -d "$backup_root"
    latest="$(sudo -n find "$backup_root" -mindepth 1 -maxdepth 1 -type d -name '20??????T??????Z' -printf '%T@ %p\\n' 2>/dev/null | sort -nr | head -n 1 | cut -d' ' -f2-)"
    test -n "$latest"
    for file in README.txt SHA256SUMS PAYLOAD_SHA256SUMS coolify-config.tar.gz; do
      sudo -n test -f "$latest/$file"
    done
    for directory in minio qdrant redis; do
      sudo -n test -d "$latest/$directory"
    done
    sudo -n sh -c 'cd "$1" && sha256sum -c SHA256SUMS >/dev/null 2>&1 && sha256sum -c PAYLOAD_SHA256SUMS >/dev/null 2>&1' sh "$latest" \
      || { echo STATEFUL_BACKUP_CHECKSUM_FAILED >&2; exit 6; }
    sudo -n gzip -t "$latest/coolify-config.tar.gz" >/dev/null 2>&1 \
      || { echo STATEFUL_BACKUP_ARCHIVE_CHECK_FAILED >&2; exit 6; }
    created_at="$(sudo -n date -u -r "$latest/README.txt" +%Y-%m-%dT%H:%M:%SZ)"
    minio_objects="$(sudo -n find "$latest/minio" -type f | wc -l)"
    qdrant_snapshots="$(sudo -n find "$latest/qdrant" -type f -name '*.snapshot' | wc -l)"
    redis_rdb_files="$(sudo -n find "$latest/redis" -type f -name '*.rdb' | wc -l)"
    printf 'stateful|latest=%s|createdAt=%s|minioObjects=%s|qdrantSnapshots=%s|redisRdbFiles=%s\\n' \
      "$latest" "$created_at" "$minio_objects" "$qdrant_snapshots" "$redis_rdb_files"
  `).trim());

  const createdAt = summary.createdAt;
  const freshness = validateBackupEvidence({ createdAt, maxAgeHours: config.maxBackupAgeHours });
  if (!freshness.ok) throw new Error(`STATEFUL_BACKUP:${freshness.error}`);
  const counts = {
    minioObjects: Number(summary.minioObjects),
    qdrantSnapshots: Number(summary.qdrantSnapshots),
    redisRdbFiles: Number(summary.redisRdbFiles),
  };
  if (counts.minioObjects < 1 || counts.qdrantSnapshots < 1 || counts.redisRdbFiles !== 3) {
    throw new Error("STATEFUL_BACKUP_SCOPE_COUNTS_INVALID");
  }

  return {
    latest: summary.latest,
    createdAt,
    ageHours: Math.round((freshness.data.ageMs / 3_600_000) * 100) / 100,
    checksumsValid: true,
    archivesValid: true,
    counts,
    maxAgeHours: config.maxBackupAgeHours,
  };
}

function checkDrRestoreAttestation() {
  const restoreReleaseMatch = matchApiBuildToRelease(config.drRestoreBuildSha, config.expectedBuild);
  const validation = validateRestoreEvidence({
    rehearsalAt: config.drRestoreRehearsalAt, scopes: config.drRestoreRehearsalScopes,
    requiredScopes: config.requiredDrRestoreScopes, artifact: config.drRestoreRehearsalArtifact,
    maxAgeDays: config.maxRestoreAgeDays, rpoMinutes: config.drRpoMinutes, rtoMinutes: config.drRtoMinutes,
    buildSha: config.drRestoreBuildSha,
    expectedBuildSha: restoreReleaseMatch.ok ? config.drRestoreBuildSha : config.expectedBuild,
    migrationCount: config.drRestoreMigrationCount, expectedMigrationCount: config.expectedMigrationCount,
  });
  if (!validation.ok) throw new Error(validation.error);

  return {
    attestedAt: config.drRestoreRehearsalAt,
    scopes: config.drRestoreRehearsalScopes,
    requiredScopes: config.requiredDrRestoreScopes,
    artifactProvided: true,
    maxAgeDays: config.maxRestoreAgeDays,
    rpoMinutes: validation.data.rpoMinutes,
    rtoMinutes: validation.data.rtoMinutes,
    build: shortSha(validation.data.buildSha),
    buildMatchMode: restoreReleaseMatch.mode,
    nonApiRuntimeFilesAhead: restoreReleaseMatch.changedFiles.length,
    migrationCount: validation.data.migrationCount,
  };
}

function remoteApiContainer() {
  const output = ssh(`sudo -n docker ps --filter name=${shellQuote(config.apiApp)} --format '{{.Names}}' | head -n 1`);
  const container = output.trim();
  if (!container) {
    throw new Error("API_CONTAINER_NOT_FOUND");
  }
  return container;
}

function ssh(script) {
  return execFileSync("ssh", [config.sshTarget, script], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1024 * 1024 * 20,
  }).trim();
}

function parseJsonOutput(output) {
  const start = output.indexOf("{");
  const end = output.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("JSON_OUTPUT_NOT_FOUND");
  }
  return JSON.parse(output.slice(start, end + 1));
}

function summarizeRuntimeInventory(inventory) {
  return {
    rotationGateOk: inventory.rotationGateOk,
    missingScopes: inventory.attestation?.missingScopes ?? [],
    totals: inventory.totals,
  };
}

function parseKeyValueLine(line) {
  const [name, ...parts] = line.split("|");
  const item = { name };
  for (const part of parts) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    item[part.slice(0, index)] = part.slice(index + 1);
  }
  return item;
}

function stripTrailingSlash(value) {
  return value.replace(/\/$/u, "");
}

function clean(value) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : "";
}

function parseScopes(value) {
  if (!clean(value)) return [];
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
    .sort();
}

function normalizeSha(value) {
  if (typeof value !== "string") return "";
  const normalized = value.trim().toLowerCase();
  return /^[a-f0-9]{40}$/u.test(normalized) ? normalized : "";
}

function shortSha(value) {
  return value ? value.slice(0, 12) : "";
}

function matchApiBuildToRelease(observedBuild, expectedBuild) {
  if (!observedBuild || !expectedBuild) return { ok: false, mode: "missing", changedFiles: [] };
  if (observedBuild === expectedBuild) return { ok: true, mode: "exact", changedFiles: [] };
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", observedBuild, expectedBuild], { stdio: "ignore" });
    const changedFiles = execFileSync("git", ["diff", "--name-only", `${observedBuild}..${expectedBuild}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/u).map((file) => file.trim()).filter(Boolean);
    const accepted = changedFiles.length > 0 && changedFiles.every(isNonApiRuntimePath);
    return { ok: accepted, mode: accepted ? "non-api-runtime-ahead" : "mismatch", changedFiles };
  } catch {
    return { ok: false, mode: "mismatch", changedFiles: [] };
  }
}

function readGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

function countMigrationFiles() {
  try {
    return readdirSync(new URL("../backend/api/src/database/migration/scripts/", import.meta.url))
      .filter((name) => name.endsWith(".sql")).length;
  } catch {
    return 0;
  }
}

function shellQuote(value) {
  return `'${String(value).replace(/'/gu, "'\\''")}'`;
}

function sanitizeError(error) {
  if (error instanceof Error) {
    return error.message.replace(/(password|token|secret|authorization|api[_-]?key)=\S+/giu, "$1=***");
  }
  return "UNKNOWN_ERROR";
}
