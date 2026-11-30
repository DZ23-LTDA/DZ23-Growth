# DZ23 Go-Live Checklist

> Documento histórico; o produto atual não inclui Woovi/OpenPix nem n8n (ver `PLANO-MESTRE.md`).

Status date: 2026-07-15.

This checklist is sanitized. Do not paste secrets, raw env values, cookies,
tokens, private keys, payment URLs, QR codes, raw webhook payloads, phone
numbers, customer identifiers or provider console exports here.

This is the short incremental go-live gate. It does not replace:

- `docs/FINAL-GO-LIVE-AUDIT-2026-07-15.md` for the current final
  QA/security/docs audit view;
- `docs/FINALIZATION-TRACKER.md` for current evidence and blockers;
- `docs/GO-LIVE-REMAINING.md` for the remaining gate model;
- `docs/dz23-final-go-live-checklist.md` for module-by-module status;
- `docs/infra-backup-observability-runbook.md` for backup, restore and
  observability commands;
- `docs/secret-rotation-go-live-checklist.md` for rotation scope handling;
- `docs/coolify-redeploy-recovery-runbook.md` for Coolify recovery commands.

Current operational context: public API `/api/version` now reports build
`b84e34a0cc5e` in `production`. In the latest 2026-07-15 QA/Go-live cycle,
`smoke:version`, `smoke:public`, `security:secrets` and `smoke:e2e:users`
passed against the public/runtime surface where applicable. The authenticated
E2E used local temporary password files removed at command exit; no password,
token, cookie or secret was printed. Older consolidated evidence exists for
prior builds, including `f6a908d`, `fe9a382`, `b20aad7`, `797a88a`, `f68a874`,
`024fd69e08ec` and the infra audit build `01b2c57b35da`, but those results are
historical until rerun against the current build. The current documented
blockers still apply: Enterprise Stripe price/self-service mode, production
secret rotation attestation, real paid Stripe provider-origin proof, WhatsApp
provider proof, DR persistent/object restore proof and observability ownership. Evolution must
be treated as not `open` until a fresh post-current-build diagnostic says
otherwise. This is a controlled public/runtime-smoke green path only for checks
actually executed, not a 100% unrestricted paid/customer go-live claim while
blockers remain open.

Current audit note: `docs/FINAL-GO-LIVE-AUDIT-2026-07-15.md` confirms that
`DZ23_VALIDATION_2026-07-08.md` is absent in this checkout, the available
`DZ23_VALIDATION_2026-07-09.md` is historical, and current OpenAPI artifacts
exist with 124 backend paths plus 10 frontend contract paths. Treat the audit
doc as the compact blocker list for final signoff.

## Pronto Agora

These items can be used for controlled operator confidence now, assuming the
current runtime checks are rerun and aligned with build `fe9a382`:

- Public API health surface: `/api/health`, `/api/live`, `/api/ready` and
  `/api/version`.
- Public frontend availability for the official domains after TLS smoke.
- Authenticated E2E path for the executed coverage only: current production
  E2E reports `4 passed` and `4 skipped`.
- Runtime deploy visibility when `ops:evidence` confirms API/frontend
  containers and build SHA without printing env values.
- Database migration status when the API container reports no pending
  migrations.
- Admin/operator status reporting using sanitized logs, counts and event codes
  only.

Acceptance criteria:

- The observed `/api/version` build matches `fe9a382` or the exact intended
  production commit for the launch decision.
- `production:check` is OK or has only documented non-blocking warnings; the
  current documented warnings are Enterprise checkout env and secret rotation
  attestation. These warnings remain blockers for unrestricted public go-live.
- `db:migration:status` reports zero pending migrations.
- Public smoke and TLS checks pass for the official launch domains.
- No raw secrets or provider payloads are copied into docs, chat or tickets.

## Pronto Controlado

These items are acceptable for a controlled launch, pilot, internal review or
manual operator flow, but must not be presented as unrestricted paid go-live:

- Starter/customer access flow after public smoke and E2E auth remain green.
- Sofia web/app usage where the launch promise does not depend on a fresh real
  WhatsApp provider-origin proof.
- Operations runbook usage for health, logs, backups and evidence collection.
- Existing database backup/restore evidence for Postgres, provided the release
  line has not changed schema since the recorded rehearsal.

Controlled-launch guardrails:

- Keep Enterprise self-service checkout disabled or documented as manual until
  approved Stripe Enterprise price envs exist.
- Keep WhatsApp/Sofia launch claims limited to the provider/channel with fresh
  proof.
- Keep secret rotation listed as open until provider-side rotation, revocation
  and attestation are complete.
- Keep DR claims limited to what was rehearsed; database restore proof does not
  cover persistent volumes or object storage.

## Bloqueadores Externos

These are real blockers for unrestricted paid/customer go-live. Do not close
them with synthetic payloads or broad "all green" wording.

| Gate                                       | Status                                                                             | Required external action                                                                                                                                                           | Go-live risk if open                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Sofia WhatsApp real proof / Evolution open | Blocker when WhatsApp is a launch channel; current docs show Evolution is not `open` (`connecting` in older checklist/tracker entries, `close` in infra audit) | Pair/reopen the selected provider session until it is `open`, send a fresh external customer-origin message and validate the exact provider message id.                            | The advertised WhatsApp channel may not answer real customers.                                                         |
| Meta inbound proof                         | Blocker when Meta is the launch WhatsApp provider                                  | Deliver a fresh provider-origin Meta inbound event to the production webhook and validate exact message evidence.                                                                  | Meta channel may be configured but unproven for real inbound delivery.                                                 |
| Stripe paid provider-origin proof          | Blocker                                                                            | Complete a real paid Stripe checkout through the provider path and validate the exact checkout session id.                                                                        | A customer may pay without proven signed webhook, idempotency, provisioning, subscription/license and ledger evidence. |
| Enterprise Stripe price/env                | Blocker only for self-service Enterprise                                           | Approve real Stripe Price IDs and configure `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH` and/or `STRIPE_PRICE_ENTERPRISE_YEARLY`, or keep Enterprise manual/custom. | Enterprise checkout may be unavailable or commercially wrong. Keep Enterprise manual/custom if not approved.           |
| DR persistent volume rehearsal             | Blocker for full DR claim                                                          | Rehearse restore for MinIO, Qdrant, Ollama volume and Coolify config into isolated targets.                                                                                        | Database restore may pass while files, vectors, models or platform config remain unrecoverable.                        |
| Secret rotation attestation                | Blocker                                                                            | Rotate active runtime/provider secrets in owner systems, update runtime secret store, redeploy/restart affected services, revoke old values and attest from private evidence only. | Production may launch with stale or unrevoked credentials.                                                             |

## Comandos De Validacao

Run from the repository root unless noted. Replace placeholders with approved
operator values in the private shell only.

Public/runtime evidence:

```powershell
$env:API_EXPECTED_BUILD_SHA = "fe9a382"
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
Remove-Item Env:API_EXPECTED_BUILD_SHA -ErrorAction SilentlyContinue
```

Full sanitized operations collector:

```powershell
$env:API_EXPECTED_BUILD_SHA = "fe9a382"
$env:OPS_SSH_TARGET = "dz23-prod"
npm run ops:evidence
Remove-Item Env:API_EXPECTED_BUILD_SHA,Env:OPS_SSH_TARGET -ErrorAction SilentlyContinue
```

Runtime checks inside the deployed API container:

```bash
API_CONTAINER="$(ssh dz23-prod "sudo -n docker ps --filter name=ilpq1qfz496ec30yng1eg14g --format '{{.Names}}' | head -n 1")"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run db:migration:status"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run db:migration:run"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run db:migration:status"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run production:check"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run infra:diagnostics"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run security:runtime-inventory"
ssh dz23-prod "sudo -n docker exec $API_CONTAINER npm run security:rotation-plan"
```

For any build that includes POS outbox `effect_key` behavior, the second
`db:migration:status` must show
`20260715010000_pos_outbox_effect_keys` applied before public smoke or
customer-facing traffic depends on that behavior.

Stripe paid proof, after a real paid provider checkout exists:

```powershell
$env:CHECKOUT_SESSION_ID = "<real-id-from-secure-operator-shell>"
npm run go-live:evidence -- --since-minutes 120 --checkout-session-id $env:CHECKOUT_SESSION_ID
Remove-Item Env:CHECKOUT_SESSION_ID -ErrorAction SilentlyContinue
```

Sofia WhatsApp proof for Evolution:

```bash
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
```

Sofia WhatsApp proof for Meta, only if Meta is the launch provider:

```bash
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120
```

Final secret-rotation gate, only after real provider-side rotation and
old-value revocation:

```bash
npm run security:rotation
npm run production:check
CHECKOUT_SESSION_ID="<real-paid-checkout-id>" \
WHATSAPP_MESSAGE_ID="<real-provider-message-id>" \
WHATSAPP_PROVIDER="evolution-or-meta_whatsapp" \
GO_LIVE_ENTERPRISE_CHECKOUT_MODE="manual-or-self_service" \
DR_RESTORE_REHEARSAL_AT="<iso-timestamp-from-private-rehearsal>" \
DR_RESTORE_REHEARSAL_SCOPES="database,minio,qdrant,ollama,coolify" \
DR_RESTORE_REHEARSAL_ARTIFACT="<non-secret-evidence-reference>" \
npm run go-live:validate
```

`go-live:validate` now fails closed unless the final paid Stripe proof, Sofia
provider-origin proof, Enterprise checkout mode and DR restore rehearsal are
all represented by sanitized evidence inputs. It rejects broad
`SECRET_ROTATION_ATTESTED_SCOPES=all`; use explicit scopes from
`security:rotation-plan` after provider-side rotation and old-value revocation.

Backup artifact integrity:

```bash
ssh dz23-prod "latest=\$(sudo -n find /home/ubuntu/dz23-backups -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-); echo \"latest=\$latest\"; cd \"\$latest\" && sha256sum -c SHA256SUMS"
```

## Comandos De Rollback

Rollback must preserve env values and avoid destructive database actions unless
an incident owner explicitly approves a restore window.

Preferred application rollback:

1. In Coolify, redeploy the last known-good API and frontend image/commit.
2. Do not change env values during rollback unless the incident is caused by a
   known bad env change.
3. Validate the rollback with `smoke:version`, `smoke:public:safe`,
   `smoke:tls`, `ops:evidence`, `production:check` and
   `db:migration:status`.

Recovery-only API container restart path, when Coolify reports deployment
complete but the API container is missing or exited and no deployment is
active:

```bash
ssh dz23-prod "sudo -n docker compose --project-directory /data/coolify/applications/ilpq1qfz496ec30yng1eg14g -f /data/coolify/applications/ilpq1qfz496ec30yng1eg14g/docker-compose.yaml up -d"
```

Post-rollback validation:

```powershell
$env:API_EXPECTED_BUILD_SHA = "<rolled-back-known-good-sha>"
$env:OPS_SSH_TARGET = "dz23-prod"
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
npm run ops:evidence
Remove-Item Env:API_EXPECTED_BUILD_SHA,Env:OPS_SSH_TARGET -ErrorAction SilentlyContinue
```

Database rollback rule:

- Do not restore production data as a normal deploy rollback.
- Restore production only after incident approval, explicit backup selection,
  RPO/RTO acceptance and a verified rehearsal in an isolated target.
- Use `docs/infra-backup-observability-runbook.md` for rehearsal patterns.

## Evidencia Exigida

Minimum evidence before unrestricted paid go-live:

- API/frontend: intended production build SHA, container health, public smoke,
  TLS smoke and sanitized `ops:evidence`.
- Backend runtime: `production:check`, `db:migration:status`,
  `infra:diagnostics`, runtime inventory and rotation plan from the deployed
  API container.
- Sofia WhatsApp: fresh provider-origin external customer message, exact
  provider message id, inbound received, Sofia outbound answered, inbox update
  and sanitized logs.
- Stripe paid path: real provider-origin paid checkout, signed webhook,
  idempotent replay proof, provisioning proof, active subscription/license and
  exact checkout session id evidence.
- Enterprise self-service: approved real Stripe Enterprise price env evidence,
  or explicit manual/custom sales decision.
- Secret rotation: provider-side rotation, runtime secret-store update,
  redeploy/restart of affected services, old-value revocation and private
  operator attestation.
- DR: current database backup integrity, isolated database restore rehearsal,
  and separate persistent volume/object restore rehearsal for MinIO, Qdrant,
  Ollama volume and Coolify config.
- Observability: uptime monitor or dashboard evidence, alert owner and
  sanitized log access path. Current public blocker: `status.dz23.com.br`
  redirects to `/setup-database`, so the status page must be initialized or
  replaced before unrestricted public go-live.

Persistent-volume DR backlog to rehearse in isolated targets:

- `minio_dz23_data`
- `qdrant_dz23_data`
- `ollama-dz23`
- `coolify-db`
- `coolify-redis`
- Coolify compose/env backup files

The release may be reported as "controlled runtime green" only when the
runtime checks pass. It must remain "not unrestricted paid go-live ready" until
the external blockers above are closed with fresh evidence.
