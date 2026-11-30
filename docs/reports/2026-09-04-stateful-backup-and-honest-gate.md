# Stateful Backup Automation And Honest Go-Live Gate

> Documento histórico; o produto atual não inclui n8n (ver `PLANO-MESTRE.md`).

Date: 2026-09-04
Production host: `150.230.85.211` (`dz23-prod`)
Branch: `release/dz23-nichos-field-20260815`

## Automated Recovery Coverage

Two independent daily systemd timers are active:

- `dz23-postgres-backup.timer`: DZ23, Evolution and Coolify PostgreSQL custom
  dumps, release/schema metadata and checksums.
- `dz23-stateful-backup.timer`: MinIO logical object mirrors, Qdrant native
  collection snapshots, n8n local state, Coolify application/configuration
  recovery archive and consistent RDB checkpoints for DZ23, Coolify and
  Evolution Redis.

The stateful timer is installed from commit `8cbf73c8`. Its installed executable
SHA-256 is `0c53248525f9490c80087b7c58716fa197c4fe983f6f7bda55c0d1ec3f564d84`.
The systemd execution completed with `Result=success` and `ExecMainStatus=0`.

Latest validated scope counts:

| Scope | Evidence |
| --- | --- |
| MinIO | 147 logical objects |
| Qdrant | 6 native collection snapshots |
| Coolify recovery config | 93 files; live SSH mux sockets excluded |
| Redis | 3 internally validated RDB files |

All payload and top-level checksum manifests passed. The stateful backup
preflight is fail-closed when the backup is stale, a required file/directory is
missing, an archive is invalid, checksums fail, snapshots are absent or the
number of RDB files is not exactly three.

## Restore Evidence

- Coolify archive: 93 source files and 93 restored files in an isolated volume.
- Coolify Redis RDB: internal checksum passed; 479 keys were encoded, 406 had
  expiry and 13 were already expired during validation. The isolated Redis
  target responded `PONG`. A lower live count after restore is expected for
  TTL-bound cache/queue keys and was not represented as data corruption.
- Temporary restore containers and volumes remaining: zero.

No configuration archive content, Redis key name, object name, tenant ID or
credential value is included in this report.

## Operational Preflight

Database and stateful backup validation were consolidated to one SSH operation
per backup family, reducing network round trips while preserving fail-closed
checks.

The go-live preflight previously returned `ok=true` while its nested secret
inventory reported `rotationGateOk=false`. That contradiction is corrected:
the runtime gate now fails with `SECRET_ROTATION_GATE_FAILED` and lists only
the affected scope names.

The current go-live result is intentionally `ok=false`. Backups, DR attestation,
public endpoints and service health are independently proven, but provider/core
secret rotations remain unverified. A transient SSH timeout also affected one
log-summary attempt; it is an observation failure, not evidence of service
unavailability.

## Remaining Boundaries

- Current backup sets remain on the production host. Independent encrypted
  offsite replication and restore from the remote copy remain required.
- Secret rotation requires real replacement credentials/provider receipts; no
  attestation should be created merely to make the gate green.
- Application-level authenticated E2E and provider delivery proofs remain
  separate from infrastructure recovery evidence.
