# DZ23 Final Go-Live Checklist

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n nem app mobile nativo (ver `PLANO-MESTRE.md`).

Status date: 2026-07-14.

This document is the final operational checklist for DZ23 1.0 evidence. It is
not a marketing readiness claim. Do not paste secrets, raw webhook payloads,
cookies, tokens, payment URLs, QR codes, phone numbers, e-mails, hashes,
private keys or provider console exports here.

The exact next 24-hour execution sequence lives in
`docs/FINALIZATION-TRACKER.md` under
`2026-07-14 Next 24 Hours Go-Live Sequence`. Keep that tracker section as the
single source of truth for ordered closeout steps and the canonical priority
labels: `BLOCKER para go-live pago`, `HIGH`, `MEDIUM` and `POST-GO-LIVE`.

## Status Legend

- `OK confirmado`: validated in the current documented runtime line or by the
  latest provider evidence helper.
- `OK com evidencia historica`: validated in prior tracker/runbook evidence,
  but must be refreshed for the final release cut.
- `Pendente de teste real fresco`: implementation exists, but the final release
  needs a new real transaction/message/operator run.
- `Blocker`: must be resolved before unrestricted public go-live.
- `Pos-go-live`: not required for initial launch, but tracked for production
  maturity.

## Current Runtime Snapshot

Latest documented public collector evidence on 2026-07-14 returned HTTP `200`
for:

- `https://api.dz23.com.br/api/health`
- `https://api.dz23.com.br/api/live`
- `https://api.dz23.com.br/api/ready`
- `https://api.dz23.com.br/api/version`

The observed public build was:

- `4bca5b6ae4312bf2cd34cdbd3b0c929f34167577`

This proves public API availability at the time of the probe. It does not
replace provider settlement proof, secret-rotation attestation or
backup/restore evidence.

Release `6e598bf989176033cbf90b0d5c54ad50b71750e8` was observed running in the
API and frontend Coolify containers during the 2026-07-15 validation window.
Public API and frontend probes returned 200, `production:check` returned
`ok: true`, and `db:migration:status` returned `pending: 0`, `applied: 22`.
Current production context has since advanced to
`0d87b11cd4898f7d8352ec19f68949c254188110`; rerun current-runtime checks
against that commit before treating older `6e598bf` evidence as final-customer
evidence. This is deployment evidence for a prior release line, not a final
unrestricted go-live claim.
Post-release database backup `/home/ubuntu/dz23-backups/20260715T012531Z`
restored the DZ23 database successfully into an isolated temporary Postgres
container.

## Module Checklist

| Module | Status | Evidence now | Final action before unrestricted go-live |
| --- | --- | --- | --- |
| Frontend | OK historico for release `6e598bf`; recheck current `0d87b11` | Public API/frontends returned 200 and containers were observed on image tag `6e598bf989176033cbf90b0d5c54ad50b71750e8`. Historical route audit and CORS evidence remain recorded in `docs/FINALIZATION-TRACKER.md`. | Rerun `npm run smoke:public`, `npm run smoke:public:safe`, `npm run audit:routes` and authenticated browser smoke against current production commit `0d87b11` or after any route/CORS symptom. |
| Auth | OK with historical authenticated route evidence; recheck current `0d87b11` after Auth/session changes | Authenticated route audit used secure temporary password-file handling on deployed build `4bca5b6`; no secrets printed; 43 authenticated routes and 19 Admin Master routes returned OK. Runtime health for prior `6e598bf` was green. | Rerun authenticated smoke with `AUTH_PASSWORD_FILE` or `E2E_AUTH_PASSWORD_FILE` against current production commit `0d87b11` after any Auth/session change. |
| Billing | Pendente de teste real fresco | Billing repository, plans and checkout provider are implemented; `/api/billing/plans` is public and protected actions are backend-owned. | Rerun runtime `production:check`, billing plans smoke and paid checkout path allowed by the final release window. |
| Stripe | Blocker de prova real paga | Stripe is the only checkout provider (D10); webhook endpoints are `https://api.dz23.com.br/api/webhooks/stripe` and `/api/webhooks/stripe/connect`. A fresh paid Stripe proof for the release line is não verificado in this document. | Execute a fresh real paid Stripe checkout and rerun `go-live:evidence` with the exact checkout session id. Validate webhook signature, idempotency, tenant/company/workspace provisioning and active subscription/license. |
| License | OK com evidencia historica | License status/features/limits/check-feature are covered by historical production smoke and backend docs. | Refresh authenticated smoke for `/api/license/*` against the final build. |
| WhatsApp Meta | OK com evidencia historica recente; pendente prova exata final | Backend callback, signature validation and route contracts exist; latest 1440-minute evidence includes inbound message, outbound Sofia answer, workspace inbox update and dedupe evidence across WhatsApp/Sofia channels. | Send or select a fresh real message to the official Meta number, confirm provider-side delivery to `/api/webhooks/meta/whatsapp`, and rerun evidence with the exact provider message id. |
| Evolution | OK com evidencia historica recente; pendente prova exata final | Evolution route, event normalization, instance routing and provider-origin database evidence exist; latest 1440-minute evidence includes inbound message, outbound Sofia answer, workspace inbox update and dedupe evidence. | Send a fresh real external customer message to the paired Evolution instance and validate the exact `WHATSAPP_MESSAGE_ID` with `go-live:evidence`. |
| Infra | OK historico for release `6e598bf`; recheck current `0d87b11` | Public API/frontend probes were 200 for the prior release line; runtime `production:check` returned `ok: true`; `db:migration:status` returned `pending: 0`, `applied: 22`. | Rerun private container `production:check`, `db:migration:status`, `smoke:version` and stability window against current production commit `0d87b11`. |
| Security | Blocker | Secret scan is clean locally, but production rotation must be proven inside the deployed API runtime. A local shell with no runtime secrets can report zero required scopes and does not clear production. | Rotate active provider/runtime secrets, revoke old values, rerun runtime `security:runtime-inventory`, `security:rotation-plan`, `security:rotation`, `production:check` and `go-live:validate`, then set `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` from private operator evidence only. |
| Backup/DR | OK for database dumps; volume/object restore pending | Backup source `/home/ubuntu/dz23-backups/20260715T012531Z`: the DZ23 dump restored into an isolated temporary Postgres container with 45 public tables and 22 applied migrations; the temporary restore container was removed. | Add persistent volume/object storage restore evidence (MinIO, Qdrant, Ollama and Coolify state), RPO/RTO and rollback owner in the final DR runbook before claiming full DR coverage. |
| Observability | Pos-go-live | Readiness endpoints and logging contracts exist; dashboard evidence remains incomplete. | Before full public claim, record Grafana/Prometheus/Loki/Uptime Kuma or equivalent dashboard evidence and alert ownership. |

## Operational Pending Gates

These gates are the real remaining work. They must not be replaced by broad
"all green" wording.

## User-Facing Pending Classification

This is the current evidence-based classification of what still matters to a
real end user. Do not move an item to `OK` without fresh evidence in
`docs/FINALIZATION-TRACKER.md` or a referenced runbook. Keep the ordered
closeout checklist in the tracker, not duplicated here.

| Classification | Item | Why it matters | Current evidence |
| --- | --- | --- | --- |
| BLOCKER para go-live pago | Secret rotation attestation | Public launch cannot rely on secrets known to have required rotation until old values are revoked and attestation exists. | `security:rotation` remains intentionally fail-closed until `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` are set from real operator evidence. |
| BLOCKER para go-live pago when WhatsApp is a launch channel | Fresh WhatsApp/Sofia exact-message proof | A launch channel must prove a real customer message reaches Sofia and produces an outbound answer. | Recent window evidence shows inbound, outbound answer, inbox update and dedupe; final signoff still needs `go-live:evidence` with the exact launch `WHATSAPP_MESSAGE_ID`. |
| BLOCKER para go-live pago | Stripe paid money path | A paying customer must not be charged without signed webhook, provisioning, license and idempotency proof for the exact checkout. | Fresh paid Stripe proof for the release line: pendente (não verificado neste documento). |
| BLOCKER para go-live pago when promised | Enterprise self-service checkout | Enterprise buyers cannot self-serve unless a real approved Stripe price exists. | Enterprise stays unavailable for self-service until `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH` and/or `STRIPE_PRICE_ENTERPRISE_YEARLY` are configured. If Enterprise is manual/custom, this is optional for launch. |
| HIGH | Backup/restore refresh after schema-changing deploy | Restore rehearsal exists, but every schema-changing cut needs a fresh backup/rehearsal line before unrestricted launch claims. | The DZ23 dump from `/home/ubuntu/dz23-backups/20260714T023555Z` restored into an isolated temporary Postgres container; that dump predates later migrations. |
| HIGH | Final release smoke, OpenAPI and route/CORS recheck | A final customer should only use the release line after route/auth/CORS checks are refreshed for that line or after any connectivity symptom. | Current deployed-build evidence is OK for `4bca5b6`, but it must be rerun after any frontend/API deploy, CORS env change, `429`, timeout, login or route rendering symptom. |
| MEDIUM | Observability dashboards and alert ownership | Operators need dashboards, alert routing and log access for sustained service quality. | Readiness/log-count runbook exists; dashboard/monitor ownership evidence is still incomplete. |
| MEDIUM | Object storage/persistent volume restore evidence | Database restore is not the full DR story if files or volumes are required for customer workflows. | Backup artifact integrity and database restore rehearsal are recorded; persistent volume/object restore evidence still needs a final runbook record. |

### Enterprise Envs

Status: `Blocker` only if Enterprise must be self-service at launch.

Required runtime names:

- `STRIPE_PRICE_ENTERPRISE_MONTHLY`
- `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
- `STRIPE_PRICE_ENTERPRISE_YEARLY`

At least one approved real value is required to expose that cycle as automatic
checkout. Without those envs, Enterprise must remain unavailable for public
self-service checkout or be documented as manual/custom sales. Do not invent or
hardcode Enterprise pricing in docs or code.

### Secret Rotation Attestation

Status: `Blocker`.

The rotation gate remains intentionally fail-closed until active provider and
runtime secrets are rotated in their owner systems, old values are revoked and
operator evidence exists outside Git. Only then may operators set:

- `SECRET_ROTATION_ATTESTED_AT`
- `SECRET_ROTATION_ATTESTED_SCOPES`

Never set attestation envs to make `security:rotation` pass without real
rotation and revocation.

### WhatsApp/Sofia Fresh Proof

Status: `Pendente de teste real fresco`.

Sofia native remains the critical path. Final channel
proof must use a real customer-origin message for the launch channel:

- Meta: provider-side delivery to `/api/webhooks/meta/whatsapp`, valid
  signature, inbound `received`, Sofia outbound `answered` and sanitized logs.
- Evolution: external customer message to the paired instance, inbound
  `received`, Sofia outbound `answered`, inbox update and dedupe evidence.

Use `WHATSAPP_MESSAGE_ID` with `go-live:evidence` for the exact message being
released.

### Route Audit And CORS Investigation

Status: `OK no build implantado em 2026-07-14`.

Fresh route audit and CORS evidence was re-run against the deployed build:

- `npm run audit:routes`: OK.
- `checkedAt`: `2026-07-14T23:27:48.493Z`.
- Marketing routes: 1/1 OK.
- Public app routes: 5/5 OK.
- Authenticated app routes: 43/43 OK.
- Admin Master routes: 19/19 OK.
- Findings: 0.
- Blocking findings: 0.

The earlier transient browser CORS failure on `PUT /api/workspace/recents`
was not reproduced. Manual preflight for that endpoint also returned valid
CORS headers for `https://app.dz23.com.br`, including `PUT` and the expected
request headers.

Re-run after any frontend/API deploy:

- public route smoke;
- authenticated route audit with secure password-file handling;
- CORS preflight allowlist for official app, marketing, approved preview and
  localhost development origins;
- explicit rejection of untrusted origins and no wildcard CORS;
- investigation of any `429`, timeout, login connectivity or route rendering
  failures before treating the smoke as clean.

### Backup And Restore

Status: `OK com evidencia historica recente; repetir apos novo backup final`.

Current rehearsal evidence is recorded for backup line
`/home/ubuntu/dz23-backups/20260714T023555Z`:

- DZ23 Postgres dump restored into an isolated temporary `postgres:18-alpine`
  container with 38 tables and 21 schema migrations.
- Temporary restore containers were removed.

Before unrestricted launch, repeat the backup and restore rehearsal after any
schema-changing deploy, include persistent volume/object storage evidence, and
record RPO/RTO plus rollback owner and command path.

Do not run destructive migrations or unrestricted launch without this evidence.

### Observability

Status: `Pos-go-live` for the first controlled launch, but required before any
`100% enterprise-ready` claim.

Required evidence:

- uptime/availability monitor for API and public frontend domains;
- structured log access for API/provider errors;
- dashboard or equivalent evidence for database, Redis, storage, Qdrant/AI
  memory, billing webhooks and Sofia/WhatsApp dispatch;
- alert ownership and escalation path;
- confirmation that observability credentials are not exposed in frontend
  bundles or docs.

### Mobile

Status: `Pos-go-live`.

Current PWA/browser access is the mobile-compatible surface. Native iOS/Android
apps are out of the v1 scope (web responsive/PWA, D12).

## Required Validation Commands

Run from the repository root unless the command explicitly says otherwise.

Public and static checks:

```bash
npm run security:secrets
npm run smoke:public
npm run smoke:public:safe
npm run smoke:tls
npm run go-live:preflight
```

OpenAPI:

```bash
npm --prefix backend run build
npm --prefix backend run openapi:validate
```

Private runtime checks inside the deployed API container:

```bash
npm run production:check
npm run db:migration:status
npm run security:runtime-inventory
npm run security:rotation-plan
```

Final release gate, only after real provider-side rotation and old-value
revocation:

```bash
npm run security:rotation
npm run production:check
npm run go-live:validate
```

Authenticated smoke with secure password-file handling:

```bash
API_BASE_URL=https://api.dz23.com.br \
AUTH_EMAIL=operator@example.invalid \
AUTH_PASSWORD_FILE=placeholder-secure-runtime-password-file \
npm --prefix backend run production:smoke
```

Use real operator values only in the secure shell. Do not paste them in Git,
chat, screenshots or docs.

## Provider Evidence Helper

`go-live:evidence` reads runtime database evidence after real provider-origin
events and prints sanitized proof only. It does not create payments, send
WhatsApp messages, forge webhooks or print raw payloads/secrets.

Run inside the API runtime or a secure shell with `DATABASE_URL` already
available:

```bash
npm run go-live:evidence -- --since-minutes 60
```

For a fresh Stripe transaction, capture the checkout/session id privately and
run:

```bash
CHECKOUT_SESSION_ID=real-id-from-secure-operator-shell \
npm run go-live:evidence -- --since-minutes 120
```

Equivalent explicit flag form:

```bash
npm run go-live:evidence -- --since-minutes 120 --checkout-session-id real-id-from-secure-operator-shell
```

For a fresh WhatsApp provider message, capture the provider message id
privately and run:

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=evolution \
npm run go-live:evidence -- --since-minutes 120
```

Use `WHATSAPP_PROVIDER=meta_whatsapp` for Meta evidence. The command masks
provider ids, phone-like contacts, e-mails and payload hashes.

Expected fresh Stripe proof:

- processed provider-origin Stripe webhook;
- onboarding/provisioning record for the checkout;
- tenant, company, user and workspace present;
- setup token stored as hash only;
- active subscription or license.

Expected fresh WhatsApp proof:

- provider-origin inbound `received`;
- Sofia outbound `answered`;
- WhatsApp inbox workspace record updated;
- no duplicate rows for the same provider message id.

## Remaining Gaps

Unrestricted public go-live remains blocked until:

1. Active provider/runtime secrets are rotated, old values revoked and
   attestation is set from private operator evidence.
2. If WhatsApp is part of the launch promise, a fresh customer-origin message
   proves inbound, Sofia answer, outbound delivery and inbox/audit records for
   the selected channel and exact message id.
3. A fresh Stripe paid transaction proves payment, signed webhook processing,
   idempotency and tenant/license provisioning.
4. Final OpenAPI validation and public smoke are green for the release commit.
5. If Enterprise is sold self-service at launch, approved real Enterprise Stripe
   price envs are configured and validated.

Hardening still required before a full enterprise-ready claim:

1. Refresh backup and restore rehearsal after any schema-changing deploy and add
   object storage/persistent-volume restore evidence.
2. Record observability dashboard, monitor and alert ownership evidence.
3. Confirm native mobile status remains PWA/browser-only unless native apps are
   promoted into the launch scope.
