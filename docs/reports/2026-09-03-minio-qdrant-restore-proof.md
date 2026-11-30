# MinIO And Qdrant Restore Proof

Date: 2026-09-03
Production host: `150.230.85.211` (`dz23-prod`)
Release branch: `release/dz23-nichos-field-20260815`

## Guardrails

- Production source data was not modified or stopped.
- Restore targets had no published ports and used Docker network mode `none`.
- Source snapshots/backups were mounted read-only in restore targets.
- Provider credentials and Qdrant API keys were neither printed nor persisted.
- Object names, tenant identifiers and document contents are omitted here.
- Every temporary restore container and volume was removed after validation.

## Qdrant

The authenticated internal API reported six collections. A native collection
snapshot was created for each collection. Every snapshot file hash matched the
checksum returned by Qdrant.

The largest snapshot in this run was copied from the read-only production
snapshot directory into a disposable restore volume. It was recovered by a
separate Qdrant 1.18.2 container using ephemeral storage.

- recovery API result: `true`
- restored collection status: `green`
- optimizer status: `ok`
- restored point count: `22`
- restored segments: `2`
- temporary restore containers remaining: `0`
- temporary restore volumes remaining: `0`
- production Qdrant after rehearsal: running and healthy

The first isolated start correctly failed because Qdrant needs a writable
`snapshots/tmp` directory while the source mount was read-only. The corrected
run copied the source snapshot to a disposable writable restore volume, leaving
the production snapshot immutable.

## MinIO

A logical backup was produced through the authenticated MinIO API using `mc
mirror`. Production credentials were read inside the host and transported to a
short-lived helper through standard input; they did not appear in the helper
container environment or command line.

Backup directory:
`/home/ubuntu/dz23-stateful-backups/20260903T234100Z`

| Scope | Source objects | Restored objects | Result |
| --- | ---: | ---: | --- |
| Main DZ23 storage bucket | 146 | 146 | PASS |
| Validation bucket | 1 | 1 | PASS |

The logical backup contains a per-object SHA-256 manifest plus a top-level
manifest. Both manifests verified successfully before cleanup. The restore used
a disposable MinIO instance with test-only credentials, ephemeral storage, no
network connectivity and no published ports.

## Remaining DR Gaps

- These backups still reside on the production host; an independent encrypted
  offsite copy and restore from that copy remain required.
- Scheduled automation for MinIO logical mirrors and Qdrant native snapshots is
  not yet installed.
