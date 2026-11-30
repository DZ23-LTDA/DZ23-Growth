# DZ23 Go-Live QA/Ops Evidence

Date: 2026-07-15

Scope: non-destructive production validation, blocker confirmation and operational
GO/NO-GO matrix. This file intentionally omits secrets, tokens, passwords,
cookies, payment URLs and provider credentials.

## Commands Executed

Public checks:

- `npm run smoke:version`
- `npm run smoke:public`
- `npm run smoke:tls`
- `npm run security:secrets`

Runtime checks through SSH:

- `npm run production:check` inside the current API container.
- `npm run db:migration:status` inside the current API container.

Status page probe:

- `curl -I -L --max-time 15 https://status.dz23.com.br`

## Validation Results

| Check | Result | Evidence |
| --- | --- | --- |
| Public version smoke | OK | API `version=1.0.0`, build `34025c51e41c`, expected build matched, environment `production`. |
| Public site smoke | OK | 21/21 checks passed, including marketing root, app routes, API health/live/ready/version, billing plans, license auth guard and CORS origins. |
| TLS smoke | OK | `www.dz23.com.br`, `dz23.com.br` and `api.dz23.com.br` have valid Let's Encrypt certificates. |
| Versioned secret scan | OK | `npm run security:secrets` reported no versioned secrets. |
| API runtime container | OK | Current API container: `ilpq1qfz496ec30yng1eg14g-105404625973`. |
| Migrations | OK | `pending=0`, `applied=23`, `total=23`. |
| Status page domain | BLOCKER | `https://status.dz23.com.br` redirects to `/setup-database`, meaning Uptime Kuma is reachable but not initialized. |

## Current Blocker Matrix

| Area | Status | Severity | Evidence | Next Safe Action |
| --- | --- | --- | --- | --- |
| Core production API | GO | - | Health, live, ready, version and runtime checks pass. | Continue monitoring with public smoke and `production:check`. |
| Frontend public/app routes | GO | - | Public smoke passed 21/21. | Keep using deploy smoke after each frontend release. |
| Billing plans and license guards | GO | - | `/api/billing/plans` returns 200 and protected license route rejects anonymous access with 401. | Keep checkout validation in release smoke. |
| Database migrations | GO | - | `pending=0`, `applied=23`. | Do not run migrations again unless a new migration is shipped. |
| Evolution WhatsApp | NO-GO for real WhatsApp Sofia proof | HIGH | Instance recovery generated a fresh QR and state moved from `close` to `connecting`; real proof waits for QR pairing. | Scan the current QR, rerun Evolution diagnostics, send one real inbound message and verify Sofia outbound. |
| Uptime Kuma/status page | NO-GO for public status page | MEDIUM | `status.dz23.com.br` is reachable but redirects to `/setup-database`. | Initialize owner/database in Uptime Kuma, add monitors, then verify public status page. |
| Secret rotation attestation | NO-GO for strict security governance | HIGH | `production:check` warns rotation attestation missing for active provider scopes. | Rotate/attest provider secrets and set the attestation envs only after real rotation is complete. |

## GO/NO-GO Decision

Current decision: **PARTIAL GO / CONTROLLED GO**.

The production application is operational for the validated core surface:

- public frontend routes;
- API health/live/ready/version;
- Auth-protected license boundary;
- billing plans;
- runtime production checks;
- database migration state;
- TLS;
- versioned secret scan.

It is **not** a full unrestricted final go-live until these items are closed:

1. Evolution QR is paired and real WhatsApp inbound/outbound Sofia proof passes.
2. Uptime Kuma is initialized and public status monitors are live.
3. Enterprise self-service price envs are configured or Enterprise is formally
   classified as custom/manual.
4. Secret rotation attestation is completed after real provider-side rotation.

## Safe Next Commands

After Evolution QR pairing:

```powershell
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no ubuntu@150.230.85.211 'API=$(sudo -n docker ps --format "{{.Names}}" | awk "/^ilpq1qfz496ec30yng1eg14g-/ {print; exit}"); sudo -n docker exec "$API" npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120'
```

After any production deploy:

```powershell
npm run smoke:version
npm run smoke:public
npm run smoke:tls
npm run security:secrets
```

Runtime health check:

```powershell
ssh -i "$env:USERPROFILE\.ssh\dz23-codex\oracle.key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no ubuntu@150.230.85.211 'API=$(sudo -n docker ps --format "{{.Names}}" | awk "/^ilpq1qfz496ec30yng1eg14g-/ {print; exit}"); sudo -n docker exec "$API" npm run production:check; sudo -n docker exec "$API" npm run db:migration:status'
```

## Notes

- No payment was executed.
- No functional code was changed.
- No Auth, Billing or Sofia runtime behavior was changed.
- No secret value was printed or persisted in this document.
