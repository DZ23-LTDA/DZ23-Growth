# DZ23 Infra, Backup and Observability Evidence Runbook

This runbook collects non-destructive operational evidence for the DZ23
production runtime. It must not print secrets, raw env values, cookies, tokens,
database URLs, private keys, provider payloads or raw customer identifiers.

## Safe Evidence Collector

From the repository root:

```powershell
$env:API_EXPECTED_BUILD_SHA = "<expected-production-api-sha>"
$env:OPS_SSH_TARGET = "<servidor>"
npm run ops:evidence
Remove-Item Env:API_EXPECTED_BUILD_SHA,Env:OPS_SSH_TARGET -ErrorAction SilentlyContinue
```

The server alias, container names and backup folders have no default: the
collector also reads `OPS_API_APP`, `OPS_FRONTEND_APP`, `OPS_OLLAMA_CONTAINER`,
`OPS_EVOLUTION_CONTAINER`, `OPS_UPTIME_KUMA_CONTAINER`, `OPS_BACKUP_DIR` and
`OPS_STATEFUL_BACKUP_DIR`, and stops naming the ones that are missing.

The script validates:

- public `/api/health`, `/api/live`, `/api/ready` and `/api/version`;
- public status page configured by `OPS_STATUS_PAGE_URL`;
- API/frontend container names, images and running state;
- Docker health state for Ollama, Evolution and Uptime Kuma (the v1 Sofia has
  no speech service, so there is no speech container to probe);
- runtime `production:check`;
- runtime `db:migration:status`;
- runtime `infra:diagnostics`;
- runtime `security:runtime-inventory` summary only;
- API log counts for warnings/errors/secret-like lines without printing raw log
  lines;
- latest backup artifact names, sizes, gzip integrity and `SHA256SUMS` status.

The collector is intentionally fail-closed. It exits non-zero when DR restore
attestation is missing or unsafe, the expected production containers are
missing/stopped, the API image does not match the expected build, a critical
service health probe is unhealthy, sanitized log counting finds secret-like lines, or the latest backup artifacts
are missing/fail checksum/gzip validation.

Use public-only mode when SSH is unavailable:

```powershell
$env:OPS_SKIP_SSH = "true"
npm run ops:evidence
Remove-Item Env:OPS_SKIP_SSH -ErrorAction SilentlyContinue
```

Public-only mode is useful for API/status-page reachability and for validating
the attestation control path. It does not prove runtime containers, logs,
backups, service health or a real DR restore rehearsal.

## Daily Operator Checklist

Use this as the short daily operations pass. It does not replace the provider
runbooks; it only points the operator at the minimum checks needed before a
client-facing status update.

1. Runtime health:

```powershell
$env:API_EXPECTED_BUILD_SHA = "<expected-production-api-sha>"
$env:OPS_SSH_TARGET = "<servidor>"
npm run ops:evidence
Remove-Item Env:API_EXPECTED_BUILD_SHA,Env:OPS_SSH_TARGET -ErrorAction SilentlyContinue
```

2. Public smoke after deploy, route symptom or CORS/login complaint:

```powershell
$env:API_EXPECTED_BUILD_SHA = "<expected-production-api-sha>"
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
Remove-Item Env:API_EXPECTED_BUILD_SHA -ErrorAction SilentlyContinue
```

3. Backup evidence:

```bash
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); echo \"latest=\$latest\"; cd \"\$latest\" && sha256sum -c SHA256SUMS"
```

4. Restore rehearsal status:
   - Database restore rehearsal is acceptable only when it is current for the
     release line being claimed.
   - Persistent volume/object restore remains pending until the backlog in
     `Volume, MinIO And Coolify Config Evidence` is rehearsed in isolated
     targets.

5. WhatsApp/Sofia launch-channel smoke:
   - Send a fresh real customer-origin message only for the selected launch
     provider.
   - Validate with `go-live:evidence` using the exact provider message id.
   - Do not paste phone numbers, message bodies, provider payloads or tokens.

6. Stripe paid proof:
   - Required only for paid go-live/commercial signoff.
   - Complete a controlled real Stripe checkout, then validate the exact
     checkout session id with `go-live:evidence`.
   - Follow the Stripe provisioning smoke steps; do not paste payment
     URLs, provider payloads or secrets.

Daily status can be green for runtime operations while still blocked for
unrestricted go-live if Stripe paid proof, rotation attestation, WhatsApp final
proof or volume/object DR evidence is still missing.

## Containers and Readiness

Read-only host checks:

```bash
ssh <servidor> "sudo -n docker ps -a --filter name=<app-da-api> --filter name=<app-do-site> --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'"
ssh <servidor> "sudo -n docker ps --filter name=<app-da-api> --format '{{.Names}}' | head -n 1"
```

Public readiness checks:

```bash
curl -fsS https://api.dz23.com.br/api/health >/dev/null
curl -fsS https://api.dz23.com.br/api/live >/dev/null
curl -fsS https://api.dz23.com.br/api/ready >/dev/null
curl -fsS https://api.dz23.com.br/api/version >/dev/null
```

Runtime checks inside the API container:

```bash
API_CONTAINER="$(ssh <servidor> "sudo -n docker ps --filter name=<app-da-api> --format '{{.Names}}' | head -n 1")"
ssh <servidor> "sudo -n docker exec $API_CONTAINER npm run production:check"
ssh <servidor> "sudo -n docker exec $API_CONTAINER npm run db:migration:status"
ssh <servidor> "sudo -n docker exec $API_CONTAINER npm run infra:diagnostics"
ssh <servidor> "sudo -n docker exec $API_CONTAINER npm run security:runtime-inventory"
```

## Logs Without Secrets

Do not paste raw `docker logs` output into chat, issues or docs. Use counts and
event codes only.

```bash
API_CONTAINER="$(ssh <servidor> "sudo -n docker ps --filter name=<app-da-api> --format '{{.Names}}' | head -n 1")"
ssh <servidor> "sudo -n docker logs --since 30m $API_CONTAINER 2>&1 | awk 'BEGIN{total=0;warn=0;err=0;secretish=0} {total++; l=tolower(\$0); if(l ~ /warn/) warn++; if(l ~ /error|exception|fatal|unhandled|failed/) err++; if(\$0 ~ /(SECRET|TOKEN|PASSWORD|AUTHORIZATION|API[_-]?KEY|DATABASE_URL|JWT_SECRET|PRIVATE_KEY)/) secretish++} END{printf \"lines=%d warnings=%d errors=%d secret_like_lines=%d\\n\", total, warn, err, secretish}'"
```

If `secret_like_lines` is greater than zero, inspect privately on the host and
rotate any exposed value. Do not copy the raw lines into a shared channel.

## Backup Artifact Validation

Non-destructive checks for the latest backup directory:

```bash
ssh <servidor> "sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1"
ssh <servidor> "sudo -n find <pasta-das-copias> -maxdepth 2 -type f \( -name '*.dump.gz' -o -name 'SHA256SUMS' -o -name 'README.txt' \) -printf '%TY-%Tm-%Td %TH:%TM %p %s bytes\n' | sort | tail -n 20"
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); cd \"\$latest\" && sha256sum -c SHA256SUMS"
ssh <servidor> "latest=\$(sudo -n find <pasta-das-copias> -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); for f in \"\$latest\"/*.dump.gz; do gzip -t \"\$f\" && echo \"gzip_ok \$(basename \"\$f\")\"; done"
```

These commands verify artifact presence, checksums and gzip integrity. They do
not restore data and do not modify services.

Freshness is enforced by `ops:evidence`: both required database dumps in the
latest backup set must be no older than `OPS_MAX_BACKUP_AGE_HOURS` (default
`26`). A checksum-valid but stale backup fails the gate. Restore evidence is valid for at most
`GO_LIVE_MAX_DR_REHEARSAL_AGE_DAYS` (default `30`) and must include positive
`DR_RPO_MINUTES`, `DR_RTO_MINUTES`, the exact
`DR_RESTORE_REHEARSAL_BUILD_SHA`, and the exact
`DR_RESTORE_REHEARSAL_MIGRATION_COUNT`. Use
`GO_LIVE_EXPECTED_MIGRATION_COUNT` only when the operator intentionally needs
to validate a deployed line different from the checkout.

These controls validate metadata and freshness only. They do not upload an
offsite copy, execute a restore, or convert local retention into offsite
coverage. Keep the offsite gate blocked until the independent copy and restore
cycle has real evidence.

## Off-site Target Readiness Specification

The off-site repository is not ready until all of the following are true:

- S3-compatible endpoint is reachable from the operator host or approved
  backup runner.
- Bucket is dedicated to DZ23 backups only.
- Access key and secret key are handled by the existing secret workflow and
  never printed, committed or pasted.
- Restic provides encryption at rest on top of the object store.
- IAM / bucket policy scope is limited to the backup prefix and only the calls
  needed for list/get/put/delete and integrity verification.
- Retention is explicitly agreed before first activation.
- A restore has been rehearsed into an isolated target and compared against the
  checksum-valid backup bundle.
- Credential file permissions are root-only or operator-only on the runner and
  the file is removed after use.
- Restore cadence, RPO and RTO are recorded for the current release line.
- Monitoring covers upload success, `restic check`, checksum validation and
  restore-rehearsal age.
- Rollback is defined: disable the timer/uploader first, keep the latest
  snapshot, and retry only after the cause is known.

Suggested operator sequence:

```bash
export RESTIC_REPOSITORY="<s3-compatible-restic-repository>"
export RESTIC_PASSWORD_FILE="/secure/path/outside/repo/restic-password.txt"
export AWS_ACCESS_KEY_ID="<operator-managed-key>"
export AWS_SECRET_ACCESS_KEY="<operator-managed-secret>"
sudo -n -E ops/backup/dz23-backup-offsite-restic --help
sudo -n -E ops/backup/dz23-backup-offsite-restic --dry-run
```

Do not initialize the repository, upload data or print secret values until the
independent off-site target and access policy have been approved.

## Fresh Post-Release Database Backup

Run a fresh backup after every schema-changing release or before any
unrestricted go-live claim. The backup directory must be a new timestamped
directory under `<pasta-das-copias>`; never overwrite an existing backup.

Use the production Postgres containers directly so database credentials stay
inside the containers and are not printed:

```bash
backup_dir="<pasta-das-copias>/$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$backup_dir"
chmod 750 "$backup_dir"

sudo -n docker exec <container-do-postgres> \
  sh -lc 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' \
  | gzip -c > "$backup_dir/dz23-postgres.dump.gz"

cat > "$backup_dir/README.txt" <<EOF
DZ23 post-release backup
created_at_utc=$(date -u +%Y-%m-%dT%H:%M:%SZ)
build_sha=<40-character production build SHA>
migration_count=<migration count read from the dump>
contents=dz23-postgres.dump.gz,evolution-postgres.dump.gz,coolify-postgres.dump.gz,dz23-required-roles.sql,README.txt,SHA256SUMS
notes=Generated without printing database credentials or connection strings. Restore only into isolated non-production targets.
EOF

cd "$backup_dir"
sha256sum dz23-postgres.dump.gz evolution-postgres.dump.gz coolify-postgres.dump.gz dz23-required-roles.sql README.txt > SHA256SUMS
sha256sum -c SHA256SUMS
gzip -t dz23-postgres.dump.gz
gzip -t evolution-postgres.dump.gz
gzip -t coolify-postgres.dump.gz
find "$backup_dir" -maxdepth 1 -type f -printf '%f|%s bytes\n' | sort
```

Expected evidence:

- `SHA256SUMS` verifies successfully;
- all four required `*.dump.gz` files pass `gzip -t`;
- `README.txt` records the release context without secrets;
- `build_sha` and `migration_count` match the deployed API and the restored dump;
- `ops:evidence` reports the new directory as the latest backup.

## Restore Rehearsal Command Pattern

Run a real restore rehearsal only in an isolated non-production database and
only during an approved operational window. Never restore into production.

Safe pattern:

```bash
# 1. Choose an isolated database/service, not the production database.
# 2. Copy the selected dump to the isolated host.
# 3. Restore schema or full data into the isolated database.
# 4. Point an isolated API runtime at the isolated database.
# 5. Run:
npm run production:check
npm run db:migration:status
npm run smoke:public
API_BASE_URL=<isolated-api-url> npm --prefix backend run production:smoke
```

Record RPO, RTO, restore duration, dump timestamp, migration status and any
blockers. Do not record connection strings, passwords or dump contents.

For an on-host isolated rehearsal, use temporary Postgres containers with no
published ports and a read-only mount of the backup directory. Remove only those
temporary containers after the rehearsal:

```bash
backup_dir="<pasta-das-copias>/<timestamp>"
run_id="$(date -u +%Y%m%dT%H%M%SZ)"
dz="dz23-restore-${run_id}"

cleanup() {
  sudo -n docker rm -f "$dz" >/dev/null 2>&1 || true
}
trap cleanup EXIT

sudo -n docker run -d --name "$dz" \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -v "$backup_dir:/backup:ro" \
  postgres:18-alpine >/dev/null

until sudo -n docker exec "$dz" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do sleep 1; done
sudo -n docker exec "$dz" psql -h 127.0.0.1 -U postgres -v ON_ERROR_STOP=1 -c \
  "CREATE ROLE dz23_migrator NOLOGIN; CREATE ROLE dz23_app NOLOGIN; CREATE ROLE dz23_scheduler NOLOGIN; CREATE ROLE dz23_rotation_verifier NOLOGIN;"
sudo -n docker exec "$dz" createdb -h 127.0.0.1 -U postgres dz23_restore
sudo -n docker exec "$dz" sh -lc \
  'gunzip -c /backup/dz23-postgres.dump.gz | pg_restore -h 127.0.0.1 -U postgres -d dz23_restore --exit-on-error --no-owner --no-privileges'
sudo -n docker exec "$dz" psql -h 127.0.0.1 -U postgres -d dz23_restore -Atc \
  "select count(1) from schema_migrations"
```

Minimum pass criteria:

- DZ23 restore exits `0`;
- required RLS application roles are created in the isolated cluster before
  `pg_restore`; a dump with policies that reference these roles otherwise
  fails even when its checksum and gzip integrity are valid;
- DZ23 restored `schema_migrations` count matches production;
- temporary restore containers are removed.

## Volume, MinIO And Coolify Config Evidence

Database restore is not the full DR story. Before a full enterprise-ready claim,
capture non-secret evidence for persistent volumes, object storage and Coolify
configuration.

Read-only inventory:

```bash
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'minio|coolify|traefik'"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'minio|coolify'"
```

Current volume restore rehearsal backlog:

| Component | Volume | Expected restore proof |
| --- | --- | --- |
| MinIO object storage | `minio_dz23_data` | Isolated volume copy plus object listing or test-object restore without printing access keys. |
| Qdrant vector storage | `qdrant_dz23_data` | Isolated volume copy plus collection/index visibility from a non-production Qdrant target. |
| Ollama model cache | `ollama-dz23` | Isolated volume copy plus model inventory from a non-public Ollama target. |
| Evolution API state | `<container-do-postgres-da-evolution>` | Daily PostgreSQL custom dump plus isolated restore and public table count; never activate a restored Evolution runtime against real providers. |
| Coolify state | `coolify-db`, `coolify-redis` and application compose/env-backup files | Daily Coolify PostgreSQL custom dump, isolated restore, Redis persistence decision and compose/env-backup inventory; never print env contents. |

Coolify config backup evidence without printing env values:

```bash
ssh <servidor> "sudo -n find <pasta-do-coolify>/applications/<app-da-api> <pasta-do-coolify>/applications/<app-do-site> -maxdepth 1 -type f \( -name 'docker-compose*.yml' -o -name 'docker-compose*.yaml' -o -name '.env.bak*' \) -printf '%TY-%Tm-%Td %TH:%TM %p %s bytes\n'"
```

MinIO evidence must not print access keys. Prefer a controlled private operator
run that proves bucket listing and one test object restore in an isolated target
or staging bucket. If only host-level evidence is available, record container
status, volume names, mount paths and backup gap explicitly.

Volume restore rehearsal should be run only into isolated target volumes:

```bash
# Example shape only. Do not overwrite production volumes.
ssh <servidor> "sudo -n docker run --rm -v <source-volume>:/source:ro -v <restore-test-volume>:/restore alpine sh -lc 'cd /source && tar cf - . | tar xf - -C /restore && find /restore -maxdepth 2 | wc -l'"
```

Exit criteria for this section:

- MinIO container and storage inventory recorded;
- Coolify compose/env-backup file names and sizes recorded without contents;
- at least one isolated volume/object restore rehearsal is recorded, or the
  missing rehearsal is listed as a DR blocker.

## Remaining DR Gates

The following gates are still required before claiming full DR coverage. These
commands are intentionally read-only except for isolated restore-test volumes
whose names must include `restore-test`. Never run them against production
target volumes and never print environment files, access keys, tokens, cookies,
database URLs or object contents.

### 1. Runtime and volume inventory

Record the component inventory first. This proves what exists and what still
needs a restore rehearsal.

```bash
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'postgres|redis|minio|qdrant|ollama|coolify|traefik|grafana|prometheus|loki|kuma' || true"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'postgres|redis|minio|qdrant|ollama|coolify|grafana|prometheus|loki|kuma' || true"
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}' | grep -Ei 'minio|qdrant|ollama|coolify|grafana|prometheus|loki|kuma' | while read c; do echo \"container=$c\"; sudo -n docker inspect \"$c\" --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Destination}}{{println}}{{end}}'; done"
```

Pass criteria:

- all production-critical stateful services have a named container and mounted
  volume/path recorded;
- no command prints env contents or secret values;
- components not present are explicitly marked `not configured`, not silently
  ignored.

### 2. MinIO object storage

Required proof: backup artifact plus isolated restore or object-list evidence
without access keys or object contents.

```bash
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'minio' || true"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'minio|s3|object' || true"
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}' | grep -Ei 'minio' | head -n 1 | xargs -r -I{} sudo -n docker inspect {} --format '{{json .Mounts}}'"
```

Restore rehearsal pattern:

```bash
ssh <servidor> "src='<minio-source-volume>'; dst='dz23-minio-restore-test-$(date -u +%Y%m%dT%H%M%SZ)'; case \"$dst\" in *restore-test*) ;; *) exit 2;; esac; sudo -n docker volume create \"$dst\" >/dev/null; sudo -n docker run --rm -v \"$src:/source:ro\" -v \"$dst:/restore\" alpine sh -lc 'cd /source && tar cf - . | tar xf - -C /restore && printf \"restored_entries=\" && find /restore -mindepth 1 -maxdepth 3 | wc -l'; sudo -n docker volume rm \"$dst\" >/dev/null"
```

Pass criteria:

- source MinIO volume or host path is identified;
- isolated copy exits `0`;
- restored entry count is greater than zero when production has stored media;
- optional private operator check lists buckets/object counts only, never keys
  or object payloads.

### 3. Qdrant vector storage

Required proof: volume backup plus isolated restore visibility, or a documented
reason why Qdrant can be rebuilt from PostgreSQL/MinIO sources.

```bash
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'qdrant' || true"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'qdrant|vector' || true"
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}' | grep -Ei 'qdrant' | head -n 1 | xargs -r -I{} sudo -n docker inspect {} --format '{{json .Mounts}}'"
```

Restore rehearsal pattern:

```bash
ssh <servidor> "src='<qdrant-source-volume>'; dst='dz23-qdrant-restore-test-$(date -u +%Y%m%dT%H%M%SZ)'; case \"$dst\" in *restore-test*) ;; *) exit 2;; esac; sudo -n docker volume create \"$dst\" >/dev/null; sudo -n docker run --rm -v \"$src:/source:ro\" -v \"$dst:/restore\" alpine sh -lc 'cd /source && tar cf - . | tar xf - -C /restore && printf \"restored_entries=\" && find /restore -mindepth 1 -maxdepth 4 | wc -l'; sudo -n docker volume rm \"$dst\" >/dev/null"
```

Pass criteria:

- Qdrant container and data volume/path are identified;
- isolated volume copy exits `0`;
- collection/index visibility is confirmed in a non-production Qdrant target, or
  the rebuild process and expected rebuild time are documented as the recovery
  plan.

### 4. Ollama model cache

Required proof: model cache inventory and either isolated cache restore or a
documented model re-pull plan with expected duration.

```bash
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'ollama' || true"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'ollama|model' || true"
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}' | grep -Ei 'ollama' | head -n 1 | xargs -r -I{} sudo -n docker inspect {} --format '{{json .Mounts}}'"
```

If a private operator can run inside the Ollama container without exposing
payloads, record model names and sizes only:

```bash
ssh <servidor> "c=\$(sudo -n docker ps --format '{{.Names}}' | grep -Ei 'ollama' | head -n 1); [ -n \"\$c\" ] && sudo -n docker exec \"\$c\" ollama list | sed -E 's/[[:space:]]+/ /g' || true"
```

Pass criteria:

- cache volume/path is identified or Ollama is marked `not configured`;
- recovery plan states whether models are restored from volume backup or
  re-pulled;
- RTO includes model download time when re-pull is the recovery method.

### 5. Coolify config/state

Required proof: application compose/config inventory plus Coolify state backup.
Do not print `.env`, compose env values, database URLs or private keys.

```bash
ssh <servidor> "sudo -n find <pasta-do-coolify>/applications -maxdepth 2 -type f \( -name 'docker-compose*.yml' -o -name 'docker-compose*.yaml' -o -name '.env.bak*' \) -printf '%TY-%Tm-%Td %TH:%TM %p %s bytes\n' | sort"
ssh <servidor> "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}' | grep -Ei 'coolify|redis|postgres' || true"
ssh <servidor> "sudo -n docker volume ls --format '{{.Name}}' | grep -Ei 'coolify|redis|postgres' || true"
```

Pass criteria:

- compose/env-backup file names, timestamps and sizes are recorded;
- Coolify DB/Redis state backup path or volume backup mechanism is recorded;
- restore owner and rollback path are named;
- no raw env file is copied into docs, chat or tickets.

### 6. Gate summary to record

Use this table in release notes after a real
operator run:

| Gate | Minimum evidence | Status values |
| --- | --- | --- |
| PostgreSQL DZ23 | fresh dump, checksum, gzip, isolated restore, migration count | `pass`, `stale`, `missing` |
| PostgreSQL Evolution | fresh dump, checksum, gzip, isolated restore, public table count | `pass`, `stale`, `missing` |
| PostgreSQL Coolify | fresh dump, checksum, gzip, isolated restore, public table count | `pass`, `stale`, `missing` |
| MinIO | source volume/path, backup artifact, isolated restore or object-count proof | `pass`, `pending`, `not configured` |
| Qdrant | source volume/path, isolated restore or rebuild plan/RTO | `pass`, `pending`, `rebuild-only`, `not configured` |
| Ollama | cache volume/path, model inventory, restore or re-pull RTO | `pass`, `pending`, `re-pull-only`, `not configured` |
| Coolify state | compose/env-backup inventory plus DB/Redis backup mechanism | `pass`, `pending` |
| Observability | dashboard/monitor names, alert owner, 5xx/latency/restart evidence | `pass`, `partial`, `missing` |

## Observability Evidence

Minimum non-secret evidence to capture:

- uptime check status for `https://api.dz23.com.br/api/health`;
- uptime check status for `https://api.dz23.com.br/api/ready`;
- API/container CPU, memory and restart count;
- HTTP 5xx rate and latency p95;
- auth failure/rate-limit count;
- billing webhook failure count;
- Sofia dispatch failure/human handoff count;
- storage and AI memory readiness status.

If Grafana, Loki, Sentry, PostHog or Uptime Kuma are used, capture only
dashboard names, time windows, status and counts. Do not export screenshots or
raw events containing tokens, e-mails, phone numbers or payloads.
