# Evolution And Coolify Backup/Restore Proof

> Documento histórico; o produto atual não inclui n8n (ver `PLANO-MESTRE.md`).

Date: 2026-09-03
Release branch: `release/dz23-nichos-field-20260815`
Implementation commit: `1144ac0e`
Production host: `150.230.85.211` (`dz23-prod`)

## Change

The fail-closed daily PostgreSQL backup now requires and captures four database
scopes: DZ23, n8n, Evolution API and Coolify. Each immutable backup directory
contains compressed custom dumps, sanitized metadata and one checksum manifest.
The operational preflight now rejects a latest backup that omits any of these
four dumps.

## Production Execution Evidence

- Service: `dz23-postgres-backup.service`
- Result: `success`
- Backup directory: `/home/ubuntu/dz23-backups/20260903T233002Z`
- Running API build recorded by the backup: `3143e0ba4ce6e7719970bf71d1ef80db301781fe`
- DZ23 migrations recorded: `172`
- All entries in `SHA256SUMS`: passed
- All four gzip streams: passed
- Partial backup directories after execution: `0`
- Installed script SHA-256: `0b4b94d9e53ac0f6b75b9f67cca0554fb331d65e02748e94f10db5746d36bf52`

No credential value, database row or provider payload was printed or persisted
in this report.

## Isolated Restore Evidence

Evolution and Coolify were restored into disposable PostgreSQL containers using
the same major database versions as their production source. The backup was
mounted read-only. Neither container published ports or joined a Docker network.

| Scope | Source tables | Restored tables | Result |
| --- | ---: | ---: | --- |
| Evolution API | 37 | 37 | PASS |
| Coolify | 64 | 64 | PASS |

Both temporary containers were removed after validation. The post-cleanup count
for containers matching the proof names was zero. The production Evolution API,
Evolution PostgreSQL, Coolify and Coolify PostgreSQL containers remained running;
the databases and Coolify retained healthy status.

## Rollback

The prior executable and environment file are preserved on the host as:

- `/usr/local/sbin/dz23-postgres-backup.pre-1144ac0e-20260903`
- `/etc/dz23/backup.env.pre-1144ac0e-20260903`

Rollback must restore both files together and rerun the service. The older
script does not cover Evolution or Coolify and therefore is an emergency
availability rollback, not the desired steady state.

## Remaining DR Scope

This proof closes database backup/restore coverage for Evolution and Coolify.
It does not prove independent offsite recovery, MinIO object restore, Qdrant
snapshot restore, n8n local-volume restore, Coolify application config recovery
or the Redis persistence/rebuild decisions.
