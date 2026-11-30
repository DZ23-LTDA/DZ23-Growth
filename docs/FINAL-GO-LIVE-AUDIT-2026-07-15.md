# DZ23 Final Go-Live Audit - 2026-07-15

> Documento histórico; o produto atual não inclui n8n nem app mobile nativo (ver `PLANO-MESTRE.md`).

Scope: QA/security/docs audit only. No runtime server, environment value,
provider configuration, secret, Billing/Auth/Sofia runtime code or production
data was changed.

This document is the current short-form audit view. It consolidates the
evidence in `docs/FINALIZATION-TRACKER.md`,
`docs/GO-LIVE-CHECKLIST.md` and `DZ23_VALIDATION_2026-07-09.md`.
`DZ23_VALIDATION_2026-07-08.md` was requested for review but is not present in
this checkout.

Post-deploy note: public API `/api/version` currently reports build
`b84e34a0cc5e` in `production`. The latest QA/Go-live pass reran public
smoke, public version smoke, versioned-secret scan and authenticated users E2E.
The authenticated E2E used local temporary password files removed at command
exit and did not print password, token or cookie values. Runtime container-only
evidence captured for older build ids, including `f6a908d`, `fe9a382`,
`b20aad7`, `797a88a` and `f68a874`, remains historical unless rerun against the
current build; do not promote older smoke, infra, rotation or provider status
to a final post-deploy attestation without a fresh command output.

## Decision

DZ23 may be described as controlled public/runtime-smoke green for the already
executed public surface on build `b84e34a0cc5e`.

DZ23 must not be described as unrestricted paid/customer go-live ready, or
`100%` secure, until the blockers below are closed with fresh, sanitized
evidence.

## Evidence From This Cycle

| Gate | Status | Evidence |
| --- | --- | --- |
| Latest public build/version | OK | `npm run smoke:version` passed; public build `b84e34a0cc5e`, environment `production`, expected build matched. |
| Latest public smoke/CORS | OK | `npm run smoke:public` passed `21/21`. |
| Latest authenticated users E2E | OK | `npm run smoke:e2e:users` passed `2/2` with local temporary password files removed at command exit; no credential value was printed. |
| Latest versioned secrets | OK | `npm run security:secrets` reported no versioned secrets. |
| Public build/version | OK | `npm run smoke:version` passed; public build `fe9a3821a1ea`, environment `production`. |
| Full public smoke/CORS | OK | `npm run smoke:public` passed `21/21`. |
| TLS | OK | `npm run smoke:tls` passed `3/3`. |
| Versioned secrets | OK | `npm run security:secrets` reported no versioned secrets. |
| Local rotation scripts | OK locally, not production attestation | `npm run security:rotation` and `npm run security:rotation-plan` returned no required scopes in this local shell. This does not close production provider-side rotation because runtime secrets are not present locally. |
| OpenAPI/env/migrations | OK | OpenAPI check passed with `pathCount=124`; env examples validated 4 files; migration validation passed with `migrationCount=23`. |
| Final go-live gate | BLOCKER | `npm run go-live:validate` failed closed because private operator evidence was missing for auth credentials, secret rotation attestation, exact paid checkout id, exact WhatsApp proof, Enterprise mode and DR restore rehearsal. |
| Focused script/security tests | OK | `npm --prefix backend run test -- tests/scripts.test.ts tests/secret-rotation-check.test.ts -- --maxWorkers=1` passed 2 files and 33 tests. |

## What Allows Controlled Launch

- Public health and availability evidence exists in the tracker/checklist:
  `/api/health`, `/api/live`, `/api/ready`, `/api/version`, official frontend
  domains, TLS and public smoke.
- Database migration gates are documented, including the post-deploy
  `db:migration:run` order for the POS outbox `effect_key` migration.
- Authenticated browser/API smoke exists, but only executed cases count. Skips
  are not evidence.
- OpenAPI artifacts and technical/client manuals exist, but must be refreshed
  after API or final launch-scope changes.

## Real Blockers

| Blocker | Current audit status | Evidence needed to close | Risk if ignored |
| --- | --- | --- | --- |
| Secret rotation attestation | Open. Current final audit has only local rotation status; production runtime rotation attestation remains open until rerun inside the deployed API runtime after real provider-side rotation/revocation. | Real provider-side rotation, runtime secret-store update, service restart/redeploy, old-value revocation and exact-scope private attestation. Do not set broad or fake attestation. | Launch may rely on stale or unrevoked credentials. |
| Evolution WhatsApp open/QR | Open for WhatsApp launch when Evolution is selected. Current docs agree the selected Evolution instance is not `open`; older entries say `connecting`, while the infra audit says `close`. | Pair/reopen `dz23-default` until Evolution reports `open`, verify native webhook, then send a fresh external customer-origin message and validate exact provider message id. | WhatsApp may be advertised but not answer real customers. |
| Meta WhatsApp fresh proof | Open when Meta is the launch provider. | Fresh signed provider-origin Meta inbound event, route resolution, Sofia outbound answer, inbox update and exact provider message id evidence. | Official Meta channel may be configured but unproven for real inbound/outbound. |
| E2E skipped coverage | Open for skipped flows. Production E2E has recorded skipped cases; destructive signup and credential-gated runs must not be counted. | Rerun with explicit operator credential files/flags for the intended final coverage, and separately opt in to destructive public signup only if that real workspace creation is approved. | A skipped path can be mistaken for validated customer behavior. |
| Stripe paid provider-origin proof | Open for unrestricted paid go-live. | Real paid Stripe checkout with provider-origin signed webhook for the exact checkout session id, idempotent redelivery, provisioning, subscription/license and sanitized evidence. | A customer may pay without proven entitlement/provisioning path. |
| Enterprise Stripe price/env | Open if Enterprise self-service is promised; deferrable when Enterprise is explicitly manual/custom. | Approved real `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH` and/or `STRIPE_PRICE_ENTERPRISE_YEARLY`; or documented manual/custom Enterprise decision. | Enterprise checkout may be unavailable, commercially wrong or misleading. |
| DR persistent volumes/object storage | Open for full DR claim. Database restore evidence exists, but persistent services still need isolated restore proof. | Restore rehearsal or documented evidence for MinIO, Qdrant, Ollama volume and Coolify config, plus RPO/RTO owner. | Database may restore while files, vectors, models or platform state remain unrecoverable. |
| Observability ownership | Open for enterprise-ready claim. | Monitor/dashboard names, alert routing owner, escalation path and recent sanitized event/log evidence. | Incidents may be detected late or routed to no accountable owner. |
| Incomplete module evidence | Open for modules not in final launch scope. Known examples include multimodal WhatsApp proof, document/storage negative-contract follow-through, local-only UI reservations and mobile store release evidence. | Either exclude from launch promise or record focused implementation plus tests, OpenAPI/docs refresh and production smoke. | Product claims may outrun implemented or proven behavior. |

## OpenAPI, Runbooks And Manuals

Observed artifacts:

- `backend/docs/openapi/dz23-api-1.0.openapi.json`: OpenAPI `3.0.3`,
  title `DZ23 Backend API`, version `1.0.0`, 124 paths in this checkout.
- `backend/docs/openapi/dz23-frontend-api.openapi.json`: OpenAPI `3.1.0`,
  title `DZ23 Frontend API Contracts`, version `1.0.0`, 10 paths.
- OpenAPI process doc exists at `backend/docs/openapi-generation.md`.
- Technical and client manuals exist at `backend/docs/technical-manual.md` and
  `backend/docs/client-manual.md`.

Lacunas:

- `DZ23_VALIDATION_2026-07-09.md` is useful historical evidence but stale for
  final API shape: it mentions OpenAPI `pathCount=114`, while this checkout has
  124 backend paths. Treat it as historical, not current final signoff.
- No `DZ23_VALIDATION_2026-07-08.md` exists in this checkout.
- Manuals/runbooks must be rechecked after the final build/provider scope is
  chosen, especially Enterprise mode, WhatsApp provider, DR scope and the
  post-deploy `fe9a382` runtime evidence.
- OpenAPI must be validated or regenerated after any API route/schema change
  before final signoff.

## Final Validation Commands

Run these from the repository root or inside the deployed API container where
noted. Use private operator shells only for placeholders. Do not paste secrets,
tokens, cookies, payment URLs, QR codes, raw webhook payloads, phone numbers or
customer identifiers into docs.

Local documentation/API contract gates:

```bash
npm --prefix backend run openapi:validate
npm --prefix backend run env:validate:examples
node --check scripts/authenticated-production-smoke.mjs
node --check scripts/e2e-production-smoke.mjs
node --check scripts/qa-public-safe-smoke.mjs
node --check scripts/public-site-smoke.mjs
node --check scripts/public-version-smoke.mjs
node --check scripts/tls-certificate-smoke.mjs
```

Runtime gates inside the deployed API container:

```bash
npm run db:migration:status
npm run db:migration:run
npm run db:migration:status
npm run production:check
npm run infra:diagnostics
npm run security:runtime-inventory
npm run security:rotation-plan
npm run security:rotation
```

Provider proof gates after real external events:

```bash
npm run go-live:evidence -- --since-minutes 120 --checkout-session-id <real-paid-checkout-id>
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120
```

Final decision gate:

```bash
CHECKOUT_SESSION_ID="<real-paid-checkout-id>" \
WHATSAPP_MESSAGE_ID="<real-provider-message-id>" \
WHATSAPP_PROVIDER="evolution-or-meta_whatsapp" \
GO_LIVE_ENTERPRISE_CHECKOUT_MODE="manual-or-self_service" \
DR_RESTORE_REHEARSAL_AT="<iso-timestamp-from-private-rehearsal>" \
DR_RESTORE_REHEARSAL_SCOPES="database,minio,qdrant,ollama,coolify" \
DR_RESTORE_REHEARSAL_ARTIFACT="<non-secret-evidence-reference>" \
npm run go-live:validate
```

## Audit Conclusion

The release can proceed only as controlled and scoped while the external gates
remain open. The fastest path to unrestricted signoff is:

1. Complete real provider-side secret rotation and exact-scope attestation.
2. Pair Evolution or choose Meta, then capture fresh exact-message WhatsApp
   proof.
3. Rerun public, authenticated, OpenAPI, runtime and DR/observability gates on
   the final intended build.
4. Decide Enterprise mode: manual/custom or approved Stripe self-service price.
5. Complete real Stripe paid proof for the exact checkout session id.
