# DZ23 Deploy 3980fa8+ Readiness Runbook

Status date: 2026-07-15.

Scope: operational deployment order for API/frontend release `3980fa8+` and
database migration `20260715010000_pos_outbox_effect_keys.sql`. This runbook is
sanitized. Do not paste secrets, raw environment values, cookies, payment URLs,
QR codes, provider payloads, customer identifiers or private database URLs into
docs, tickets or chat.

This document is a readiness and operator checklist only. It does not authorize
this agent to execute a real deploy, access the server or change runtime
configuration.

## Release Risk

Migration `20260715010000_pos_outbox_effect_keys.sql` adds
`pos_sale_integration_outbox.effect_key` plus unique/pending indexes. Any API
or worker path deployed from `3980fa8+` that writes, reads or deduplicates POS
outbox effects by `effect_key` must not receive dependent traffic until the
target runtime database reports this migration as applied.

The safe order is:

1. Deploy the target API/frontend build.
2. Apply pending database migrations from the deployed API container.
3. Run runtime readiness checks.
4. Run public and authenticated smoke.
5. Only then consider traffic/customer claims for paths depending on
   `effect_key`.

## Preconditions

- Confirm the source release is `3980fa8` or a later intended commit.
- Confirm the migration file exists in the deployed source/image:
  `backend/api/src/database/migration/scripts/20260715010000_pos_outbox_effect_keys.sql`.
- Confirm no previous deploy or migration job is still running.
- Confirm a current backup/restore evidence line exists for the release window,
  or record the missing DR evidence as a launch risk.
- Do not print `.env`, `DATABASE_URL`, provider tokens, cookies or webhook
  payloads.

## Local Pre-Deploy Gates

Run from the repository root before the operator deploy window:

```powershell
git rev-parse --short HEAD
npm run db:migration:validate
npm run go-live:preflight
```

Expected:

- `HEAD` is `3980fa8` or the approved later commit.
- Migration validation passes.
- `go-live:preflight` passes public/static gates and still lists private gates
  that must be completed in the runtime.

## Deploy Then Migrate

After the operator deploys the intended API/frontend build through the approved
platform flow, run the migration gate inside the deployed API runtime. Replace
the placeholders in a private operator shell only.

```bash
API_CONTAINER="<deployed-api-container-name>"
docker exec "$API_CONTAINER" npm run db:migration:status
docker exec "$API_CONTAINER" npm run db:migration:run
docker exec "$API_CONTAINER" npm run db:migration:status
```

Acceptance:

- The final `db:migration:status` reports zero pending migrations.
- The applied migration list includes
  `20260715010000_pos_outbox_effect_keys`.
- If `db:migration:run` fails, stop the release, keep smoke/customer traffic
  blocked for `effect_key` dependent flows, capture sanitized error codes and
  use the rollback/incident path.

Do not run smoke as a substitute for the migration gate. Smoke can pass on
paths that do not exercise POS outbox effect-key behavior.

## Runtime Checks

Run only after the final migration status is clean:

```bash
docker exec "$API_CONTAINER" npm run production:check
docker exec "$API_CONTAINER" npm run infra:diagnostics
docker exec "$API_CONTAINER" npm run security:runtime-inventory
docker exec "$API_CONTAINER" npm run security:rotation-plan
```

Acceptance:

- `production:check` exits 0 or reports only documented non-blocking warnings.
- Diagnostics do not introduce new launch-critical failures.
- Runtime inventory/rotation output is sanitized and does not expose secret
  values.

## Public Smoke

Run from the repository root with the expected API build set:

```powershell
$env:API_EXPECTED_BUILD_SHA = "3980fa8"
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
npm run smoke:public
Remove-Item Env:API_EXPECTED_BUILD_SHA -ErrorAction SilentlyContinue
```

Acceptance:

- Public version matches `3980fa8` or the approved later commit.
- Public safe smoke, TLS and public CORS/HTTP smoke pass.
- No smoke output contains secrets, raw provider payloads or customer data.

## Final Go-Live Evidence

Final unrestricted paid/customer go-live still requires the existing external
proof gates:

- Real Stripe paid provider-origin proof for the exact checkout session id
  (signed webhook, idempotency, provisioning and active subscription/license).
- Fresh WhatsApp/Sofia provider-origin proof for the launch channel and exact
  message id.
- Explicit Enterprise mode: manual/custom or approved self-service pricing
  through `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
  and/or `STRIPE_PRICE_ENTERPRISE_YEARLY`.
- Real secret rotation attestation with explicit scopes.
- DR restore evidence for the required release scope.

Use:

```bash
npm run go-live:evidence -- --since-minutes 120 --checkout-session-id <real-checkout-id>
npm run go-live:evidence -- --since-minutes 120 --message-id <provider-message-id> --provider <evolution-or-meta_whatsapp>
npm run go-live:validate
```

`go-live:validate` must be executed only after the migration gate and runtime
checks above are complete.

## Rollback Rule

Application rollback may redeploy the last known-good API/frontend image, but
database rollback is not a normal deploy rollback. Do not restore production
data unless an incident owner approves the restore window, target backup, RPO,
RTO and rehearsal evidence.

After rollback, always rerun:

```bash
docker exec "$API_CONTAINER" npm run db:migration:status
docker exec "$API_CONTAINER" npm run production:check
```

Then rerun public smoke with `API_EXPECTED_BUILD_SHA` set to the rolled-back
known-good build.
