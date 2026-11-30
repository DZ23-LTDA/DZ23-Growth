# DZ23 Infra, Deploy and Observability Audit - 2026-07-15

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Scope: read-only production infrastructure audit for Coolify/Docker deploys,
public endpoints, observability, backup, n8n, Evolution, Ollama and
cerebrosofia. No runtime app code, secrets, env values, containers, volumes or
provider configuration were changed.

Post-deploy caveat: this captured runtime evidence references image/build
`01b2c57b35da6d0a3578bb72c2303d8c319ed212`. Production is now reported as
deployed at commit `f68a874`; therefore this file remains useful for blocker
classification and runbook shape, but its deploy-state rows must be refreshed
before being used as current post-`f68a874` production evidence.

## 2026-07-15 Deploy Checklist and Ops Evidence Hardening

Scope: non-destructive docs/scripts hardening for the Infra/Observability/Deploy
front. No production runtime action, provider setting, secret value, migration,
container restart/delete, backup restore or payment flow was executed.

Changes:

- Added `docs/INFRA-OBSERVABILITY-DEPLOY-CHECKLIST-2026-07-15.md` as the
  operator checklist for production/Coolify/OCI surfaces.
- Expanded `scripts/ops-evidence-preflight.mjs` so future `npm run
  ops:evidence` runs include status page readiness and service health probes:
  `sofia-speech`, Ollama, Evolution, n8n and Uptime Kuma.
- Expanded `scripts/dr-readiness-smoke.mjs` so the new checklist and
  `ops:evidence` status/health coverage remain under automated documentation
  readiness.
- Updated `docs/infra-backup-observability-runbook.md` with the new
  `ops:evidence` coverage.

Operational checklist coverage:

| Area | Covered by |
| --- | --- |
| health/live/ready/version | `smoke:public`, `smoke:public:safe`, `ops:evidence` |
| SSL/TLS | `smoke:tls` |
| CORS | `smoke:public` |
| API/frontend build | `smoke:version`, `ops:evidence` |
| MinIO/Qdrant/Redis | `infra:diagnostics`, DR checklist/runbook |
| status page/observability | `ops:evidence`, checklist |
| backup integrity | `ops:evidence`, DR runbook |
| restore/rollback | checklist plus DR/rollback runbooks |

Remaining evidence gaps are intentionally not hidden by these scripts:

- provider-side secret rotation attestation;
- real provider-origin WhatsApp proof for selected launch channel;
- full isolated DR restore/copy proof for stateful volumes and object storage;
- alert delivery/ownership proof for observability.

## 2026-07-15 Go-live Infra Refresh - build 35dbafcd2b21

Scope: production infrastructure, observability and go-live evidence refresh.
No business rule, database migration, provider configuration, secret value,
container deletion, container restart, payment, webhook payload or production
data was changed. SSH/Docker usage was read-only. A local Dockerfile
healthcheck patch was added for the `sofia-speech` image, but the runtime
container was not rebuilt or restarted in this pass.

Current production build:

- Public `/api/version`: version `1.0.0`, build `35dbafcd2b21`, environment
  `production`.
- API container:
  `ilpq1qfz496ec30yng1eg14g-143811448988`, image
  `ilpq1qfz496ec30yng1eg14g:35dbafcd2b2118d25d100ba2149642921a67151a`.
- Frontend container:
  `lplf1bpjzgj7rb5ksyp6c1p3-143811411265`, image
  `lplf1bpjzgj7rb5ksyp6c1p3:35dbafcd2b2118d25d100ba2149642921a67151a`.

Public checks:

- `npm run smoke:version`: OK, expected build matched `35dbafcd2b21`.
- `npm run smoke:public:safe`: OK, `7/7`; health/live/ready/version, billing
  plans, safe Starter validation and blocked external Woovi return URL passed.
- `npm run smoke:public`: OK, `21/21`; public routes, API health/live/ready,
  billing plans, license auth rejection and CORS checks passed.
- `npm run smoke:tls`: OK, `3/3`; public certificates valid for `www`, apex
  and API, expiring in 77-80 days.
- `https://status.dz23.com.br` now redirects to `/status/dz23`, and
  `/status/dz23` returns HTTP `200`. The previous `/setup-database` blocker is
  no longer current, though monitor ownership/notification evidence is still
  required before enterprise-ready observability signoff.

Runtime checks through SSH:

- `npm run production:check` inside the API container: OK, with warnings
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- `npm run db:migration:status` inside the API container: `pending=0`,
  `applied=23`, `total=23`.
- `npm run infra:diagnostics` inside the API container: OK. Sofia Enterprise
  enabled, native pipeline available, `n8nCriticalPath=false`, Ollama model
  `qwen2.5:0.5b` available with generation OK, Evolution state `open`, no
  warnings/issues.
- `npm run sofia:whatsapp:diagnostics -- --provider all --since-minutes 120`:
  not OK only because no recent inbound/outbound proof exists in the 120-minute
  window. Evolution and Meta are both configured/open with active routes.
- `npm run security:runtime-inventory` and `npm run security:rotation-plan`:
  rotation gate not OK; 12 required scopes still lack attestation.
- `sofia-speech` container-local `GET /health`: HTTP `200`,
  `application/json`. Local patch added a Docker `HEALTHCHECK` for this endpoint
  in `backend/services/sofia-speech/Dockerfile`; it takes effect only after the
  speech image is rebuilt/redeployed.
- API logs over a 30-minute window: 548 lines, 0 warnings, 26
  error/failure-word matches, 5 broad secret-like keyword matches. Raw lines
  were intentionally not printed; classify with a redacted log audit before
  claiming zero sensitive-log findings.
- Resource snapshot: API ~70.9 MiB, frontend ~3.0 MiB, Ollama ~704.8 MiB,
  `sofia-speech` ~229.5 MiB, Evolution ~300 MiB, n8n ~343.7 MiB, MinIO
  ~160 MiB, Qdrant ~111.6 MiB, all with low observed CPU in the sample.

Backup and DR evidence:

- Latest observed backup directory:
  `/home/ubuntu/dz23-backups/20260715T012718Z`.
- `sha256sum -c SHA256SUMS`: OK for `dz23-postgres.dump.gz`,
  `n8n-postgres.dump.gz` and `README.txt`.
- `gzip -t`: OK for the DZ23 Postgres dump.
- Artifact size: DZ23 Postgres dump `4,374,951` bytes.
- This is integrity evidence, not full restore evidence. Full DR remains open
  until isolated restore/copy proof covers database, MinIO, Qdrant, Ollama
  and Coolify state.

Current blockers:

| Blocker | Current evidence | Required closure |
| --- | --- | --- |
| Secret rotation attestation missing | Runtime inventory and rotation plan report 12 required scopes missing attestation. | Rotate/revoke provider/runtime secrets, update runtime securely, validate, then attest exact scopes. |
| Meta provider-origin proof missing | Meta is configured/open with active route, but no inbound/outbound proof in the 120-minute window. | Send real external Meta WhatsApp message and confirm Sofia native outbound. |
| Evolution fresh proof missing | Evolution is configured/open with active route, but no inbound/outbound proof in the 120-minute window. | Send real external Evolution WhatsApp message and confirm Sofia native outbound. |
| sofia-speech runtime health management incomplete | `/health` returns 200 and local Dockerfile healthcheck patch exists, but current container still reports `health=none`. | Rebuild/redeploy speech image or configure equivalent platform health probe. |
| Redacted log classification pending | Broad 30-minute heuristic counted 5 secret-like keyword matches without printing raw lines. | Run a redacted log audit and classify matches before asserting clean logs. |
| Full DR restore proof missing | Backup checksum/gzip integrity OK, but no isolated restore/copy rehearsal in this pass. | Produce isolated restore evidence for database, MinIO, Qdrant, Ollama and Coolify state. |

## 2026-07-15 Post-Reboot Runtime Refresh - build 514e22510341

Scope: read-only runtime refresh after host/service reboot. No deploy,
migration run, container restart/deletion, env dump, secret value, provider
payload, payment or production config change was performed.

Current production build:

- API public `/api/version`: version `1.0.0`, build `514e22510341`,
  environment `production`.
- API container image:
  `ilpq1qfz496ec30yng1eg14g:514e22510341dc301efd6d4a5be1e2e498b09bec`.
- Frontend container image:
  `lplf1bpjzgj7rb5ksyp6c1p3:514e22510341dc301efd6d4a5be1e2e498b09bec`.

Public checks:

- `npm run smoke:version`: OK, expected build matched.
- `npm run smoke:tls`: OK, `3/3`; public certs valid for `www`, apex and API.
- Direct GET checks returned HTTP `200` for `https://app.dz23.com.br/`,
  `https://www.dz23.com.br/`, `/api/health`, `/api/ready` and
  `/api/webhooks/woovi`.

Runtime checks through SSH:

- API internal port is `3333/tcp`; container-local GET checks for
  `/api/health`, `/api/ready` and `/api/version` returned HTTP `200`.
- `npm run production:check` inside the API container: OK. Warnings:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- `npm run db:migration:status` inside the API container: `pending=0`,
  `applied=23`, `total=23`.
- `npm run infra:diagnostics` inside the API container: OK. Sofia Enterprise
  enabled, native pipeline available, `n8nCriticalPath=false`, Ollama model
  `qwen2.5:0.5b` available with generation OK, Evolution state `open`, no
  warnings/issues.
- `sofia-speech` is running and exposes `8000/tcp` internally, but Docker
  reports no healthcheck. `ollama-dz23` is running and exposes `11434/tcp`
  internally; live Ollama readiness is covered by `infra:diagnostics`.
- Evolution container `api-g6x5z9h39pwde4y0phywbu9t` is running and exposes
  `8080/tcp` internally.

Provider endpoint checks:

- `GET /api/webhooks/meta/whatsapp` without a valid verification token:
  HTTP `403`, expected fail-closed verification behavior.
- `GET /api/webhooks/evolution/whatsapp`: HTTP `405`, expected POST-only
  webhook behavior.
- `npm run sofia:whatsapp:diagnostics`: Evolution passed with configured/open
  instance, configured webhook, active company-scoped route, recent inbound
  `received` audio and outbound `answered` text. Meta is configured and
  `CONNECTED`, but lacks recent inbound/outbound evidence in the 120-minute
  diagnostic window.

Updated blockers:

| Blocker | Current evidence | Required closure |
| --- | --- | --- |
| Secret rotation attestation missing | `production:check` still warns across active provider/runtime scopes. | Rotate/revoke provider secrets, update runtime securely and attest exact scopes. |
| Meta launch proof missing | Meta is configured and connected, but diagnostics show no recent inbound/outbound proof. | Send a real external Meta WhatsApp message and confirm Sofia native outbound. |
| sofia-speech health management incomplete | Container running, Docker healthcheck absent. | Add or operate a non-secret health probe before relying on Docker health state. |
| Full DR restore proof missing | This refresh did not run restore/copy rehearsal. | Produce isolated restore evidence for database, MinIO, Qdrant, Ollama and Coolify. |

## Guardrails

- Repository root check passed: `C:/Users/zodyp/OneDrive/Documentos/DZ23_OFFICIAL/dz23-ia`.
- Initial `git status --short` was clean before the audit commands. Later
  working tree changes were observed from other agents and were not reverted.
- SSH was read-only through `ubuntu@150.230.85.211` using `sudo -n docker`.
- No `.env`, token, cookie, database URL, provider payload, phone number or raw
  customer identifier was printed.

## Deploy State

| Surface | Current state | Evidence |
| --- | --- | --- |
| API | Running in Coolify, image tag `01b2c57b35da6d0a3578bb72c2303d8c319ed212` | `ilpq1qfz496ec30yng1eg14g-053137311043`, up about 8-10 minutes during audit |
| Frontend | Running in Coolify, image tag `01b2c57b35da6d0a3578bb72c2303d8c319ed212` | `lplf1bpjzgj7rb5ksyp6c1p3-053137283725`, up about 8-10 minutes during audit |
| Public API build | `01b2c57b35da`, environment `production` | `/api/health`, `/api/live`, `/api/ready`, `/api/version` all HTTP 200 |
| Frontend public routes | Healthy | `https://dz23.com.br`, `https://www.dz23.com.br`, `https://app.dz23.com.br/auth/login` all HTTP 200 |
| Runtime production check | Historical pass with controlled warnings for audited build | `production:check` `ok=true`, warnings for Enterprise checkout config and missing secret-rotation attestation; rerun after `f68a874` before final signoff |
| Migrations | Historical current for audited build | `db:migration:status`: `pending=0`, `applied=23`, `total=23`; rerun after `f68a874` before final signoff |

## Service State

| Service | Container / project | State |
| --- | --- | --- |
| DZ23 API | `ilpq1qfz496ec30yng1eg14g-053137311043` | Up, Coolify-managed, Traefik route for `api.dz23.com.br` |
| DZ23 frontend | `lplf1bpjzgj7rb5ksyp6c1p3-053137283725` | Up, Coolify-managed, Traefik routes for `app`, `www` and root domains |
| DZ23 Postgres | `ckdcnfum8xt6skpwp8u8gzzf` | Up healthy, Coolify standalone database `postgres-dz23-api` |
| DZ23 Redis | `l311r3n97ltcvf6rxy4ito8w` | Up healthy, Coolify standalone database `redis-dz23-api` |
| MinIO | `minio-dz23` | Up, volume `minio_dz23_data` mounted at `/data` |
| Qdrant | `qdrant-dz23` | Up, volume `qdrant_dz23_data` mounted at `/qdrant/storage` |
| Evolution API | `api-g6x5z9h39pwde4y0phywbu9t` | Up, public endpoint HTTP 200, project `evolution-api-dz23` |
| Evolution Redis/Postgres | `redis-g6x5z9h39pwde4y0phywbu9t`, `postgres-g6x5z9h39pwde4y0phywbu9t` | Up; Postgres healthy |
| Ollama | `ollama-dz23` | Up; configured model `qwen2.5:0.5b` available and generation OK |
| cerebrosofia | `cerebrosofia-app` | Up on host port `3001`; no Coolify labels observed |
| Uptime Kuma | `uptime-kuma-hcp9qvjq2lcpcqsjf2ytlcjf` | Container healthy, but public `status.dz23.com.br` redirects to `/setup-database` |
| Coolify | `coolify`, `coolify-db`, `coolify-redis`, `coolify-realtime`, `coolify-proxy`, `coolify-sentinel` | Up healthy |

## Runtime Diagnostics

`infra:diagnostics` returned `ok=true`.

- Sofia Enterprise enabled.
- Native Sofia pipeline available.
- Ollama configured and live:
  - model `qwen2.5:0.5b`;
  - tags check OK;
  - model available;
  - generation OK;
  - observed latency about 2028 ms.
- Ollama container model inventory also listed `qwen2.5:0.5b` and
  `llama3.2:3b`.
- Evolution runtime is configured, but the selected instance state was `close`
  in this audit; diagnostics reported warning `EVOLUTION_NOT_OPEN`. This is
  consistent with the final blocker classification even if older docs mention
  `connecting`: the launch gate is simply "not `open`".

## Backup And DR Evidence

Latest backup directories observed:

- `/home/ubuntu/dz23-backups/20260715T012718Z`
- `/home/ubuntu/dz23-backups/20260715T012531Z`
- `/home/ubuntu/dz23-backups/20260714T023555Z`

Latest backup artifact check for `20260715T012718Z`:

| Artifact | Size | Integrity |
| --- | ---: | --- |
| `dz23-postgres.dump.gz` | 4,374,951 bytes | `sha256sum -c` OK, `gzip -t` OK |
| `README.txt` | 350 bytes | `sha256sum -c` OK |
| `SHA256SUMS` | 252 bytes | present |

Current DR gap: this audit confirmed current dump integrity, but did not perform
a fresh restore rehearsal and did not perform isolated restore/copy proof for
MinIO, Qdrant, Ollama, n8n local data or Coolify state volumes.

## Coolify Config Evidence

Current compose/config inventory without env contents:

- API compose present:
  `/data/coolify/applications/ilpq1qfz496ec30yng1eg14g/docker-compose.yaml`
  at `2026-07-15 05:36`, 2819 bytes.
- Frontend compose present:
  `/data/coolify/applications/lplf1bpjzgj7rb5ksyp6c1p3/docker-compose.yaml`
  at `2026-07-15 05:35`, 5775 bytes.
- API application has historical `.env.bak*` files.
- No frontend `.env.bak*` file was listed by the audited command under the
  frontend application path. If frontend env/config is managed elsewhere, record
  that backup mechanism before final signoff.

## Duplicates And Shared-Host Risks

No duplicate running API or frontend deployment containers were found for the
active DZ23 Coolify applications.

Multiple Postgres/Redis containers exist, but labels show they belong to
separate Coolify projects/resources:

- DZ23 API Postgres/Redis: `ckdcnfum8xt6skpwp8u8gzzf`,
  `l311r3n97ltcvf6rxy4ito8w`.
- Evolution service Postgres/Redis:
  `postgres-g6x5z9h39pwde4y0phywbu9t`,
  `redis-g6x5z9h39pwde4y0phywbu9t`.
- Coolify DB/Redis: `coolify-db`, `coolify-redis`.
- Additional non-DZ23 or unrelated services on the same host include Drupal,
  ESPHome and extra standalone database resources under the
  `evolution-api-project` Coolify project.

Operational risk: `cerebrosofia-app` is running with a direct host port mapping
and no Coolify labels observed. Treat it as an unmanaged/manual service until
ownership, update path, backup path and exposure intent are documented.

## Observability

- Uptime Kuma container is healthy and `status.dz23.com.br` resolves, but the
  public route redirects to `/setup-database`; the status service is not
  operationally initialized for public status use.
- Runtime security inventory reports observability env keys present, but
  rotation attestation is missing.
- API log count over the inspected 30-minute window:
  - total lines: 1087;
  - warning matches: 0;
  - error/failure matches: 27;
  - secret-like line matches: 0.
- No Grafana/Prometheus/Loki container was observed in the Docker inventory.

## Current Blockers

| Blocker | Impact | Required closure |
| --- | --- | --- |
| `EVOLUTION_NOT_OPEN` | Evolution cannot be treated as an open launch WhatsApp channel | Pair/reopen the selected Evolution instance until state is `open`, then run exact real customer-message proof |
| Secret rotation attestation missing | `security:runtime-inventory` and `security:rotation-plan` report 12 required scopes pending attestation | Rotate provider/runtime secrets in owner systems, update Coolify/runtime, validate, revoke old values, then attest scopes |
| Uptime Kuma not initialized | Public observability/status page is not ready | Finish Uptime Kuma setup, define monitored endpoints and alert owner/escalation |
| Frontend Coolify env backup mechanism not evidenced | Frontend rollback/config recovery evidence is incomplete | Record frontend env/config backup mechanism without printing values |
| Unmanaged `cerebrosofia-app` exposure | Operational ownership and patch/rollback path unclear | Document owner, purpose, update path, backup path and whether direct host port exposure is intentional |
| Persistent-volume/object DR proof incomplete | Full DR claim is not supported | Perform isolated restore/copy evidence for MinIO, Qdrant, Ollama cache and Coolify state |
| Shared-host non-DZ23 services | Capacity/security blast radius is broader than DZ23 alone | Classify Drupal/ESPHome/extra databases as intentional or decommission candidates in an ops-owned inventory |

## Commands Executed

Representative non-secret commands used:

```powershell
pwd
git status --short
git rev-parse --show-toplevel
git log --oneline -5
```

```powershell
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker ps -a --format '{{.Names}}|{{.Image}}|{{.Status}}|{{.Ports}}' | grep -Ei 'ilpq1qfz496ec30yng1eg14g|lplf1bpjzgj7rb5ksyp6c1p3|postgres|redis|minio|qdrant|evolution|n8n|ollama|cerebro|coolify|traefik|grafana|prometheus|loki|kuma' || true"
```

```powershell
node -e "<public health/version/frontend fetch audit>"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-053137311043 npm run production:check"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-053137311043 npm run db:migration:status"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-053137311043 npm run infra:diagnostics"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-053137311043 npm run security:runtime-inventory"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-053137311043 npm run security:rotation-plan"
```

```powershell
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "cd /home/ubuntu/dz23-backups/20260715T012718Z && sha256sum -c SHA256SUMS"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "cd /home/ubuntu/dz23-backups/20260715T012718Z && gzip -t dz23-postgres.dump.gz && gzip -t n8n-postgres.dump.gz"
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" ubuntu@150.230.85.211 "sudo -n docker stats --no-stream --format '{{.Name}}|cpu={{.CPUPerc}}|mem={{.MemUsage}}' ..."
```
