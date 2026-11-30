# DZ23 Go-Live Final Readiness

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n nem OpenAI (ver `PLANO-MESTRE.md`).

This document is the operational cut line for the production SaaS before new
feature blocks continue. It separates what is already production-backed from
what still depends on contracts or runtime validation.

Current module-by-module go-live status is consolidated in
`docs/dz23-final-go-live-checklist.md`. Evidence in this file is historical
unless a row explicitly names the current release build.

## Production-Backed Areas

| Area | Current state | Evidence / command |
| --- | --- | --- |
| Auth and sessions | Production backend with login, refresh, logout, session listing and revocation. | `npm run production:smoke` with `AUTH_EMAIL` and `AUTH_PASSWORD`. |
| Billing catalog | Production backend and persistent repository. | `GET /api/billing/plans`. |
| Billing portal / legacy Stripe | Stripe remains legacy/fallback only when configured; it is not the primary checkout provider for this cut line. | Use only as controlled fallback evidence, not as the primary go-live gate. |
| License and feature flags | Production backend with status, features, limits and check-feature. | `GET /api/license/*` checks in `npm run production:smoke`. |
| Meta WhatsApp webhook | Callback, signature validation and native pipeline integration exist. | Meta webhook block tests and public callback validation. |
| Storage readiness | MinIO/S3 runtime readiness and storage audit are surfaced. | `GET /api/ready`. |
| AI memory readiness | Qdrant and AI memory readiness are surfaced. | `GET /api/ready`. |
| Database migrations | Migration engine and ledger are production-safe. | `npm run db:migration:status`. |

## Frontend Areas That Are Connected

| Area | Current state |
| --- | --- |
| Billing dashboard / Plans | Consumes `/api/billing/plans` and `/api/license/*`. |
| Checkout | Uses `POST /api/billing/checkout/session` on the API domain. |
| Portal | Uses `POST /api/billing/portal/session` and shows controlled errors. |
| Feature guards | Uses backend license features and platform-owner bypass. |
| Auth guards | Uses backend auth store, `/api/auth/me` and sessions. |

## Areas Requiring Real Backend Contracts Before "100%"

The frontend still contains local or empty fallback repositories for several
enterprise modules. These must not be marketed as fully integrated until their
backend contracts are implemented and smoke-tested.

| Area | Required backend contract |
| --- | --- |
| Admin Master operational data | `/api/platform/*` for overview, tenants, companies, users, billing, services, audit, logs, feature flags and settings. |
| Workspace | Workspace settings and membership context APIs beyond auth `/me`. |
| Cadastros / CRM | Real CRUD APIs for contacts, products, deals, tasks and users where currently served by generic REST or local stores. |
| Relatorios | Report query endpoints with tenant/company scope, pagination and export. |
| Documentos | Document metadata APIs, file lifecycle and permissioned listing. |
| Uploads | Public authenticated upload contracts or UI integration through the existing internal storage service. |
| LGPD self-service | Export/delete/anonymization requests, approval workflow and audit views. |
| Observability UI | API-backed dashboards or links for Grafana, Prometheus, Loki and Uptime Kuma. |
| Backup / Disaster Recovery UI | Operational status endpoints and restore-runbook evidence. |

## Required Runtime Checks

Run inside the production API container:

```bash
npm run production:check
npm run db:migration:status
```

Run from any environment that can reach the public API:

```bash
API_BASE_URL=https://api.dz23.com.br npm run production:smoke
```

Authenticated smoke:

```bash
# Set API_BASE_URL, AUTH_EMAIL and the operator password securely in the
# execution environment, then run:
npm run production:smoke
```

Checkout smoke, only when creating a real checkout session is intended:

```bash
# Set API_BASE_URL, AUTH_EMAIL, the operator password and SMOKE_CHECKOUT=true
# securely in the execution environment, then run:
npm run production:smoke
```

Public checkout conflict smoke, when validating that an existing owner e-mail is
blocked before Stripe Checkout Session creation:

```bash
# Set API_BASE_URL, SMOKE_PUBLIC_CHECKOUT=true, SMOKE_PUBLIC_EXPECT_CONFLICT=true
# and SMOKE_PUBLIC_OWNER_EMAIL to an already-active owner e-mail securely in the
# execution environment, then run:
npm run production:smoke
```

The smoke output is sanitized and must not include passwords, access tokens,
refresh tokens, cookies, database URLs or provider secrets.

Final public release gate:

```bash
# Set AUTH_EMAIL, AUTH_PASSWORD, SECRET_ROTATION_ATTESTED_AT and
# SECRET_ROTATION_ATTESTED_SCOPES securely in the execution environment.
# SECRET_ROTATION_ATTESTED_SCOPES must include all required go-live scopes, or
# be set to all after the private rotation checklist is complete.
# Override GO_LIVE_REQUIRED_ROTATION_SCOPES only for a smaller controlled launch.
# If the latest commit only changed frontend or documentation, set
# API_EXPECTED_BUILD_SHA to the API build currently served by /api/version.
# Add GO_LIVE_SMOKE_CHECKOUT=true only when this run is allowed to create a
# real checkout session with the configured provider.
npm run go-live:validate
```

This gate runs local validation, required secret-rotation attestation,
production readiness, migration status and public/authenticated production
smoke. It prints whether sensitive envs are present, not their values.

## Last Recorded Full Local Validation Matrix

Last full local validation recorded from the repository on `2026-07-06` after commit
`105afd4`:

| Scope | Command | Result |
| --- | --- | --- |
| Backend lint | `npm run lint` from `backend/` | OK |
| Backend typecheck | `npm run typecheck` from `backend/` | OK |
| Backend build | `npm run build` from `backend/` | OK |
| Backend critical tests | `npm run test -- tests/production-smoke-test.test.ts tests/billing-backend-enterprise.test.ts tests/sofia-enterprise.test.ts tests/public-sofia-channels.test.ts tests/meta-whatsapp-cloud-api.test.ts` | OK, 5 files / 81 tests |
| Backend migration validation | `npm run db:migration:validate` from `backend/` | OK, 19 migrations valid |
| Backend secret scan | `npm run security:secrets` from `backend/` | OK, no versioned secrets detected |
| Backend production dependency audit | `npm audit --omit=dev` from `backend/` | OK, 0 vulnerabilities |
| Frontend typecheck | `npm run typecheck` from repo root | OK |
| Frontend lint | `npm run lint` from repo root | OK, no warnings |
| Frontend build | `npm run build` from repo root | OK |
| Frontend tests | `npm run test` from repo root | OK, 17 files / 57 tests |
| Frontend full check | `npm run check` from repo root | OK, lint/typecheck/build/bundle all passed |
| Frontend secret scan | `npm run security:secrets` from repo root | OK, no versioned secrets detected |
| Frontend production dependency audit | `npm audit --omit=dev` from repo root | OK, 0 vulnerabilities |

## External Operations Checklist

Use `backend/docs/secret-rotation-go-live.md` as the required rotation
runbook. This table is the summary gate; the runbook contains the provider
location, runtime variable names, restart target and validation for each secret.

| System | Required status before public go-live |
| --- | --- |
| Coolify | API and frontend running the intended commit, no temporary platform-owner password envs. |
| Stripe | Rotate only if the legacy/fallback provider remains configured; webhook endpoint points to `/api/webhooks/stripe`. |
| Meta WhatsApp | Access token rotated after chat exposure; callback verified; app secret configured. |
| OpenAI / AI providers | Keys rotated after exposure and stored only as runtime secrets. |
| Evolution | API key rotated after exposure and webhook secret configured if used. |
| Resend / SMTP | API key rotated after exposure; sender domain verified. |
| Grafana / Prometheus / Loki / Uptime Kuma | URLs and tokens stored as secrets; public dashboards must not expose sensitive data. |
| Backups | Latest database backup verified before migrations; restore runbook tested in a non-production environment. |

## Decision Gate

The system is cleared for public SaaS selling only when:

- production smoke is green with auth;
- checkout smoke is green or portal absence is a documented controlled state;
- `/api/ready` reports connected/expected status for database, redis, storage,
  aiMemory, users, credentials, sessions, membership, companies, accountFlows
  and billing;
- exposed provider secrets have been rotated;
- frontend routes that still rely on local/fallback repositories are either
  hidden behind feature flags or explicitly labeled as not launched.

## Current Public Smoke Status

Last verified from public endpoints and the production API container on
`2026-07-13`. The API build recorded for the final checkout/security docs line
is `645b3b000097b98d4725c9c505bc6cf774d608d3`.

| Check | Status | Required action |
| --- | --- | --- |
| `npm run smoke:public` | OK, 21/21 | Keep as the first public smoke after every frontend/API redeploy. |
| `GET /api/version` | OK | API build recorded as `645b3b000097b98d4725c9c505bc6cf774d608d3`. |
| `npm --prefix backend run production:smoke` | OK | Authenticated smoke passed with password supplied by a temporary file that was removed after execution; it covered Auth, sessions, License, Sofia chat, refresh, logout and post-logout `401`. |
| `npm --prefix backend run production:check` inside the API container | OK with warning | Production image and migration validation passed; the remaining warning is `SECRET_ROTATION_ATTESTATION_MISSING`. |
| `npm --prefix backend run db:migration:status` inside the API container | OK | `pending=0`, `applied=21`, `total=21`. |
| `npm run go-live:validate` with authenticated smoke env | BLOCKER | Fails before final release because `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` are intentionally required and not set. |
| `npm run audit:routes` | OK | 1 marketing, 5 public app, 43 authenticated and 19 Admin Master routes passed with 0 findings after route-audit pacing. |
| `GET https://api.dz23.com.br/api/ready` | OK, `200` | Readiness reports connected database, redis, storage, storageAudit, aiMemory, aiMemoryAudit, Sofia forget audit/idempotency, credentials, auth attempts, accountFlows, authSessionAudit, sessions, users, membership, companies and billing. |
| `GET https://api.dz23.com.br/api/billing/plans` | OK, `200` | Starter, Professional, Business and Enterprise plans are persisted with current limits. |
| `GET https://api.dz23.com.br/api/license/status` without auth | OK, `401` | License endpoints remain protected. |
| `GET https://www.dz23.com.br` | OK, `200`, Let's Encrypt TLS, HSTS and `Cache-Control: no-store` present. | Keep monitoring after every frontend redeploy. |
| `GET https://dz23.com.br` | OK, `200`, Let's Encrypt TLS, HSTS and `Cache-Control: no-store` present. | Keep monitoring after every frontend redeploy. |
| `GET https://app.dz23.com.br` | OK, `200`, HSTS and `Cache-Control: no-store` present. | Keep monitoring after every frontend redeploy. |
| `GET https://api.dz23.com.br/api/health` | OK, `200`, HSTS and API `Cache-Control: no-store` present. | Keep monitoring after every API redeploy. |

The public certificates observed on `2026-07-08` are issued by Let's Encrypt.
`www.dz23.com.br` is valid until `2026-10-03T20:37:09-03:00`, `dz23.com.br`
is valid until `2026-10-03T20:37:10-03:00`, and `api.dz23.com.br` is valid
until `2026-10-01T08:16:41-03:00`. Because HTTPS is already served by the
active proxy, do not install a separate native Certbot/Nginx stack on the same
ports unless the Coolify/proxy topology is intentionally replaced.

Frontend route guard hardening was tightened in commit `bca65f9`. The following
previously login-only internal routes now require the matching permission and/or
module gate: `/restaurante`, `/health-score`, `/monitoring`, `/templates`,
`/portal-cliente`, `/portal-colaborador` and `/skills/:slug`. `/planos` remains
available to any authenticated user so users without a license can still inspect
plans and upgrade.

Frontend API-mode navigation was tightened in commit `54d909d`. Backend-pending
modules are hidden from the sidebar, command palette and recent-navigation
tracking until their real backend contracts are launched: Device Hub, Fiscal
documents, Credit, Sign, Agents, Developers and White Label. This avoids
marketing or exposing dead production modules while preserving the existing
mock/dev navigation behavior.

DNS resolves `app.dz23.com.br`, `api.dz23.com.br`, `www.dz23.com.br` and
`dz23.com.br` to the old Coolify host (decommissioned in F0). The frontend Coolify
application now has the three public frontend hostnames configured:
`https://app.dz23.com.br`, `https://www.dz23.com.br` and
`https://dz23.com.br`. The latest unauthenticated public smoke returned
`ok: true` for health, live, ready, version, billing plans and all three public
frontend sites. The production container also passed the authenticated
license/billing smoke with a runtime-generated temporary credential that was not
printed and was revoked during cleanup. The project must still not be declared
public go-live ready until exposed provider secrets are rotated and the enabled
product modules below are either fully launched or gated from public navigation.

The official smoke covers the critical authenticated runtime path when
`AUTH_EMAIL` and `AUTH_PASSWORD_FILE` are provided: login, `/api/auth/me`,
`/api/auth/sessions`, `/api/license/status`, `/api/license/features`,
`/api/license/limits`, `/api/license/check-feature`, `/api/sofia/chat`,
refresh, logout and `/api/auth/me` after logout. Set `SMOKE_CHECKOUT=true`
only when a real checkout session should be created during the run.

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br \
SMOKE_PUBLIC_SITE_BUNDLE_SCAN=true \
AUTH_EMAIL=<configured-email> \
AUTH_PASSWORD_FILE=placeholder-secure-temp-file \
npm run production:smoke
```

## Latest Production Container Evidence

Last verified inside the production API container on `2026-07-13`:

| Check | Result | Evidence |
| --- | --- | --- |
| `npm run db:migration:status` | OK | `pending=0`, `applied=21`, `total=21`. |
| `npm run production:check` | OK | Exit code `0`, `ok=true`, no issues; warning only `SECRET_ROTATION_ATTESTATION_MISSING` for enabled provider scopes. |
| `npm run security:runtime-inventory` | BLOCKER | Active required env keys are present, but `rotationGateOk=false` until the operator records real rotation attestation for enabled scopes. Optional/fallback provider keys are not active runtime blockers. |
| `npm --prefix backend run production:smoke` | OK | Authenticated public smoke passed with Auth, sessions, License, Sofia chat, refresh, logout and post-logout `401`; password was supplied by temporary file and removed. |
| Meta WhatsApp webhook smoke | OK | Valid handshake returned the challenge, invalid verify token returned `403`, valid signed POST returned `200`, and invalid signature returned `401`. |
| `npm run smoke:license` | OK | Temporary E2E user was created, checkout was validated, platform-owner bypass audit increased, and the temporary credential was cleaned up. |
| Runtime readiness | OK | `/api/ready` reports connected database, redis, storage, storageAudit, aiMemory, aiMemoryAudit, Sofia audit/idempotency, credentials, auth attempts, account flows, session audit, sessions, users, membership, companies and billing. |
| TLS public domains | OK | `https://www.dz23.com.br`, `https://dz23.com.br` and `https://api.dz23.com.br` serve valid Let's Encrypt certificates. |

The latest API deployment also includes sanitized rotation-plan tooling and
runtime inventory semantics that distinguish required active envs from optional
provider fallback keys. On `2026-07-08`, the temporary platform-owner envs
`PLATFORM_OWNER_PASSWORD` and `PLATFORM_OWNER_CREATE_CONFIRM` were removed from
the API runtime and from the Coolify internal env source for the API app, while
`N8N_WEBHOOK_SECRET` was aligned from the existing n8n runtime secret without
printing its value and marked runtime-enabled in Coolify. Revalidation after
this source correction reported `requiredMissingEnvKeys=0`. The production
image now also fails `production:check` if temporary operational secrets such as
`PLATFORM_OWNER_PASSWORD` are reintroduced into the API runtime.

The authenticated smoke above is a technical runtime proof. It does not replace
the separate operator requirements to rotate all previously exposed provider
secrets, validate a real Woovi paid webhook, run a real WhatsApp customer-message
smoke, run sanitized `go-live:evidence` for the fresh provider ids and record
backup/DR restore evidence before unrestricted public launch.

After every deploy, compare `/api/ready.data.build` and `/api/version.data.build`
with the intended source commit before running authenticated smoke. A mismatch
means the app is healthy but not necessarily serving the audited release.
For frontend-only or documentation-only commits, keep the API build pinned with
`API_EXPECTED_BUILD_SHA` while validating the frontend/public smoke separately.

## 2026-07-07 Hardening Evidence

The following production-facing issues were fixed and validated after the last
full public smoke:

| Area | Result | Evidence |
| --- | --- | --- |
| Auth brute-force persistence | Fixed. Failed-attempt counting now excludes non-failure lifecycle records such as `requested`. | Commit `dfa408d2c392ad82a869a93aaf910d787d11450e`; direct login smoke for the admin and test operational accounts returned `200`. |
| Checkout return URL allowlist | Fixed. Checkout accepts canonical DZ23 public app hosts when one official app origin is configured. | Commit `9093430b000d8159fb9482631efc668bd70bb9c5`; authenticated checkout created a Stripe session. |
| Frontend API mode hygiene | Fixed. Production defaults no longer mention mock/Supabase mode and provider debug logging is dev-only. | Commit `c45747bb873f69a4262ed319de891840f3fc8eaa`; public `/api/version` reported build `c45747b...`. |
| Public smoke | OK. | `npm run smoke:public`, 13/13. |
| Route audit | OK. | `npm run audit:routes`: 1 marketing route, 5 public app routes, 43 authenticated routes and 19 Admin Master routes; 0 findings and 0 blocking findings. |
| Frontend validation | OK. | `npm run frontend:validate`: `check`, `test:coverage` and `npm audit --omit=dev` passed; audit reported 0 vulnerabilities. Coverage remains low and is tracked as a quality risk, not a current script failure. |
| Backend validation | OK. | `npm run backend:validate`: typecheck, lint, build, OpenAPI validation, coverage, secrets, env examples, migration validation and production dependency audit passed. |
| Local check script | Hardened. | `scripts/check.mjs` now avoids `shell: true` child-process spawning on Windows and keeps output ASCII-only. |
| Frontend auth bridge regression test | OK. | Commit `d584519c5a...`; `HttpAuthBridge` now has tests proving API mode does not fabricate `mock.*` bearer tokens and still forwards a real context token when present. `npm run typecheck`, `npm run lint` and `npm run test` passed. |
| Production API container check | OK with one go-live warning. | `npm run production:check` inside the API container returned `ok=true`; the only warning was `SECRET_ROTATION_ATTESTATION_MISSING` for enabled provider scopes. |
| Production migration status | OK. | `npm run db:migration:status` inside the API container returned `pending=0`, `applied=19`, `total=19`. |
| Public endpoints and headers | OK. | Public `health`, `live`, `ready`, `version`, `billing/plans`, `dz23.com.br`, `www.dz23.com.br` and `app.dz23.com.br` returned `200`; API responses had `Cache-Control: no-store`, HSTS, CSP, Permissions-Policy and `X-Content-Type-Options`. |
| SaaS provisioning verifier | Hardened. | Commit `75560ed...`; `billing:provisioning:verify` now supports `--require-completed` / `REQUIRE_ONBOARDING_COMPLETED=true` to prove first-access completion and setup-token consumption after a real Stripe checkout. |

This evidence does not close the separate operator requirement to rotate and
attest every provider secret that was exposed during setup.

## Remaining Product Gates Before DZ23 1.0 Enterprise

These are not infrastructure blockers for the current backend, but they remain
required before declaring the whole product "100%":

| Area | Remaining gate |
| --- | --- |
| Secret hygiene | Rotate all enabled-provider secrets listed in `secret-rotation-go-live.md`, update Coolify/runtime values and revoke old values. |
| Admin and workspace modules | Finish real backend-backed views for Admin Master, Workspace, CRM/cadastros, reports, documents, uploads and operational settings. |
| Observability and DR | Prove Grafana/Prometheus/Loki/Uptime Kuma visibility, backup execution, restore rehearsal and disaster-recovery runbook evidence. |
| Final cleanup | Remove dead code, stale TODOs, debug artifacts and obsolete mocks; regenerate OpenAPI, runbooks, technical manual and client manual for the release tag. |
