import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const scriptUrl = new URL("../ops/backup/dz23-stateful-backup", import.meta.url);
const serviceUrl = new URL("../infra/backup/dz23-stateful-backup.service", import.meta.url);
const preflightUrl = new URL("./ops-evidence-preflight.mjs", import.meta.url);

test("stateful backup uses logical MinIO mirrors and native Qdrant snapshots", async () => {
  const script = await readFile(scriptUrl, "utf8");

  assert.match(script, /mc mirror --overwrite --preserve source\/dz23-storage/u);
  assert.match(script, /mc mirror --overwrite --preserve source\/dz23-validation/u);
  assert.match(script, /qdrant_request POST "\/collections\/\$collection\/snapshots"/u);
  // DEC-33 (F0-B6): o volume da automação removida não faz mais parte do conjunto.
  assert.doesNotMatch(script, new RegExp(['n', '8n'].join(''), 'iu'));
  assert.match(script, /sha256sum coolify-config\.tar\.gz >> PAYLOAD_SHA256SUMS/u);
  assert.match(script, /coolify-config\.tar\.gz/u);
  assert.match(script, /--exclude='ssh\/mux\/\*'/u);
  assert.match(script, /Required Coolify recovery path was not found/u);
  assert.match(script, /redis-cli --raw BGSAVE/u);
  assert.match(script, /redis-check-rdb/u);
  assert.match(script, /dz23_redis_keys=\$dz23_redis_keys/u);
  assert.match(script, /coolify_redis_keys=\$coolify_redis_keys/u);
  assert.match(script, /evolution_redis_keys=\$evolution_redis_keys/u);
  assert.match(script, /actual_checksum.*expected_checksum/su);
  assert.match(script, /PAYLOAD_SHA256SUMS/u);
});

test("stateful backup keeps credentials transient and fails closed", async () => {
  const script = await readFile(scriptUrl, "utf8");

  assert.match(script, /set -Eeuo pipefail/u);
  assert.match(script, /printf '%s\\n%s\\n'.*docker run --rm -i/su);
  assert.match(script, /unset minio_user minio_password/u);
  assert.match(script, /unset qdrant_api_key/u);
  assert.doesNotMatch(script, /MINIO_ROOT_PASSWORD=|api_key: [^$]/u);
  assert.doesNotMatch(script, /docker system prune|docker volume rm/u);
});

test("systemd service restricts writes to backup and lock paths", async () => {
  const service = await readFile(serviceUrl, "utf8");

  assert.match(service, /NoNewPrivileges=true/u);
  assert.match(service, /ProtectSystem=strict/u);
  assert.match(service, /ReadWritePaths=\/home\/ubuntu\/dz23-stateful-backups \/run\/lock/u);
});

test("operational preflight fails closed on stale or incomplete stateful backups", async () => {
  const preflight = await readFile(preflightUrl, "utf8");

  assert.match(preflight, /await record\("stateful backup artifacts", checkStatefulBackups\)/u);
  assert.match(preflight, /STATEFUL_BACKUP_CHECKSUM_FAILED/u);
  assert.match(preflight, /STATEFUL_BACKUP_ARCHIVE_CHECK_FAILED/u);
  assert.match(preflight, /redisRdbFiles !== 3/u);
  assert.match(preflight, /validateBackupEvidence\(\{ createdAt, maxAgeHours: config\.maxBackupAgeHours \}\)/u);
  assert.match(preflight, /SECRET_ROTATION_GATE_FAILED/u);
  assert.match(preflight, /GO_LIVE_REQUIRED_DR_RESTORE_SCOPES \?\? "database,minio,qdrant,ollama,coolify"/u);
  assert.match(preflight, /BACKUP_FORMAT_UNSUPPORTED/u);
  assert.match(preflight, /sed -n 's\/\^backup_format=\/\/p' "\$latest\/README\.txt"\)" = 4/u);
  assert.doesNotMatch(preflight, new RegExp(['n', '8n'].join(''), 'iu'));
});
