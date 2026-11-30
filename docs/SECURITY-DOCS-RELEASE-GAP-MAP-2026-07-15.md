# DZ23 Security, Docs and Release Gap Map - 2026-07-15

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n nem Twilio (ver `PLANO-MESTRE.md`).

Scope: documentation and release-security audit only. No business logic,
runtime env, provider configuration, secret value, Billing/Auth/Sofia/Frontend
behavior or production data was changed.

This file is intentionally sanitized. Do not paste secrets, raw env values,
connection strings, cookies, QR images, payment URLs, raw webhook payloads,
phone numbers, customer identifiers or provider console exports here.

## Documentation Inventory

| Area | Current artifact | Status | Notes |
| --- | --- | --- | --- |
| OpenAPI | `backend/docs/openapi-generation.md`, `backend/docs/openapi/dz23-api-1.0.openapi.json`, `backend/docs/openapi/dz23-frontend-api.openapi.json` | Present | Validate again after any API route/schema change with `npm --prefix backend run openapi:validate`. |
| Manual tecnico | `backend/docs/technical-manual.md` | Present | Must be refreshed if final launch scope changes Sofia, Billing, Auth or provider mode. |
| Manual cliente | `backend/docs/client-manual.md` | Present | Keep launch claims aligned with actual Enterprise mode and WhatsApp/provider proof. |
| Rollback | `backend/docs/operations-runbooks.md`, `docs/disaster-recovery-runbook.md`, `docs/GO-LIVE-CHECKLIST.md` | Present | Correctly separates app rollback from production data restore. |
| DR | `docs/disaster-recovery-runbook.md`, `docs/infra-backup-observability-runbook.md`, `docs/agent-dr-backup-evidence.md` | Partial evidence | Database restore evidence exists in tracker history; persistent volume/object restore remains a blocker for full DR claim. |
| LGPD | `backend/docs/operations-runbooks.md`, Sofia forget docs/tests and auth/session retention docs | Present as operational policy | Final claim still needs operator confirmation for export/delete process ownership and retention execution cadence. |
| Secret rotation | `backend/docs/secret-rotation-go-live.md`, `docs/secret-rotation-go-live-checklist.md`, scripts `security:rotation*` | Present, not attested | Do not claim rotation complete until provider-side rotation, runtime update, old-value revocation and private exact-scope attestation exist. |

## Local Security Commands Executed

Executed from `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`.

```bash
npm run security:secrets
npm run security:runtime-inventory
npm run security:rotation-plan
npm run smoke:version
```

Results:

- `security:secrets`: OK, no versioned secrets detected.
- `security:runtime-inventory`: OK in local shell. It reported
  `requiredScopes=0`, `configuredEnvKeys=0`, `missingEnvKeys=42`,
  `requiredMissingEnvKeys=0` and no issues because no production runtime envs
  are loaded locally.
- `security:rotation-plan`: OK in local shell, but returned
  `requiredScopes=0`, `missingAttestationScopes=0` and no scopes because this
  local shell did not have production runtime secrets loaded.
- `smoke:version`: OK against `https://api.dz23.com.br`; public API reports
  version `1.0.0`, environment `production`, build `c66384a7795e`, expected
  build matched.

Interpretation:

- The checkout secret scan is clean for versioned files.
- The local rotation plan is not production evidence and does not attest real
  provider-side rotation.
- The local runtime inventory is useful to prove the command is sanitized, but
  it is not evidence that production has no required scopes or missing envs.
- The authoritative rotation plan and gate must run inside the deployed API
  runtime or a secure operator shell where production env presence is available.

## Current Evidence From Existing Release Docs

This section consolidates the latest evidence found in the existing tracker and
go-live docs without rerunning privileged production commands.

| Area | Current evidence | Gap interpretation |
| --- | --- | --- |
| Public API version | `smoke:version` passed locally against production build `c66384a7795e`. | Public version endpoint is reachable for this build. This does not validate paid/provider flows. |
| Rotation | Tracker runtime evidence records `SECRET_ROTATION_ATTESTATION_MISSING`; latest infra entry says 12 active scopes still miss runtime rotation attestation. | P0. Rotation is not complete until provider-side rotation, runtime update, old-value revocation and exact private attestation are done. |
| Missing envs | Local inventory has no production envs loaded, so it cannot prove production missing env state. Existing docs distinguish missing envs from missing attestation and do not show a fresh required-missing-env blocker in this local pass. | Do not invent missing env blockers from local output. Recheck inside deployed API runtime before final signoff. |
| Sofia WhatsApp real proof | Existing tracker says Meta and Evolution are configured/open in recent infra evidence, but both lack inbound/outbound proof in the audited 120-minute window. | P0 when WhatsApp is a launch channel. Needs exact provider message id evidence. |
| Evolution | Latest infra tracker entry says Evolution `connection.state=open`, while older docs mention `connecting`/`close`. | Treat current status as time-sensitive: must be rechecked at proof time, then tied to real inbound/outbound Sofia evidence. |
| Storage upload real | Core storage service and internal upload contracts exist, but docs still list Documents/upload as metadata-only for customer-facing document operations. | P1 unless customer document upload/share is in launch promise. Need real tenant-aware upload/download/share contract, signed URL permissions and audit evidence. |

## Final Missing Evidence For DZ23 1.0 Enterprise

| Gate | Current status | Evidence required before unrestricted claim |
| --- | --- | --- |
| Secret rotation | BLOCKER | Run `security:runtime-inventory`, `security:rotation-plan` and `security:rotation` in the deployed API runtime after real provider-side rotation, Coolify/runtime secret update, service restart/redeploy and old-value revocation. Set attestation envs only from private operator evidence. |
| WhatsApp/Sofia provider proof | BLOCKER when WhatsApp is a launch channel | Fresh customer-origin provider message for the selected provider, exact message id, inbound received, Sofia outbound answer and inbox/update evidence. |
| API keys/webhooks | BLOCKER by configured scope | Rotate active provider/API keys and webhook secrets, update runtime, validate signed/invalid webhook behavior or controlled provider smoke, then revoke old values. |
| Observability ownership | HIGH | Status page/monitor initialized, alert owner configured, notification test executed and sanitized log/event evidence captured. Existing docs indicate status page availability improved, but ownership/notification proof remains needed. |
| Storage upload/share | HIGH when customer documents are in scope | Real tenant-aware upload/download/share contract and smoke with permissions, signed URL expiry and audit. |
| OpenAPI freshness | HIGH after API changes | `npm --prefix backend run openapi:validate` or regeneration evidence after the final API build/scope is selected. |
| LGPD operation | HIGH for enterprise claim | Confirm operator-owned process for data subject request intake, export/delete execution, audit trail and retention cadence. |

## Prioritized Cut Line

### P0 - Blocks "100% pronto" or unrestricted paid/customer go-live

1. Secret rotation attestation for active production runtime scopes, with
   provider-side rotation, runtime update, old-value revocation and exact
   private evidence.
2. Sofia WhatsApp real provider proof if WhatsApp is in the launch claim:
   selected provider open at proof time, external customer-origin inbound,
   Sofia outbound answer, inbox update and exact provider message id.
3. API keys/webhook validation for configured providers after rotation:
   Woovi, Meta, Evolution, AI providers, email/OAuth/observability/Twilio/web
   push only where present in runtime.
4. DR proof sufficient for a full enterprise claim: database plus persistent
   object/volume restore evidence for MinIO, Qdrant, Ollama, n8n and Coolify.

### P1 - Blocks broader enterprise claims or specific launch promises

1. Customer-facing storage upload/download/share proof with tenant-aware signed
   URLs, permission checks and audit, if Documents/files are sold as live.
2. Observability ownership: status page monitors, alert recipient/on-call,
   notification test and sanitized log/event retrieval path.
3. LGPD operational proof: DSR intake owner, export/delete execution, retention
   cadence and audit evidence.
4. OpenAPI/manual refresh after final API/provider scope is selected.

## Safe Final Release Language

Allowed from current docs and local evidence:

- "Versioned secret scan passed in the local checkout."
- "Public API version endpoint is reachable and reports production build
  `c66384a7795e`."
- "Security rotation runbooks and sanitized rotation-plan tooling exist."
- "OpenAPI artifacts, operational runbooks, technical manual and client manual
  exist and are tracked."
- "Unrestricted paid/customer go-live remains blocked until external provider,
  rotation, DR and observability evidence is complete."

Not allowed without new evidence:

- Do not say provider secrets were rotated.
- Do not say `SECRET_ROTATION_ATTESTED_SCOPES=all` is valid.
- Do not say full DR is complete from database-only restore evidence.

## Next Safe Commands

Run locally after docs-only changes:

```bash
npm run security:secrets
npm run smoke:version
```

Run only in the deployed API runtime or a secure operator shell:

```bash
npm run security:runtime-inventory
npm run security:rotation-plan
npm run security:rotation
npm run production:check
```

If `security:rotation` fails because attestation is missing, that is the correct
go-live status until real rotations and revocations are complete.
