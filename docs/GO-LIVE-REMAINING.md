# DZ23 Go-Live Remaining Items

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n, app mobile nativo nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Status date: 2026-07-14.

This file is intentionally sanitized. Do not paste secret values, connection
strings, cookies, tokens, private keys, hashes, screenshots with secrets, or
provider console exports here.

## Final Checklist

Use `docs/dz23-final-go-live-checklist.md` as the current module-by-module
cut line. This file tracks remaining gates and commands; the final checklist
separates `OK confirmado`, `OK com evidencia historica`,
`Pendente de teste real fresco`, `Blocker` and `Pos-go-live`.

For the exact next 24-hour execution order and priority taxonomy, use
`docs/FINALIZATION-TRACKER.md` section
`2026-07-14 Next 24 Hours Go-Live Sequence`. Do not duplicate that sequence in
other docs; update the tracker when new evidence appears.

Latest documented public collector evidence on 2026-07-14 returned HTTP `200`
for `/api/health`, `/api/live`, `/api/ready` and `/api/version` on build
`4bca5b6ae4312bf2cd34cdbd3b0c929f34167577`. Authenticated route audit on the
same deployed line returned 0 findings. This is runtime and application-route
evidence only. It does not replace provider-origin proof, secret-rotation
attestation or backup/restore evidence.

Release `6e598bf989176033cbf90b0d5c54ad50b71750e8` was previously observed
running in the API and frontend Coolify containers during the 2026-07-15
validation window. Current production context has since advanced to
`0d87b11cd4898f7d8352ec19f68949c254188110`; rerun runtime security inventory,
rotation plan, public smokes and authenticated checks against this current
production commit before using the older `6e598bf` evidence as a final-customer
claim. Post-release backup `/home/ubuntu/dz23-backups/20260715T012531Z`
restored DZ23 and n8n into isolated temporary Postgres containers, but
persistent volume/object storage restore proof remains separate.

## Current Gate Model

Public go-live is still blocked by formal provider-side secret rotation and
runtime attestation. The repository has the following security gates:

- `npm run security:secrets`: scans versioned files for committed secrets.
- `npm run security:runtime-inventory`: prints runtime scope/env presence
  booleans and counts only.
- `npm run security:rotation-plan`: prints the sanitized operator rotation
  plan for configured scopes.
- `npm run security:rotation`: fails closed until active scopes have real
  rotation attestation.
- `npm run production:check`: passes with a controlled rotation warning unless
  `REQUIRE_SECRET_ROTATION_ATTESTATION=true` is enabled, then fails closed when
  attestation is missing.
- `npm run go-live:validate`: final gate; runs production readiness, migration
  status, and secret rotation attestation.

Do not set `SECRET_ROTATION_ATTESTED_AT` or
`SECRET_ROTATION_ATTESTED_SCOPES` until provider-side rotation is complete,
old values are revoked, and private operator evidence exists outside Git.

Local-shell warning: if `security:runtime-inventory`, `security:rotation-plan`
or `security:rotation` runs outside the deployed API runtime with no production
secrets loaded, it can report zero required scopes. That is expected for the
empty shell and is not a production go-live attestation. The authoritative
security gate must run where the production runtime envs are actually present.

## Pending Rotation Scopes

The exact required set is runtime-derived by `security:rotation`. The table
below lists the known scope contract from the scripts; a scope becomes a
go-live blocker when its runtime envs indicate that integration is enabled.
Independent optional integrations are counted per configured secret: an absent
fallback provider key is not a blocker unless that provider/key is present or
the corresponding runtime mode is enabled.

| Scope | Runtime env names only | Required go-live action |
| --- | --- | --- |
| `core` | `JWT_SECRET`, `DATABASE_URL`, `REDIS_URL`, `MINIO_SECRET_KEY`, `INTERNAL_SERVICE_TOKEN` | Rotate or replace the runtime secret in its owner system, update Coolify/runtime secret store, restart API/internal consumers, validate readiness/login, then revoke old values. |
| `stripe` | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | Rotate in Stripe, update webhook/runtime envs, validate checkout and signed webhook, reject invalid signatures, then revoke old values. |
| `meta-whatsapp` | `META_APP_SECRET`, `WHATSAPP_APP_SECRET`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_VERIFY_TOKEN` | Rotate in Meta/WhatsApp, validate challenge and signed webhook, validate controlled outbound/inbound message smoke, then revoke old values. |
| `evolution` | `EVOLUTION_API_KEY`, `EVOLUTION_WEBHOOK_SECRET` | If enabled, rotate Evolution credentials, validate backend status/test-message and signed webhook, then revoke old values. |
| `email` | `RESEND_API_KEY`, `SMTP_PASSWORD` | Rotate mail provider credentials, validate controlled transactional email and sender domain, then revoke old values. |
| `qdrant` | `QDRANT_API_KEY` | If Qdrant auth is enabled, rotate API key, validate `/api/ready` AI memory and Sofia memory/RAG smoke, then revoke old value. |
| `observability` | `GRAFANA_API_TOKEN`, `SENTRY_DSN`, `POSTHOG_KEY` | Rotate server-side observability credentials, validate event/log delivery and frontend bundle hygiene, then revoke old values. |
| `web-push` | `VAPID_PRIVATE_KEY` | If push is enabled, rotate VAPID key pair, validate push subscription smoke, then revoke old value where applicable. |

## Missing Envs To Track

Do not infer production state from a local shell. The authoritative check is
inside the deployed API runtime:

```bash
npm run security:runtime-inventory
npm run security:rotation-plan
npm run production:check
```

The production env contract checked by `production:check` includes these
required runtime names:

- `NODE_ENV`
- `SERVICE_VERSION`
- `BUILD_SHA`
- `API_PUBLIC_URL`
- `APP_PUBLIC_URL`
- `DATABASE_URL`
- `REDIS_URL`
- `JWT_SECRET`
- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `CORS_ORIGIN`
- `MINIO_INTERNAL_ENDPOINT`
- `MINIO_ENDPOINT`
- `MINIO_ACCESS_KEY`
- `MINIO_SECRET_KEY`
- `MINIO_BUCKET_DZ23_STORAGE`
- `QDRANT_URL`
- `QDRANT_INTERNAL_URL`
- `INTERNAL_SERVICE_TOKEN`

Documented production evidence from the existing rotation checklist reports
`requiredMissingEnvKeys=0` and optional/fallback absences for:

- `GOOGLE_SPEECH_API_KEY`
- `GOOGLE_TTS_API_KEY`

Revalidate this in the target runtime before public go-live. Optional/fallback
absences are not blockers unless the related provider mode is enabled.

## Real Smokes Still Required

Before unrestricted public go-live, collect private operator evidence for:

- `core`: `production:check`, `db:migration:status`, login, refresh, logout,
  and `/api/ready`.
- `whatsapp`: real customer-message smoke through the paired provider with
  inbound, Sofia response, outbound delivery, and sanitized logs.
- `ai-providers`: Sofia text smoke and active STT/TTS/document provider smokes.
- `email`: controlled first-access/password-reset email path.
- `storage`: readiness plus internal put/get/delete object smoke, without
  exposing MinIO credentials.
- `qdrant`: readiness plus Sofia memory/RAG smoke if auth/key mode is enabled.
- `observability`: event/log arrival and confirmation that frontend bundles do
  not contain server-side secrets.
- `backup`: current backup execution and restore rehearsal evidence for
  Postgres and persistent service volumes.

## Operational Blockers And Fresh Proof

The current operational language is:

- `enterprise-envs`: blocked for self-service Enterprise until at least one
  approved real `WOOVI_PRICE_ENTERPRISE_MONTHLY_CENTS` or
  `WOOVI_PRICE_ENTERPRISE_YEARLY_CENTS` value is configured. If not configured,
  Enterprise must remain manual/custom rather than automatic checkout.
- `secret-rotation-attestation`: blocked until provider-side rotation,
  old-value revocation and private operator evidence exist. Do not set
  `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` just to
  clear the gate.
- `whatsapp-sofia-fresh-proof`: pending fresh customer-origin message proof for
  the selected launch channel. Sofia native is the critical path; n8n remains
  optional. The latest 1440-minute runtime evidence recheck found inbound
  message evidence, outbound Sofia answer evidence, workspace inbox update and
  dedupe evidence; rerun with the exact real provider message id for final
  release signoff.
- `route-audit-cors`: current deployed-build evidence is OK for
  `4bca5b6ae4312bf2cd34cdbd3b0c929f34167577`. The authenticated
  route audit recheck finished with 1/1 marketing, 5/5 public app, 43/43
  authenticated app and 19/19 Admin Master routes, with 0 findings and 0
  blocking findings. Manual preflight for `/api/auth/login` returned valid
  specific-origin CORS for `https://dz23.com.br`, `https://www.dz23.com.br`,
  `https://app.dz23.com.br`, the approved Lovable preview, `localhost:8080`
  and `localhost:5173`. Reopen this gate after any frontend/API deploy, CORS
  env change, `429`, timeout, login connectivity or route rendering symptom.
- `backup-restore`: current non-production restore rehearsal is recorded for
  backup line `/home/ubuntu/dz23-backups/20260715T012531Z`. DZ23 and n8n dumps
  restored successfully into isolated temporary Postgres containers and the
  temporary containers were removed. DZ23 restored with 45 public tables and 22
  applied migrations; n8n restored with 67 public tables, 38 workflows and 31
  credentials. Persistent volume/object storage restore evidence remains a
  separate DR gate.
- `observability`: not a substitute for launch blockers, but required before a
  full enterprise-ready claim. Record dashboard/monitor/alert ownership and
  confirm observability secrets do not leak to frontend/docs.
- `mobile`: post-go-live unless native apps become part of the launch promise.
  The current mobile-compatible surface is the PWA/browser flow; native
  iOS/Android requires separate build and release evidence.

## Pending Classification

Use this section only as a short explainer for final-user communication. The
canonical ordered list remains `docs/FINALIZATION-TRACKER.md`.

### BLOCKER para go-live pago

- Secret rotation attestation: requires real provider-side rotation,
  old-value revocation and private operator evidence before setting attestation
  envs.
- Enterprise self-service checkout, only if promised at launch: requires real
  approved `WOOVI_PRICE_ENTERPRISE_MONTHLY_CENTS` and/or
  `WOOVI_PRICE_ENTERPRISE_YEARLY_CENTS`.
- WhatsApp/Sofia, only if WhatsApp is a launch channel: requires fresh
  exact-message evidence for the selected provider message id.

### HIGH

- Final release smoke, OpenAPI validation and route/CORS recheck after any
  deploy, CORS env change or login/connectivity symptom.
- Backup/restore refresh after any schema-changing deploy or before an
  unrestricted launch claim.

### MEDIUM

- Observability dashboards, alert ownership and structured log access proof.
- Object storage/persistent-volume restore evidence.
- DR/RPO/RTO ownership beyond the already rehearsed database backup line.

### POST-GO-LIVE

- Native iOS/Android apps: optional unless mobile native delivery is added to
  the launch promise; current mobile-compatible surface is PWA/browser.
- Stripe legacy/fallback smoke unless Stripe remains intentionally configured
  as a launch fallback.

## Final Release Sequence

Run only after real provider-side rotation and old-value revocation:

```bash
npm run security:secrets
npm run security:rotation-plan
npm run security:rotation
npm run production:check
npm run go-live:validate
```

If `security:rotation` fails, the correct status is still blocked. Do not turn
the failure into an attestation unless the provider rotations and revocations
were actually completed.

## Provider Evidence Command

After a real Woovi transaction or real WhatsApp provider message, collect
sanitized database evidence from the API runtime or a secure shell with
`DATABASE_URL` already available:

```bash
npm run go-live:evidence -- --since-minutes 60
```

For a specific Woovi proof, set the checkout id only in the secure shell:

```bash
CHECKOUT_SESSION_ID=real-id-from-secure-operator-shell \
npm run go-live:evidence -- --since-minutes 120
```

For a specific WhatsApp proof, set the message id and provider only in the
secure shell:

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=evolution \
npm run go-live:evidence -- --since-minutes 120
```

Use `WHATSAPP_PROVIDER=meta_whatsapp` for Meta. The helper masks provider ids,
contacts, e-mails and payload hashes and must not be used as a substitute for
creating the real provider-origin event.
