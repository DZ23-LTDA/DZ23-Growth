# DZ23 Go-Live Decision Matrix

> Documento histórico; o produto atual não inclui Woovi/OpenPix (ver `PLANO-MESTRE.md`).

Status date: 2026-07-15.

This document is a go-live decision aid, not a marketing readiness claim. Do
not paste passwords, tokens, cookies, payment URLs, Pix payloads, QR codes,
webhook signatures, private keys, connection strings or provider console
exports here.

Final decision: DZ23 is approved only for controlled/partial release of the
validated surfaces. It is not approved as `100% cliente final` or unrestricted
public go-live while paid Woovi proof, WhatsApp/Sofia launch proof and secret
rotation attestation remain open.

| Module | Current confirmed state | Evidence / where to validate | Remaining blocker | Minimum action to close | Risk if published now |
| --- | --- | --- | --- | --- | --- |
| Public site | Partial OK. Public API/frontend availability has prior deploy evidence; current decision allows controlled release only. | `docs/FINALIZATION-TRACKER.md` release entries; rerun `npm run smoke:public`, `npm run smoke:public:safe`, route audit and CORS checks after each deploy. | Final release smoke must stay current for the deployed commit. | Rerun public smoke, authenticated route audit and CORS checks against the active production commit. | Users may hit a route/CORS/frontend regression not covered by the latest historical smoke. |
| Auth | OK for controlled admin/test access. Admin/test login, `/api/auth/me`, sessions and logout are recorded without secrets. | `docs/FINALIZATION-TRACKER.md` section `Access and Starter Self-Service Evidence - Production 617d2fa`. | Refresh after Auth/session changes or new deploy. | Rerun secure authenticated smoke with password-file/env handling, without printing credentials. | Login/session regressions could affect validated operators if the current deploy differs from the smoke line. |
| Admin Master | Partial OK. Authorization split is recorded: admin has platform admin permission; test operator does not. Historical route audit has Admin Master coverage. | `docs/FINALIZATION-TRACKER.md`; `docs/dz23-final-go-live-checklist.md` route audit notes. | Current active deploy needs refreshed authenticated Admin Master route smoke if it changed after the last audit. | Rerun authenticated Admin Master route audit with secure credential handling. | Admin-only pages could regress or expose incorrect access behavior if not refreshed for the current deploy. |
| Starter signup | OK for controlled public free onboarding. Starter signup returned HTTP `200`, created tenant/company/user and sent onboarding e-mail; no payment provider required. | `POST /api/billing/starter/signup`; evidence in `docs/FINALIZATION-TRACKER.md` section `Access and Starter Self-Service Evidence - Production 617d2fa`. | Keep regression smoke current; monitor duplicate/abuse/rate-limit behavior separately. | Add/keep safe Starter signup smoke in release validation and monitor onboarding mail delivery. | Free onboarding can create real tenants/users; abuse or e-mail delivery issues may appear under public traffic. |
| License / Feature Flags | Partial OK. Historical license status/features evidence exists; Starter and test Enterprise license states are recorded. | `docs/FINALIZATION-TRACKER.md`; `docs/dz23-final-go-live-checklist.md`; authenticated `/api/license/*` smoke. | Refresh license/feature smoke for the final active deploy. | Rerun authenticated license status/features/check-feature smoke for Starter, paid and operator scenarios. | Entitlements or feature flags could drift from billing/onboarding state. |
| Sofia Meta | Historical route/signature readiness exists, final provider proof pending if Meta is launch channel. | Meta webhook docs/runbooks; tracker WhatsApp/Sofia entries; `go-live:evidence` with exact provider message id. | Fresh real customer-origin Meta message proof and provider-side delivery to DZ23 webhook. | Send/select a real message to the official Meta number, verify signed webhook delivery, Sofia answer and inbox update. | Official Meta launch could be claimed without proving real inbound/outbound behavior. |
| Observability | Partial/post-go-live for controlled launch; required before enterprise-ready claim. Readiness/log contracts exist, dashboard/alert ownership remains incomplete. | `docs/infra-backup-observability-runbook.md`; readiness endpoints; log/dashboard checks. | Dashboard/monitor names, alert owner, escalation path and sanitized event/log evidence. | Record uptime checks, dashboard links/names, alert routing owner and recent event/log evidence. | Incidents may be detected late or routed to no owner. |
| Secret rotation | BLOCKER for `100% seguro` and unrestricted public go-live. Local secret scan can pass, but production rotation requires real provider-side evidence. | `npm run security:secrets`; runtime `security:runtime-inventory`, `security:rotation-plan`, `security:rotation`; `backend/docs/secret-rotation-go-live.md`. | `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` must not be set until real rotation, revocation and private evidence exist. | Rotate every configured runtime secret scope in its owner provider/service, update runtime, validate, revoke old values, then attest exact scopes. | Public launch may rely on credentials known to require rotation; do not claim 100% secure. |

## Decision Summary

Allowed now:

- Controlled access for validated admin/test operators.
- Starter free self-service flow with monitoring.
- Technical checkout creation/testing for paid plans, as long as it is not
  marketed as paid go-live complete.

Not allowed yet:

- `100% cliente final` claim.
- WhatsApp/Sofia launch claim until the selected provider has real
  customer-origin message proof.
- `100% seguro` claim until secret rotation is truly completed and attested.
- Enterprise self-service sales unless approved real Enterprise price envs are
  configured and validated.
