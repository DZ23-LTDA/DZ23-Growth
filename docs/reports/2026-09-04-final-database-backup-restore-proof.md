# DZ23 final database backup and isolated restore proof

> Documento histórico; o produto atual não inclui n8n (ver `PLANO-MESTRE.md`).

Date: 2026-09-04 UTC
Production host: `150.230.85.211` (`dz23-prod`)
Release branch: `release/dz23-nichos-field-20260815`
Runtime build: `fb49b6f4ecd72230dad9227edf2000feec04d852`

## Current backup

The enabled `dz23-postgres-backup.timer` was waiting for its next daily run and the one-shot service was inactive before execution. The service was started manually after confirming 136 GiB of free disk space. It completed with `Result=success`, `ExecMainStatus=0` and returned to `inactive`.

Immutable backup directory: `/home/ubuntu/dz23-backups/20260904T034037Z`.

The backup metadata binds the artifacts to the running API build above and to 172 database migrations. It contains custom-format compressed dumps for DZ23, n8n, Evolution API and Coolify, plus the NOLOGIN roles required by the DZ23 schema. All six entries in `SHA256SUMS` passed and all four gzip streams passed integrity validation.

No secret, database row, provider payload or dump content was printed or copied into this report.

## Isolated restore rehearsal

Every restore target was disposable, had no published port, used Docker network mode `none`, mounted the backup directory read-only and stored PostgreSQL data on temporary memory-backed filesystems. Images matched the source major versions. Production databases remained online throughout the rehearsal.

| Scope | Restore image | Verified result |
| --- | --- | --- |
| DZ23 | `postgres:18-alpine` | 168 public tables, 172 migrations and zero unvalidated constraints |
| Evolution API | `postgres:16` | 37 public tables |
| Coolify | `postgres:15-alpine` | 64 public tables and zero unvalidated constraints |

The first combined Evolution attempt lost its temporary local PostgreSQL socket after readiness. The cleanup trap removed that disposable target. A fresh isolated target using the same immutable dump and source major version then restored and validated all 37 tables. This transient rehearsal failure did not contact or modify the production Evolution database.

After validation, all temporary restore containers were removed. The production API and all four production database containers remained running and healthy. Public `/api/ready` returned HTTP 200 on the same runtime build.

## Remaining DR boundary

This rehearsal proves current local database backup integrity and recovery mechanics for the four database scopes. It does not prove survival of total host loss because the artifacts remain on the production host. An independent encrypted offsite target, checksum verification after transfer and a restore initiated from that independent copy remain required for full disaster-recovery certification. Current MinIO and Qdrant isolated restore proofs are recorded separately; their scheduled offsite protection also remains open.
