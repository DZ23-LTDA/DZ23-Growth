# Agent DR Backup Evidence

> Documento histórico; o produto atual não inclui Woovi/OpenPix nem n8n (ver `PLANO-MESTRE.md`).

Date: 2026-07-15
Agent: DR-BACKUP-RUNBOOK
Scope: backup, disaster recovery and deploy reproduction documentation plus a
non-destructive local/public readiness smoke.

## Guardrails Applied

- No destructive restore executed.
- No production resource deleted.
- No Auth, Billing, Sofia or Frontend source changed.
- No secrets, env values, database URLs, tokens, QR artifacts or provider
  payloads printed into this evidence.
- Existing untracked `runtime-artifacts/` was observed and left untouched.

## Existing Evidence Audited

- `docs/infra-backup-observability-runbook.md`: backup artifact validation,
  fresh Postgres/n8n backup command pattern, isolated restore rehearsal,
  volume/object DR backlog and observability evidence.
- `docs/coolify-redeploy-recovery-runbook.md`: safe Coolify compose recovery
  and post-recovery gates.
- `docs/deploy-3980fa8-readiness-runbook.md`: schema-changing deploy order,
  migration status gates and rollback warning that production database restore
  is not a normal deploy rollback.
- `scripts/go-live-validate.mjs`: requires sanitized DR restore attestation
  through `DR_RESTORE_REHEARSAL_AT`, `DR_RESTORE_REHEARSAL_SCOPES` and
  `DR_RESTORE_REHEARSAL_ARTIFACT`.
- `scripts/ops-evidence-preflight.mjs`: checks public readiness, runtime
  diagnostics, backup artifacts and DR attestation without printing secrets.
- `backend/.env.production.example` and
  `backend/docker-compose.production.example.yml`: document runtime wiring for
  PostgreSQL, Redis, MinIO and Qdrant.
- `docs/FINALIZATION-TRACKER.md`: records existing database restore evidence
  and the remaining blocker for persistent volume/object restore proof.

## Changes Made

- Added `docs/disaster-recovery-runbook.md` as the consolidated operator
  runbook for DR, restore rehearsal, deploy reproduction and rollback policy.
- Added `scripts/dr-readiness-smoke.mjs` as a GET-only, no-secret,
  non-destructive readiness smoke.
- Added `dr:readiness` to `package.json`.
- Updated `docs/FINALIZATION-TRACKER.md` in the DR/backup area with this
  runbook/smoke status and remaining evidence blockers.

## Validation Plan

Run from repository root:

```bash
node --check scripts/dr-readiness-smoke.mjs
npm run dr:readiness
npm run security:secrets
```

Executed result:

- `node --check scripts/dr-readiness-smoke.mjs`: OK.
- `npm run dr:readiness`: OK, `38/38`; validated required DR docs/configs and
  public GET-only `/api/health`, `/api/live`, `/api/ready` and `/api/version`.
- `npm run security:secrets`: OK; no versioned secrets detected.

## Current DR Status

Database backup/restore has prior evidence for isolated DZ23 and n8n Postgres
restores. Full DR remains incomplete until current persistent volume/object
restore evidence is recorded for MinIO, Qdrant, Ollama, n8n local data, Coolify
state and any observability/status persistent volume.

No destructive restore was executed in this pass.

## 2026-08-03 Fresh PostgreSQL Backup And Isolated Restore

- Created a new post-release backup set at
  `/home/ubuntu/dz23-backups/20260803T021738Z` without exposing database
  credentials or connection strings.
- `SHA256SUMS` verified `dz23-postgres.dump.gz`,
  `n8n-postgres.dump.gz` and `README.txt` successfully; both compressed dumps
  passed `gzip -t`.
- Restored both dumps into new PostgreSQL containers with no published ports
  and a read-only backup mount. The temporary containers were removed by the
  guarded cleanup handler after validation.
- DZ23 restore evidence: 117 migration ledger rows, 119 public tables and six
  tables with both RLS and FORCE RLS; restore duration seven seconds.
- Production data and services were not modified by the restore rehearsal.

### Persistent state restore extension

- Extended the same backup set with checksum-protected snapshots for MinIO,
  Qdrant, Ollama, n8n local data, Coolify PostgreSQL and filesystem state, and
  Uptime Kuma. The Ollama archive is uncompressed to avoid a long production
  pause; every artifact is covered by `SHA256SUMS` and its archive format was
  validated before restore.
- Restored the copies on an internal Docker network with no published ports and
  no external egress. MinIO became ready with two restored buckets; Qdrant
  returned HTTP 200; Ollama recognized three restored models; n8n returned HTTP
  200 using the restored database and local state; and Uptime Kuma reached
  `healthy`.
- Restored the Coolify database to an isolated PostgreSQL 15 instance with 64
  public tables and extracted 91 state files. The Coolify controller itself was
  intentionally not started, preventing restored configuration from operating
  real infrastructure.
- The guarded cleanup removed the isolated containers, internal network and
  `/data/dz23-dr-*` extraction directory after validation. Production volumes
  and services were not restored over or deleted.

The current restore rehearsal now covers the required `database`, `minio`,
`qdrant`, `ollama`, `n8n` and `coolify` scopes. Uptime Kuma was validated as an
additional observability scope. This evidence does not replace provider-side
recovery, secret rotation, authenticated application smoke or the real Woovi
and WhatsApp business cycles required by the final go-live gate.

## 2026-08-12 Current PostgreSQL Backup And Restore Rehearsal

- The previously newest backup restored successfully but contained 161 DZ23
  migration ledger rows while the active production database contained 162.
  It was therefore rejected as insufficiently current for the final release
  line rather than being presented as passing evidence.
- Created a new immutable backup set at
  `/home/ubuntu/dz23-backups/20260812T012448Z` from the active DZ23 and n8n
  PostgreSQL containers. The set contains custom-format compressed dumps, the
  required non-login RLS roles, sanitized release metadata and checksums; no
  credentials, database URLs or record payloads were printed or copied into
  this evidence.
- `SHA256SUMS` verified every artifact and both dumps passed `gzip -t`.
- Restored DZ23 into a unique temporary PostgreSQL container with no published
  ports and a read-only backup mount. The guarded cleanup removed the container
  after the rehearsal; production databases and volumes were not changed or
  restarted.
- DZ23 restore result: 162 migration ledger rows, 156 public tables and 45
  tables with both RLS and FORCE RLS.
- Total restore and validation duration was 16 seconds. Public API readiness
  remained `ready`, the active PostgreSQL/n8n/Qdrant containers remained
  healthy and no restore container remained afterward.

This refresh proves current database recovery for the deployed schema. The
2026-08-03 isolated state rehearsal remains the latest evidence for MinIO,
Qdrant, Ollama, n8n local data, Coolify state and Uptime Kuma; those scopes do
not become current merely because the PostgreSQL dump was refreshed.

### 2026-08-12 persistent-state refresh

- Copied the active MinIO, Qdrant, Ollama and Uptime Kuma volumes (among
  others) into uniquely named `dz23-restore-test-*` volumes. Every production
  source was mounted read-only. Source and restored entry counts matched, as
  did deterministic aggregate file digests: MinIO 414 entries, Qdrant 250,
  Ollama 31 and Uptime Kuma 8.
- A first validation command used an unsupported BusyBox `find -printf`
  option and produced invalid zero counts. Those results were explicitly
  rejected, all temporary volumes were removed, and the rehearsal was repeated
  with compatible commands and non-zero count assertions.
- Extended the current backup checksum set with a logical custom-format dump
  of the Coolify PostgreSQL database and the active Redis RDB artifact. Both
  passed checksum validation; the PostgreSQL dump restored 64 public tables and
  the Redis RDB loaded 508 keys in isolated targets on an internal Docker
  network with no published ports.
- The Coolify controller was not started from restored state, so copied
  configuration could not operate real infrastructure. No production volume,
  database or container was stopped, replaced or removed.
- Final cleanup confirmed zero temporary restore containers, volumes and
  networks. MinIO, Qdrant, n8n, Coolify DB/Redis and Uptime Kuma remained
  healthy; Ollama and MinIO remained running; public API readiness remained
  `ready`.

The current release line now has refreshed isolated evidence for PostgreSQL,
MinIO, Qdrant, Ollama, n8n local state, Coolify PostgreSQL/Redis state and
Uptime Kuma. Provider-side recovery and real secret rotation remain separate
go-live responsibilities.

## 2026-08-13 Post-Google-Identity Database Recovery Proof

- Corrected `ops-evidence-preflight.mjs` so integrity checks read private backup
  artifacts through narrowly scoped `sudo` commands instead of reporting a
  permission denial as checksum corruption. The existing private backup passed
  all checksums and both gzip validations after the correction.
- Created the immutable post-release set
  `/home/ubuntu/dz23-backups/20260813T043433Z` after migration
  `20260813120000_google_auth_identities.sql` reached production. Checksums and
  gzip validation passed for both PostgreSQL dumps and the role/metadata files.
- Restored DZ23 into a unique temporary PostgreSQL container with no published
  ports and a read-only backup mount. Cleanup confirmed that no temporary
  restore container remained.
- DZ23 restored 164 migration rows, 158 public tables and 46 tables with both
  RLS and FORCE RLS. n8n restored 120 public tables, 39 workflows and 32
  credential records; no workflow payload or credential value was printed.
- Restore and validation took 21 seconds. The production API remained ready.

This refresh proves the database and n8n PostgreSQL recovery path for the
current schema. The 2026-08-12 isolated volume/state evidence remains the
latest proof for MinIO, Qdrant, Ollama, n8n local data, Coolify state and Uptime
Kuma; provider-side rotation and business-provider cycles remain separate.
