# DZ23 Finalization Tracker

> Documento histórico; o produto atual não inclui Woovi/OpenPix, n8n, Twilio, OpenRouter, OpenAI, Barber/Beleza, app mobile nativo nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

Status file for the controlled DZ23 production-finalization program.

This tracker is intentionally evidence-based. A module is not marked ready only
because it compiles; it must have the relevant backend, frontend, database,
security, operational and production-smoke evidence.

## 2026-07-15 Package D QA/Security/Release Gates

Scope: docs/scripts validation, security, deploy, DR and observability only.
No frontend/backend feature code, business rule, provider configuration,
secret value, migration, production data or destructive server action was
changed.

Changes:

- `scripts/ops-evidence-preflight.mjs` now fails closed instead of only
  reporting JSON data when:
  - expected API/frontend containers are missing, stopped or the API image does
    not match the expected build;
  - service health inventory reports a missing/non-running container or an
    unhealthy Docker health state;
  - `sofia-speech` container-local `/health` does not return HTTP `200`;
  - sanitized log summary detects secret-like lines;
  - latest backup artifacts are missing, have no dumps, fail gzip validation
    or fail `SHA256SUMS`.
- `docs/infra-backup-observability-runbook.md` was updated so operators know
  the collector is a blocking gate for those conditions and that public-only
  mode with manual DR attestation is not a replacement for real restore proof.

Validation:

```bash
node --check scripts/ops-evidence-preflight.mjs
node --check scripts/dr-readiness-smoke.mjs
node --check scripts/go-live-validate.mjs
npm run dr:readiness
npm run ops:evidence
$env:OPS_SKIP_SSH='true'; $env:DR_RESTORE_REHEARSAL_AT='2026-07-15T00:00:00.000Z'; $env:DR_RESTORE_REHEARSAL_SCOPES='database,minio,qdrant,ollama,n8n,coolify'; $env:DR_RESTORE_REHEARSAL_ARTIFACT='docs-finalization-tracker-qa-gate-2026-07-15'; npm run ops:evidence
npm run security:secrets
npm run smoke:version
npm run smoke:public:safe
```

Results:

- Syntax checks: OK for `ops-evidence-preflight`, `dr-readiness-smoke` and
  `go-live-validate`.
- `npm run dr:readiness`: OK (`55/55`).
- `npm run ops:evidence` without DR restore attestation: expected fail-closed.
  Public endpoints, status page, containers, runtime gates, service health,
  backup artifacts and sanitized logs were collected, but the command returned
  non-zero because `DR_RESTORE_REHEARSAL_AT` was missing.
- `npm run ops:evidence` with `OPS_SKIP_SSH=true` and a sanitized test
  attestation: OK for public/status-page and attestation control-path only.
  This command did not prove real DR restore because SSH/runtime checks were
  intentionally skipped and the artifact was a non-secret test reference.
- `npm run security:secrets`: OK, no versioned secrets detected.
- `npm run smoke:version`: OK for production build `5ef156f0e739`.

Remaining 100% production gates:

| Gate | Priority | Still blocks because |
| --- | --- | --- |
| Secret rotation attestation | BLOCKER | Versioned secrets are clean, but provider/runtime secrets still need real rotation, runtime update, old-value revocation and exact-scope private attestation. |
| DR restore proof | BLOCKER | DR readiness and backup integrity are not enough; full claim needs isolated restore/copy proof for database, MinIO, Qdrant, Ollama and Coolify state. |
| WhatsApp/Sofia provider proof | BLOCKER if in launch scope | Needs fresh external provider-origin inbound, Sofia answer, outbound delivery/inbox update and exact message id for the selected Meta/Evolution channel. |
| Observability/on-call | HIGH | Status page responds, but final enterprise claim still needs monitor ownership, alert route, escalation owner and recent sanitized notification/log evidence. |
| Authenticated/E2E release coverage | HIGH | Public smokes are green; authenticated/browser billing/signup paths still require secure credential-file runs and cannot count skipped tests. |
| OpenAPI/manual freshness | HIGH | OpenAPI/docs must be revalidated after any final API route/schema or launch-scope change; older path counts are historical only. |

## 2026-07-15 QA Final/Security/Delivery Documentation Gate

Scope: final QA/security/delivery documentation pass only. No business rule,
runtime server, provider configuration, secret value, database migration,
production data, Billing/Auth/Sofia code path or live infrastructure was
changed.

Current evidence collected in this pass:

- Public version smoke is green for build `c66384a7795e` in `production`; local
  `git rev-parse --short=12 HEAD` matches the reported build.
- Public safe smoke is green: `/api/health`, `/api/live`, `/api/ready`,
  `/api/version`, billing plans, Starter invalid-payload rejection and Woovi
  return-url sanitization all passed (`7/7`).
- PWA readiness is green (`8/8`), including manifest, index HTML, Vite PWA
  config, public service workers and push worker presence.
- DR readiness smoke is green (`55/55`) for documented runbooks/checklists,
  required scripts, env examples and public API readiness probes. This is a
  documentation/readiness gate, not a destructive restore.
- OpenAPI validation is green with current committed artifact
  `backend/docs/openapi/dz23-api-1.0.openapi.json`, `pathCount=137`.
- Env example validation is green for 4 example files.
- Versioned secret scan is green: no committed/versioned secrets detected.
- `npm run go-live:validate` fails closed before running private/provider
  smokes because required operator evidence is absent from this shell:
  authenticated smoke credentials or password file, secret rotation
  attestation, exact Woovi checkout id, exact WhatsApp message/provider,
  Enterprise checkout mode and DR restore rehearsal attestation.
- Static audit found expected input placeholders/dev mock terminology, but the
  actionable risk class remains UI or module areas that can imply real external
  effects without provider/backend proof. Recent Core/Frontend passes already
  blocked several of these; remaining launch claims must stay scoped until the
  checklist below is closed.

Checklist by area:

| Area | Priority | Current status | Evidence / command | Required closure before DZ23 1.0 Enterprise claim |
| --- | --- | --- | --- | --- |
| Final go-live gate | BLOCKER | Fails closed by design in this shell. | `npm run go-live:validate` reported missing private operator evidence. | Run only from secure operator shell/runtime with real auth credential file, rotation attestation, exact paid checkout id, exact WhatsApp message/provider, Enterprise mode and DR rehearsal artifact. |
| Secret rotation | BLOCKER | Versioned files are clean, but production provider-side rotation is not attested here. | `npm run security:secrets` OK; `go-live:validate` missing `SECRET_ROTATION_ATTESTED_*`. | Rotate active provider/runtime secrets, update runtime secret store, restart/redeploy as needed, revoke old values and record exact-scope private attestation outside Git/chat. |
| WhatsApp/Sofia launch channel | BLOCKER if WhatsApp is in launch promise | Local/native contracts exist, but this pass has no exact provider-origin message evidence. | Final gate missing `WHATSAPP_MESSAGE_ID` and `WHATSAPP_PROVIDER`. | Select Meta or Evolution for launch, prove fresh external inbound, Sofia response, outbound delivery/inbox update and exact provider message id without raw payloads/secrets. |
| DR restore | BLOCKER for full enterprise DR claim | DR documentation/readiness is green; destructive restore was not run in this pass. | `npm run dr:readiness` OK `55/55`. | Private isolated restore/copy evidence for database plus MinIO, Qdrant, Ollama and Coolify state with RPO/RTO owner and artifact reference. |
| Observability/on-call | HIGH | Runbooks/checklists exist; final ownership/event proof not captured here. | DR/readiness checklist references observability. | Record monitor/status page ownership, alert route, escalation contact and a recent sanitized notification/log event. |
| OpenAPI/docs/manuals | HIGH | OpenAPI validates at `pathCount=137`; older docs still mention lower historical counts. | `npm --prefix backend run openapi:validate` OK. | Treat older `pathCount=124`/historical validation docs as stale; refresh final audit/manual/runbook references after final API route scope is frozen. |
| E2E coverage | HIGH | Credential/destructive E2E cases are intentionally skipped without secure envs. | Static scan: `e2e/authenticated-users.spec.ts` and `e2e/smoke.spec.ts` have credential/signup/billing skips. | Rerun authenticated users, auth and billing E2E with secure password files/approved flags; do not count skipped tests as evidence. |
| Document storage/upload | HIGH | Public document storage contract test is still skipped; Core docs module is metadata/draft scoped. | Static scan: `backend/tests/document-storage-contract.test.ts` uses `describe.skip`. | Expose/validate tenant-aware upload/download/share signed URL contract, storage policies, audit trail and negative authorization tests. |
| Core operational modules | HIGH | Generic persistence exists, but finance, documents, inventory, CRM, POS advanced and webhooks remain scoped/partial. | Core matrix in this tracker. | Either exclude from Enterprise 1.0 claims or finish dedicated backend contracts and focused tests for each promised workflow. |
| UI false-action surface | MEDIUM/HIGH | Several risky controls are now blocked; broader static scan still shows local/dev actions in settings, WhatsApp/provider, developer, portal, device and vertical modules. | Static `rg` for `toast.success`, `simulateConnect`, local/dev copy and disabled backend-required controls. | For final launch, audit only routes included in the public promise and ensure local/dev actions are disabled, hidden or explicitly scoped in API mode. |
| PWA/mobile | MEDIUM | PWA readiness is green; native mobile is not evidenced. | `npm run pwa:readiness` OK `8/8`. | Claim browser/PWA only unless Android/iOS builds, store/release QA and mobile API contract tests are produced. |
| Public smoke freshness | MEDIUM | Current public safe/version smokes are green for `c66384a7795e`. | `npm run smoke:version`, `npm run smoke:public:safe`. | Rerun public full smoke, TLS, route audit and authenticated smoke after any deploy, env, CORS, billing or frontend route change. |

Validation commands run:

```bash
git rev-parse --short=12 HEAD
npm --prefix backend run openapi:validate
npm run env:validate:examples
npm run security:secrets
node --check scripts/go-live-validate.mjs
node --check scripts/go-live-preflight.mjs
node --check scripts/public-site-smoke.mjs
node --check scripts/qa-public-safe-smoke.mjs
npm run go-live:validate
npm run smoke:version
npm run smoke:public:safe
npm run pwa:readiness
npm run dr:readiness
```

Result summary:

- OK: OpenAPI, env examples, versioned secret scan, smoke script syntax,
  public version, public safe smoke, PWA readiness and DR documentation
  readiness.
- Expected fail-closed: `npm run go-live:validate`, blocked by missing private
  operator/provider/DR/rotation evidence.
- No secret values, runtime env values, raw provider payloads, QR codes,
  customer identifiers or payment artifacts were printed or committed in this
  pass.

## 2026-07-15 Infra/Observability/Deploy Checklist Pass

Scope: documentation and non-destructive readiness tooling for
production/Coolify/OCI operations. No business rule, runtime secret, provider
configuration, migration, container restart/delete, payment, webhook payload or
production data was changed.

Patches:

- Added `docs/INFRA-OBSERVABILITY-DEPLOY-CHECKLIST-2026-07-15.md` as the
  operational checklist for health/ready/live/version, SSL/TLS, CORS, MinIO,
  Qdrant, Redis, Evolution, n8n, Ollama/cerebrosofia, backup, rollback,
  observability and healthchecks.
- Extended `scripts/ops-evidence-preflight.mjs` to include status page HEAD
  checks through `OPS_STATUS_PAGE_URL`, Docker health-state inventory for
  `sofia-speech`, Ollama, Evolution, n8n and Uptime Kuma, and a container-local
  `sofia-speech` `/health` probe without printing env values.
- Extended `scripts/dr-readiness-smoke.mjs` to require the new checklist and
  assert that `ops:evidence` keeps status page/service-health coverage.
- Updated `docs/infra-backup-observability-runbook.md` to document the expanded
  `ops:evidence` coverage.

Validation:

```bash
node --check scripts/ops-evidence-preflight.mjs
node --check scripts/dr-readiness-smoke.mjs
npm run dr:readiness
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
npm run security:secrets
```

Expected blocker behavior preserved:

- `npm run ops:evidence` remains fail-closed without DR restore attestation
  envs and, when SSH is enabled, without healthy runtime/backup evidence.
- Status page readiness is now part of the ops preflight, but alert delivery
  and monitor ownership remain separate go-live evidence.
- Full DR still requires isolated restore/copy proof for database, MinIO,
  Qdrant, Ollama, n8n and Coolify state.

## 2026-07-15 Sofia/WhatsApp Native Status Validation

Scope: Sofia Enterprise native WhatsApp validation for inbound text,
Evolution connected status contract, tenant-aware routing and n8n independence.
No Billing, Auth, Frontend, runtime env, server action, provider secret, phone
number, raw payload or signed URL was changed or printed.

Audit result:

- Meta WhatsApp and Evolution text inbound both route through
  `SofiaChannelGateway` and the same `SofiaEnterpriseService`; tests assert no
  n8n URL is called on the native path.
- Runtime status contract reports Evolution `connection.state=open`,
  `connected=true`, and Sofia `inboundCanReplyWithoutN8n=true` when Evolution
  outbound config exists and the route is active/company-scoped.
- Diagnostics contract classifies Evolution `connecting`/`close` as an
  operational pairing blocker and keeps provider secrets out of output.
- Multimodal provider chain remains explicit: text prefers Ollama/local when
  configured; audio STT/TTS prefers `LOCAL_SPEECH_URL` when available and falls
  back only through existing provider abstractions. No hardcoded paid provider
  was added.
- No production code patch was applied in this pass because focused contracts
  for inbound text and Evolution connected status are already covered and green.

Validation:

```bash
npm --prefix backend run test -- tests/sofia-whatsapp-smoke.test.ts tests/whatsapp-runtime-status.test.ts tests/sofia-whatsapp-diagnostics.test.ts -- --maxWorkers=1
npm --prefix backend run test -- tests/meta-whatsapp-webhook.test.ts tests/meta-whatsapp-cloud-api.test.ts tests/public-sofia-channels.test.ts tests/sofia-channel-gateway.test.ts -- --maxWorkers=1
```

Result: OK. Native text/status/diagnostics suite passed with 3 files and 16
tests; Meta/Evolution webhook/channel suite passed with 4 files and 54 tests.

Remaining blockers:

- Real external Meta/Evolution provider-origin message is still required:
  inbound `received`, Sofia native answer, provider outbound and inbox update
  must align on the same provider message id.
- Evolution must be observed as `open` in the target runtime at proof time; a
  green local contract does not replace provider session evidence.
- Audio proof still requires real media fetch, local/provider STT, LLM, TTS,
  stored outbound audio, provider-downloadable signed URL and delivery status.

## 2026-07-15 Core CRM/Operations Maturity Audit

Scope: operational modules only: CRM, contacts, products, inventory, finance,
calendar, tasks, documents, contracts, financial documents and POS. No Billing,
Auth, Sofia, n8n, runtime env, provider secret, migration or deployment change
was performed.

Code changes applied:

- `src/pages/FinancePage.tsx`: category/cost-center management now visibly
  fails closed in API mode instead of showing success for a missing backend
  contract.
- `src/pages/InventoryPage.tsx`: inventory metadata gaps are visible in the UI;
  SKU cost/min-stock/supplier configuration is disabled when the REST contract
  is absent, while stock movements remain available through the current API.
- `src/components/pos/PosAdvancedTab.tsx`: production/API mode now blocks local
  advanced POS actions that would otherwise write only to Zustand state:
  suspended sales, quotes, returns, commissions, operators and advanced audit.
- `src/pages/ContactsPage.tsx`: contact detail no longer opens a WhatsApp
  route as if a real channel conversation had started; the action is disabled
  until a provider-backed Inbox/WhatsApp contract is available.
- `src/pages/CalendarPage.tsx`: WhatsApp/Inbox confirmation is blocked in API
  mode so local channel stores cannot mark appointments as confirmed without a
  real backend/provider send.
- `src/pages/ContractsPage.tsx`: manual "Assinar" status mutation was blocked;
  signature remains available only through the dedicated Sign module button
  when active. Contract invoice creation now tags the finance record with
  receivable direction and contract origin metadata.
- `src/pages/FinancialDocumentsPage.tsx`: PDF, WhatsApp and e-mail actions are
  disabled as provider-gated operations; the page now labels browser printing
  as draft printing.
- `src/pages/PosPage.tsx`: the main sale tab now also blocks local-only
  suspended sale and quote reservation actions in API mode.

Persistence matrix:

| Module | Runtime persistence | Status | Blocker / next contract |
| --- | --- | --- | --- |
| CRM / deals | REST `DataProvider.crm` -> `/api/deals` -> tenant/company `workspace_records` | Partial | Generic JSONB only; needs dedicated deal/stage/order/SLA constraints before final CRM claim. |
| Contacts | REST `DataProvider.contacts` -> `/api/contacts` -> `workspace_records` | Partial | WhatsApp open action now blocked; needs dedicated contact schema, uniqueness/merge, audit workflow and provider-backed conversation contract. |
| Products | REST `DataProvider.products` -> `/api/products` -> `workspace_records` | Partial | Needs dedicated SKU uniqueness, pricing/tax fields and transaction-safe stock coupling. |
| Inventory movements | REST `DataProvider.inventory` plus product stock update through REST | Blocked for final stock | Movement create and product stock update are not atomic; metadata/min-stock/cost/supplier contract absent. |
| Finance AP/AR | REST `DataProvider.finance` -> `/api/finance` -> `workspace_records`; status updates persist through API | Partial/HIGH | Categories/cost centers now blocked in UI; no ledger/reconciliation/payment-collection provider; finance taxonomy contract missing. |
| Calendar / agenda | REST `DataProvider.calendar` -> `/api/calendar` -> `workspace_records` | Partial | WhatsApp confirmation now blocked in API mode; team/member source and notification send still need backend scheduling/team/channel contract. |
| Tasks | REST `DataProvider.tasks` -> `/api/tasks` -> `workspace_records` | Partial | Generic task records only; needs assignment/reminder/SLA backend before final operations readiness. |
| Documents | REST `DataProvider.documents` stores metadata references only | Blocked for real document ops | Upload/download/share remain blocked until public tenant-aware storage contract with signed URLs, permissions and audit is exposed. |
| Contracts | REST `DataProvider.contracts` -> `/api/contracts`; invoice creation uses finance hook | Partial | Manual sign mutation blocked; Sign provider remains optional/contract-bound; contract generation/signing lifecycle needs dedicated backend/audit before final claim. |
| Financial documents | REST `DataProvider.financialDocuments` stores draft field data | Partial/HIGH | Drafts persist; PDF signing, legal delivery, email/WhatsApp sending and provider audit are disabled until dedicated contracts exist. |
| POS core | Dedicated `/api/pos/*` backend for register, sales, movements, cancellation and idempotency | Controlled | Sale is persisted, but inventory/finance side effects are diagnostic/outbox-readiness until canonical processors exist. |
| POS advanced | Local Zustand only; now blocked in API mode from both advanced tab and main sale shortcuts | Blocked | Needs backend contracts for suspended sales, quotes, returns, commissions, operators, permission approvals and audit trail. |
| Webhooks/API operational surface | Existing webhooks are outside this module set; no new endpoint added | Blocked for Core Ops claim | Do not invent module webhooks. Define explicit webhook/event contracts per finance/document/POS workflow before exposing automation claims. |

Client-facing blockers prioritized:

1. Finance: no ledger/reconciliation/provider collection flow; categories and
   cost centers lack backend contract.
2. Documents/upload: metadata-only; no real upload/download/share contract for
   customer files.
3. POS: core sale/register exists, but inventory/finance side effects are not
   processed end-to-end; advanced POS is local-only and now blocked in API mode.
4. CRM: generic deal persistence is usable for controlled rollout, but not a
   final CRM engine without dedicated stage/order/SLA constraints.
5. Webhooks/API: no operational module webhook should be claimed until explicit
   event contracts exist.

Validation:

```bash
npm run test -- src/services/finance.service.test.ts src/services/inventory.service.test.ts src/pages/DocumentsPage.test.tsx src/pages/ContractsPage.test.tsx
npm --prefix backend run test -- tests/workspace-records.test.ts tests/pos-core.test.ts tests/document-storage-contract.test.ts -- --maxWorkers=1
npm run typecheck
npm run lint
npm run security:secrets
```

Results:

- Frontend focused tests: OK, 4 files and 10 tests passed.
- Backend focused tests: OK, 2 files passed and 1 skipped; 9 tests passed and
  11 skipped.
- Typecheck: OK.
- Lint: OK.
- Secret scan: OK, no versioned secrets detected.

## 2026-07-15 Infra/Observability/Go-live Refresh - build 35dbafcd2b21

Scope: production infra/go-live evidence refresh for CORS, TLS, health,
readiness, migrations, logs, Ollama/local speech, Evolution, Meta, n8n,
DR/backup and service healthchecks. No business rule, database migration,
provider config, secret value, container deletion, container restart, payment,
webhook payload or production data was changed.

Patch:

- Added a non-secret Docker `HEALTHCHECK` to
  `backend/services/sofia-speech/Dockerfile`, probing
  `http://127.0.0.1:8000/health` with Python stdlib. The live container was not
  rebuilt or restarted, so runtime Docker health remains `none` until redeploy.

Validation executed:

```bash
npm run smoke:version
npm run smoke:public:safe
npm run smoke:public
npm run smoke:tls
ssh ... "sudo docker ps --format '<sanitized names/images/status/ports>'"
ssh ... "sudo docker exec <api-container> npm run production:check"
ssh ... "sudo docker exec <api-container> npm run db:migration:status"
ssh ... "sudo docker exec <api-container> npm run infra:diagnostics"
ssh ... "sudo docker exec <api-container> npm run sofia:whatsapp:diagnostics -- --provider all --since-minutes 120"
ssh ... "sudo docker exec <api-container> npm run security:runtime-inventory"
ssh ... "sudo docker exec <api-container> npm run security:rotation-plan"
ssh ... "curl -I --max-redirs 0 https://status.dz23.com.br/status/dz23"
ssh ... "sha256sum -c SHA256SUMS && gzip -t <postgres-dumps>"
npm run security:secrets
```

Results:

- Public API build: `35dbafcd2b21`, environment `production`; API and frontend
  containers run images tagged with full build
  `35dbafcd2b2118d25d100ba2149642921a67151a`.
- Public smoke: `smoke:version` OK, `smoke:public:safe` OK `7/7`,
  `smoke:public` OK `21/21`, `smoke:tls` OK `3/3`.
- CORS: allowed origins returned expected preflight behavior and attacker
  origin rejection remained covered by `smoke:public`.
- Runtime `production:check`: OK with warnings
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Migrations: `pending=0`, `applied=23`, `total=23`.
- `infra:diagnostics`: OK. Sofia native pipeline available,
  `n8nCriticalPath=false`, Ollama model `qwen2.5:0.5b` available/generation OK,
  Evolution `connection.state=open`, no warnings/issues.
- WhatsApp diagnostics: Evolution and Meta are configured/open with active
  routes, but both lack inbound/outbound proof in the last 120 minutes.
- Status page: `https://status.dz23.com.br` now redirects to `/status/dz23`,
  and `/status/dz23` returns HTTP `200`; notification/ownership proof remains
  required before enterprise observability signoff.
- Backup integrity: latest checked backup `20260715T012718Z`; SHA256 and
  gzip integrity OK for DZ23 and n8n Postgres dumps.
- Logs: 30-minute API log count showed 548 lines, 0 warnings, 26
  error/failure-word matches and 5 broad secret-like keyword matches. Raw lines
  were not printed; redacted log classification remains required.
- `npm run security:secrets`: OK, no versioned secrets detected.

Remaining blockers:

| Area | Blocker |
| --- | --- |
| Secret rotation | 12 active scopes still missing runtime rotation attestation. |
| Meta proof | Needs real external Meta inbound plus Sofia native outbound proof. |
| Evolution proof | Channel is open, but needs fresh real external inbound plus Sofia native outbound proof. |
| Local speech | `/health` works and Dockerfile patch exists, but current container has no Docker health state until redeploy. |
| DR | Backup integrity is OK; full isolated restore/copy proof for database, MinIO, Qdrant, Ollama and Coolify remains open. |
| Logs | Broad secret-like keyword matches need redacted classification before clean-log claim. |

## 2026-07-15 Security/Docs/Release Gap Map

Scope: documentation and release-security audit only. No business logic,
runtime env, provider configuration, secret value, Billing/Auth/Sofia/Frontend
behavior or production data was changed.

Documentation audited:

- OpenAPI: `backend/docs/openapi-generation.md`,
  `backend/docs/openapi/dz23-api-1.0.openapi.json` and
  `backend/docs/openapi/dz23-frontend-api.openapi.json`.
- Runbooks/manuals: `backend/docs/operations-runbooks.md`,
  `backend/docs/technical-manual.md`, `backend/docs/client-manual.md`,
  `docs/secure-production-smoke-runbook.md`,
  `docs/disaster-recovery-runbook.md`,
  `docs/infra-backup-observability-runbook.md`,
  `backend/docs/secret-rotation-go-live.md` and
  `docs/secret-rotation-go-live-checklist.md`.
- Final release status docs: `docs/FINAL-GO-LIVE-AUDIT-2026-07-15.md`,
  `docs/GO-LIVE-CHECKLIST.md`, `docs/GO-LIVE-REMAINING.md` and
  `backend/docs/dz23-1.0-enterprise-final-audit.md`.

Documentation change:

- Added `docs/SECURITY-DOCS-RELEASE-GAP-MAP-2026-07-15.md` as a short,
  sanitized map of existing docs, local security command evidence and remaining
  go-live blockers.

Validation executed:

```bash
npm run security:secrets
npm run security:rotation-plan
```

Result:

- `security:secrets`: OK, no versioned secrets detected.
- `security:rotation-plan`: OK in local shell, returned no required scopes
  because production runtime envs are not loaded locally. This is not a
  production rotation attestation.

Remaining security/release blockers:

- Provider-side secret rotation, runtime update, old-value revocation and exact
  private attestation are still required before unrestricted public go-live.
- WhatsApp/Sofia provider-origin proof remains required for any WhatsApp launch
  channel claim.
- Full DR claim still needs persistent volume/object restore evidence beyond
  database restores.
- Observability still needs status page/monitor ownership and notification
  evidence before an enterprise-ready operations claim.

## 2026-07-15 Sofia/IA Multimodal Native Audit

Scope: Sofia Enterprise native multimodal audit for WhatsApp Meta/Evolution,
shared tenant-aware pipeline and inbox evidence. No Billing, Auth, Frontend,
server runtime, n8n workflow, provider secret, phone number, raw payload or
signed media URL was changed or printed.

State by modality/channel:

- Texto -> texto: implemented through `SofiaChannelGateway` ->
  `SofiaEnterpriseService` -> tenant/company route, memory/context and provider
  adapter. Meta and Evolution both use the same native brain; n8n remains
  optional only.
- Audio -> texto: implemented by `SofiaMultimodalService`. Meta uses Graph media
  id download; Evolution uses provider media URL through the generic HTTP media
  fetcher. Local speech via `LOCAL_SPEECH_URL` is preferred when configured.
- Texto -> audio: implemented when `SOFIA_VOICE_REPLY_MODE=always` and a TTS
  provider/local speech plus storage are available; provider delivery depends
  on a provider-accessible signed URL.
- Audio -> audio: implemented as media fetch + STT + LLM + TTS + outbound audio
  URL. Still requires real provider-origin smoke before go-live claim.
- Imagem/documento: implemented contractually through media fetch, storage and
  vision/document providers, with safe fallback text when unavailable. Real
  provider-origin evidence is still pending.
- Inbox/panel: `SofiaEnterpriseActionsService` syncs inbound and outbound
  messages to tenant/company-scoped `workspace_records`; tests cover Meta and
  Evolution inbox paths, but production proof must still confirm the same
  provider message id.

Patch:

- Added focused coverage in `backend/tests/sofia-channel-gateway.test.ts` to
  assert Evolution audio events preserve media id, public media URL, mime type
  and voice flag when they enter the shared Sofia brain.
- Updated `docs/SOFIA-NATIVE-READINESS.md` with the current shared-pipeline
  evidence and inbox blocker.

Validation:

```bash
npm --prefix backend run test -- tests/sofia-channel-gateway.test.ts tests/sofia-multimodal.test.ts tests/sofia-enterprise.test.ts tests/sofia-whatsapp-smoke.test.ts -- --maxWorkers=1
npm --prefix backend run test -- tests/meta-whatsapp-webhook.test.ts tests/meta-whatsapp-cloud-api.test.ts tests/public-sofia-channels.test.ts -- --maxWorkers=1
```

Result: OK. Sofia/gateway/multimodal/enterprise/smoke suite passed with 4
files and 50 tests; Meta/webhook/public Sofia suite passed with 3 files and 44
tests.

Remaining blockers:

- Real external Meta and/or Evolution text proof: inbound `received`, Sofia
  answer, provider outbound and inbox update for the same provider message id.
- Real external audio proof per launch provider: media fetch, STT, LLM, TTS,
  stored outbound audio, provider-downloadable signed URL and delivery result.
- Evolution must be `open` at runtime for production proof. If not open, the
  code path can be correct while provider-origin delivery remains blocked.
- Do not claim image/document go-live until a real provider-origin image/doc
  smoke proves media fetch, storage, provider analysis and outbound response.

## 2026-07-15 WhatsApp/Sofia Audio Bridge Contract Pass

Scope: backend WhatsApp/Evolution/Meta -> Sofia Native -> provider response
contract audit and focused corrections. No Billing, Auth, Frontend, server
runtime, deploy, provider secret, env value, n8n workflow or production data was
changed.

Contracts audited:

- Meta inbound normalizes text/audio/image/document in
  `backend/api/src/whatsapp/whatsapp-webhook.ts` and reaches Sofia through
  `backend/api/src/routes/webhooks/meta-whatsapp.handlers.ts` plus
  `SofiaChannelGateway`; the legacy Meta pipeline still tries Sofia Native
  before optional n8n fallback.
- Evolution inbound reaches
  `POST /api/webhooks/evolution/whatsapp`, validates configured webhook secret
  headers, ignores `fromMe`/non-message events, resolves `channel_routing`, then
  dispatches the same Sofia Native gateway without n8n.
- Evolution outbound uses `/message/sendText/{instance}` for text and
  `/message/sendWhatsAppAudio/{instance}` for audio when Sofia returns
  `replyAudioUrl`.
- Meta media download uses Graph media id plus `WHATSAPP_ACCESS_TOKEN`;
  Evolution media download now preserves provider media URL metadata for the
  generic HTTP media fetcher.
- Sofia multimodal prefers configured native providers, including
  `LOCAL_SPEECH_URL`/local speech for STT/TTS when selected, and can fall back
  only according to the provider env strategy. n8n is not in the critical path.

Root cause fixed:

- Evolution audio/image/document webhooks inferred the message type but dropped
  provider media metadata, so native STT could not fetch Evolution media by URL.
- MinIO signed upload/download URLs were generated with the internal MinIO
  endpoint. That is fine for backend object operations, but not safe for
  provider outbound audio because Meta/Evolution must be able to download the
  signed URL externally.

Corrections:

- `handleEvolutionWebhook` now carries sanitized Evolution media metadata
  (`url`, ids, mime type, caption, filename, voice flag) into the normalized
  Sofia channel event when the provider supplies an HTTP/HTTPS media URL.
- WhatsApp normalized media type now includes `url`.
- `StorageConnectionConfig` now separates internal object operations
  (`MINIO_INTERNAL_ENDPOINT`) from signed URL generation (`MINIO_ENDPOINT`).
- `S3StorageAdapter` now signs uploads/downloads with a client pointed at the
  public/provider-accessible endpoint while keeping normal object operations on
  the internal endpoint.
- Sofia native docs/readiness now record the Evolution media URL contract,
  local speech envs and the public signed URL requirement for audio outbound.

Validation:

```bash
npm --prefix backend run test -- tests/storage-adapter.test.ts tests/public-sofia-channels.test.ts tests/sofia-channel-gateway.test.ts tests/sofia-multimodal.test.ts -- --maxWorkers=1
npm --prefix backend run test -- tests/meta-whatsapp-cloud-api.test.ts tests/sofia-enterprise.test.ts tests/sofia-llm-provider-routing.test.ts -- --maxWorkers=1
npm --prefix backend run typecheck
npm --prefix backend run build
```

Result: OK. Focused channel/storage/multimodal suite passed with 4 files and
42 tests; Meta/native/LLM suite passed with 3 files and 60 tests; backend
typecheck and backend build passed.

Remaining blockers:

- Runtime must prove one real external Meta and/or Evolution text message with
  inbound `received`, Sofia answer, provider outbound and inbox update for the
  same provider message id.
- Audio go-live still needs a real provider-origin audio smoke proving media
  fetch, STT, LLM, TTS, stored outbound audio, provider-downloadable signed URL
  and successful Meta/Evolution delivery without logging raw payloads, phone
  numbers, tokens or signed URLs.
- `MINIO_ENDPOINT` must resolve to a URL reachable by Meta/Evolution. If it
  still points to an internal-only host, outbound audio can be generated but the
  provider will not be able to fetch it.

## 2026-07-15 Ops/Infra Post-Reboot Runtime Evidence - build 514e22510341

Scope: read-only post-reboot runtime validation. No deploy, migration run,
container deletion/restart, env print, secret value, provider payload, payment,
customer data export or production configuration change was executed.

Scripts audited before runtime checks:

- Public/API checks: `scripts/public-version-smoke.mjs`,
  `scripts/qa-public-safe-smoke.mjs`, `scripts/tls-certificate-smoke.mjs`.
- Ops/runtime checks: `scripts/ops-evidence-preflight.mjs`,
  `backend/scripts/production-check.ts`,
  `backend/scripts/infra-diagnostics.ts`,
  `backend/scripts/sofia-whatsapp-diagnostics.ts`.

Validation executed:

```bash
npm run smoke:version
npm run smoke:public:safe
npm run smoke:tls
node --check scripts/ops-evidence-preflight.mjs
npm run security:secrets
```

Read-only SSH/runtime checks executed:

```bash
ssh ... "sudo docker ps --format '{{.Names}} {{.Image}} {{.Status}}'"
ssh ... "sudo docker exec ilpq1qfz496ec30yng1eg14g-132840829502 npm run production:check"
ssh ... "sudo docker exec ilpq1qfz496ec30yng1eg14g-132840829502 npm run db:migration:status"
ssh ... "sudo docker exec ilpq1qfz496ec30yng1eg14g-132840829502 npm run infra:diagnostics"
ssh ... "sudo docker exec ilpq1qfz496ec30yng1eg14g-132840829502 npm run sofia:whatsapp:diagnostics"
ssh ... "sudo docker inspect --format '<sanitized status/ports only>' sofia-speech ollama-dz23 api-g6x5z9h39pwde4y0phywbu9t"
ssh ... "sudo docker exec ilpq1qfz496ec30yng1eg14g-132840829502 sh -lc '<GET health/ready/version on 127.0.0.1:3333>'"
```

Runtime evidence:

- Public API build/version: OK, version `1.0.0`, production build
  `514e22510341`, expected build matched.
- Public safe smoke: OK, `7/7`; health/live/ready/version, billing plans,
  Starter safe validation and blocked external Woovi return URL passed.
- TLS smoke: OK, `3/3`; public certs valid for `www.dz23.com.br`,
  `dz23.com.br` and `api.dz23.com.br`.
- Public frontend/API GET checks: `app.dz23.com.br`, `www.dz23.com.br`,
  `/api/health`, `/api/ready` and `/api/webhooks/woovi` returned HTTP `200`.
- API container internal checks on port `3333`: `/api/health`, `/api/ready`
  and `/api/version` returned HTTP `200`.
- Containers after reboot: API and frontend were running build
  `514e22510341dc301efd6d4a5be1e2e498b09bec`; Ollama, sofia-speech,
  Evolution API, n8n, Redis/Postgres, MinIO, Qdrant, Uptime Kuma and Coolify
  services were `Up`.
- `production:check`: OK. Warnings remain
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- `db:migration:status`: OK, `pending=0`, `applied=23`, `total=23`.
- `infra:diagnostics`: OK; Sofia Enterprise enabled, native pipeline
  available, `n8nCriticalPath=false`, Ollama `qwen2.5:0.5b` available with
  generation OK, Evolution connection `open`, no warnings/issues.
- `sofia-speech`: container running, exposes `8000/tcp` internally, no Docker
  healthcheck configured.
- `ollama-dz23`: container running, exposes `11434/tcp` internally, no Docker
  healthcheck configured; live Ollama check passed through `infra:diagnostics`.
- Evolution container `api-g6x5z9h39pwde4y0phywbu9t`: running, exposes
  `8080/tcp` internally; runtime diagnostics report configured/open.
- Meta webhook endpoint: unauthenticated/invalid GET returned HTTP `403`,
  confirming the public endpoint is reachable and rejects verification without
  the correct token.
- Evolution webhook endpoint: GET returned HTTP `405`, matching POST-only
  webhook behavior.
- `sofia:whatsapp:diagnostics`: overall failed only because Meta had no recent
  inbound/outbound proof. Evolution provider was OK: configured, instance
  `open`, webhook configured, active company-scoped route, auto-reply enabled,
  last inbound `received` audio and last outbound `answered` text within the
  diagnostic window. Meta was configured and phone status `CONNECTED`, but
  last inbound/outbound were missing.
- `npm run security:secrets`: OK; no versioned secrets detected.

Current production blockers verified in this pass:

| Blocker | Current evidence | Required closure |
| --- | --- | --- |
| Secret rotation attestation missing | `production:check` warning covers active scopes including core, AI providers, email, Evolution, Meta, OAuth, observability, Stripe and web-push. | Rotate/revoke in provider systems, update runtime securely, then attest exact scopes. |
| Meta provider-origin proof missing | Meta is configured and `CONNECTED`, but no recent inbound/outbound conversation evidence in diagnostics. | Send one real external Meta WhatsApp customer message and confirm Sofia native outbound answered/sent/delivered. |
| sofia-speech Docker healthcheck absent | Container is running, but Docker reports `health=none`. | Add/operate a non-secret health probe before treating speech as health-managed infrastructure. |
| Full DR restore proof still missing | This pass did not run restore rehearsals or volume restore checks. | Provide isolated restore evidence for database, MinIO, Qdrant, Ollama and Coolify scopes. |

## 2026-07-15 Recovery/Mobile/Docs Reference Audit

Scope: comparison against
`C:\Users\zodyp\OneDrive\Documentos\DZ23_OFICIAL_RECOVERY` plus
documentation-only indexing in the official repo. No backend Fastify/Drizzle
runtime, frontend runtime, database migration, env file, provider secret,
workflow activation, mobile package, production data or server configuration
was changed.

Result:

- Updated `docs/recovery-reference/README.md` as the controlled, sanitized
  index of recovery assets that may be reused.
- Classified recovery operational docs, Sofia/WhatsApp notes, provider
  validation docs, n8n workflow catalog, portable script ideas, Expo mobile
  files and frontend reference UI as reference-only material.
- Explicitly blocked direct import of recovery `backend/src/**`,
  `backend/prisma/**`, generated backend `.js/.map/.d.ts` artifacts, `.env*`,
  old compose/deploy topology and `release_evidence/**`.
- Explicitly blocked wholesale copy of recovery docs because several contain
  old domains, `/api/v1` contracts, Compose/Nest/Prisma assumptions or
  historical evidence that could confuse the official source of truth.

Validation:

- Recovery candidate docs/scripts/workflows/mobile folders were inventoried
  without copying `.env`, secrets, compiled artifacts, dumps, QR artifacts or
  release evidence.
- Candidate files were scanned for obvious secret-bearing patterns. Hits were
  limited to documentation warnings, placeholders, test credentials or patterns
  that must not be copied directly.
- `npm run security:secrets`: OK after the docs update; no versioned secrets
  detected.

Next reuse candidates:

- Adapt selected backup/DR evidence script ideas to the current Coolify service
  names and official validator contracts.
- Use the recovery mobile folder as input for a dedicated mobile/API contract
  gap map, not as an immediate production app import.

## 2026-07-15 Recovery Project Reuse Audit

Scope: audit of `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFICIAL_RECOVERY`
for safe reuse in the official repo. No production runtime, Auth, Billing,
database data, provider secret, server configuration or functional module was
changed.

Result:

- Added `docs/recovery-reference/README.md` as the controlled index of recovery
  assets that may be reused.
- Explicitly blocked direct import of recovery `backend/src/**` and
  `backend/prisma/**` because that project uses NestJS/Prisma while the
  official backend uses Fastify/Drizzle.

Next reuse candidates:

- Adapt selected backup/DR evidence scripts to the current Coolify service names.
- Use the recovery mobile folder as input for a dedicated mobile/API contract
  gap map, not as an immediate production app import.

## 2026-07-15 Runtime Sofia Local Speech Activation Evidence

Scope: controlled runtime activation after the Oracle instance restart and local
Sofia speech deployment. No database migration, Auth rule, Billing rule,
provider secret, frontend behavior or destructive server action was performed.

Runtime evidence:

- API container was recreated through the existing Coolify compose application
  after setting non-secret Sofia runtime variables.
- Public API endpoints returned 200 for `/api/health`, `/api/live`,
  `/api/ready` and `/api/version`.
- Runtime env presence was verified without printing values:
  `SOFIA_ENTERPRISE_ENABLED`, `SOFIA_LLM_PROVIDER`, `OLLAMA_URL`,
  `OLLAMA_MODEL`, `SOFIA_STT_PROVIDER`, `SOFIA_TTS_PROVIDER`,
  `LOCAL_SPEECH_URL` and `SOFIA_VOICE_REPLY_MODE` are present.
- API container can reach both local providers:
  `ollama-dz23:11434` and `sofia-speech:8000`.
- `npm run production:check` in the API container returned `ok=true`.
- `npm run db:migration:status` returned `pending=0`, `applied=23`,
  `total=23`.
- Anonymous `POST /api/sofia/chat` returned `401 SOFIA_AUTH_REQUIRED`, which
  confirms the public Sofia endpoint is not open.

Authenticated server smoke:

- `npm run smoke:license` in the API container returned `ok=true`.
- The smoke validated login, `/api/auth/me`, `/api/auth/sessions`,
  `/api/billing/plans`, `/api/license/status`, `/api/license/features`,
  `/api/license/limits`, feature check with platform-owner bypass audit,
  checkout session creation, refresh, logout and `/api/auth/me` after logout
  returning 401.

Warnings that remain valid:

- `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`: Enterprise self-service checkout needs
  approved Woovi Enterprise price envs or must remain explicitly custom/manual.
- `SECRET_ROTATION_ATTESTATION_MISSING`: public unrestricted go-live still
  requires real provider secret rotation evidence and attestation.

## 2026-07-15 QA Go-live Tracker Evidence - build 9d2af6bdc037

Scope: QA/go-live tracker and documentation evidence only. No product code,
Auth, Billing, frontend behavior, runtime env, provider secret, payment,
database data, Coolify/server action, WhatsApp, Evolution or Meta provider
operation was changed or executed.

Scripts audited before updating this tracker:

- Public/production smoke: `scripts/public-site-smoke.mjs`,
  `scripts/qa-public-safe-smoke.mjs`, `scripts/public-version-smoke.mjs`.
- DR readiness: `scripts/dr-readiness-smoke.mjs`,
  `scripts/go-live-validate.mjs`, `scripts/ops-evidence-preflight.mjs`.
- PWA readiness: `scripts/pwa-readiness-smoke.mjs`.
- Security gates: `backend/scripts/check-secrets.ts`,
  `backend/scripts/secret-rotation-check.ts`, package scripts
  `security:secrets`, `security:rotation` and `security:rotation-plan`.

Validation executed in this pass:

```bash
node --check scripts/go-live-validate.mjs
node --check scripts/go-live-preflight.mjs
node --check scripts/dr-readiness-smoke.mjs
node --check scripts/pwa-readiness-smoke.mjs
node --check scripts/public-site-smoke.mjs
node --check scripts/qa-public-safe-smoke.mjs
npm run smoke:version
npm run smoke:public:safe
npm run pwa:readiness
npm run dr:readiness
npm run security:secrets
npm run go-live:validate
```

Results:

- Script syntax checks: OK.
- `npm run smoke:version`: OK; public API version `1.0.0`, build
  `9d2af6bdc037`, environment `production`, expected build matched.
- `npm run smoke:public:safe`: OK, `7/7`; health/live/ready/version, billing
  plans, safe Starter validation and blocked external Woovi return URL passed.
  Billing plans reported paid provider `woovi` and Enterprise
  `manual-or-unconfigured`.
- `npm run pwa:readiness`: OK, `8/8`; manifest, index PWA tags, Vite PWA
  config, push worker and public PWA assets passed.
- `npm run dr:readiness`: OK, `38/38`; DR docs/config contracts and public
  health/live/ready/version GET checks passed.
- `npm run security:secrets`: OK; no versioned secrets detected.
- `npm run go-live:validate`: expected fail-closed. It refused final signoff
  because private operator evidence/envs were missing for authenticated smoke,
  rotation attestation, exact Woovi checkout proof, exact WhatsApp provider
  proof, Enterprise mode and DR restore rehearsal.

Final module matrix:

| Module | Status | Current evidence | Real blocker / next evidence |
| --- | --- | --- | --- |
| Starter | OK for controlled public self-service evidence | Public safe smoke exercised controlled invalid Starter signup rejection; historical tracker records successful free onboarding evidence. | Fresh authenticated/free signup smoke can be rerun when operator wants launch-window evidence. |
| License | Controlled | Full product license flow was not changed in this pass; historical tracker records license auth rejection in public smoke and active license checks. | Fresh authenticated license smoke still requires secure `AUTH_EMAIL` and `AUTH_PASSWORD`/file in operator shell. |
| Sofia | Controlled, not freshly revalidated here | Existing tracker contains Sofia/native chat and backend test evidence; this pass intentionally avoided Sofia provider/channel execution. | Fresh authenticated Sofia app/chat evidence is required if claiming launch-window assistant readiness. |
| Evolution | BLOCKER when Evolution is launch channel | No Evolution action was performed in this pass by scope. Prior tracker notes required provider-origin proof and, in some cycles, reconnection state. | Requires operator-approved provider-origin inbound and Sofia outbound proof after confirming current provider state. |
| Meta | BLOCKER when Meta is launch channel | No Meta/WhatsApp action was performed in this pass by scope. | Requires provider-origin inbound/outbound proof with exact sanitized `WHATSAPP_MESSAGE_ID` and provider. |
| PWA | OK for readiness contract | `pwa:readiness` passed `8/8` including public manifest and service workers. | Browser install/offline UX evidence remains useful before mobile-heavy rollout. |
| DR | Documentation/readiness OK; restore still BLOCKER | `dr:readiness` passed `38/38`; docs cover PostgreSQL, Redis, MinIO, Qdrant, Coolify, RPO/RTO and isolated restore requirements. | Real isolated restore attestation remains required for database, MinIO, Qdrant, Ollama and Coolify scopes before unrestricted DR claim. |
| Observability | Controlled | `ops-evidence-preflight.mjs` exists and was audited; this pass did not SSH or query server logs. | Needs operator-approved runtime evidence for container health, sanitized logs, backup artifacts and observability scopes. |

Current go-live decision:

- Public safe runtime, PWA readiness, DR documentation contracts and versioned
  secret scan are green for build `9d2af6bdc037`.
- Do not claim unrestricted customer/paid/channel go-live until the fail-closed
  `go-live:validate` blockers are closed with sanitized operator evidence.

## 2026-07-15 Automations Domain Agent Evidence

Scope: first-class backend automation domain only. No Auth, Billing, Woovi,
WhatsApp, Sofia pipeline, global frontend behavior, runtime env, provider
secret, real n8n workflow or production n8n data was changed.

Implementation:

- Added backend-mediated automation API:
  `GET /api/automation/templates`, `GET/POST/PATCH /api/automation/rules`,
  `POST /api/automation/rules/:id/test` and `GET /api/automation/runs`.
- Reused existing tenant/company-scoped `workspace_records` resource
  `automations` for `automation_rule`, `automation_run` and
  `automation_audit_event` records.
- Added versioned templates for CRM follow-up, support handoff alert and a
  paused n8n classified-workflow reference.

Validation:

```bash
npm --prefix backend run typecheck
npm --prefix backend run test -- tests/automations-domain.test.ts -- --maxWorkers=1
npm run security:secrets
```

Result:

- Backend typecheck: OK.
- Focused automation tests: OK, 1 file / 4 tests.
- Versioned secret scan: OK, no versioned secrets detected.
- Evidence doc: `docs/agent-automations-domain-evidence.md`.

Remaining automation blockers:

- Guided frontend builder still needs a scoped follow-up; current
  `/automations` page remains generic CRUD.
- Dedicated automation tables, retention and billing quota enforcement remain
  future hardening work after the backend contract is exercised.

## 2026-07-15 CHECKOUT-ONBOARDING-E2E Evidence

Scope: public -> plan -> onboarding -> workspace checkout evidence. No Auth core,
real billing provider configuration, runtime env, provider secret, paid
transaction, webhook, database migration or production business data was changed.

Change:

- Strengthened `e2e/smoke.spec.ts` so the public self-service smoke now checks
  Starter, Professional, Business and controlled Enterprise checkout states in
  one browser path.

Validation:

- `npm run test -- src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts`:
  OK, 4 files and 19 tests passed.
- `npm run e2e -- --grep "public self-service entry points expose safe Starter and paid checkout paths"`:
  OK, 1 Playwright test passed.
- `npm run security:secrets`: OK, no versioned secrets detected.

Status:

| Area | Status | Evidence |
| --- | --- | --- |
| Starter automatic free onboarding | OK | Public checkout form remains free, no card/payment requirement, no assisted-sales CTA. |
| Professional paid checkout entry | OK | Public paid checkout UI remains available when provider metadata allows it. |
| Business paid checkout entry | OK | Newly covered in public Playwright smoke. |
| Enterprise absent price env | OK controlled | Newly covered in public Playwright smoke; no payment CTA is exposed when Enterprise checkout is unavailable. |

## 2026-07-15 DR/Backup Runbook Closure

Scope: backup, disaster recovery and deploy reproduction runbook only. No
production restore, resource deletion, Auth/Billing/Sofia/Frontend functional
change, runtime env change, provider secret, payment, webhook or database data
change was performed.

DR/backup updates:

- Added `docs/disaster-recovery-runbook.md` as the consolidated DR operator
  path covering PostgreSQL, Redis, MinIO, Qdrant, Ollama, n8n, Coolify,
  observability/status persistence, deploy reproduction and rollback policy.
- Added `docs/agent-dr-backup-evidence.md` with the audit scope, changed files,
  guardrails and remaining blockers.
- Added `npm run dr:readiness`, a non-destructive local/public smoke that
  validates DR docs/configs and public GET-only API endpoints without reading
  local `.env` files, using secrets, restoring data or printing response bodies.

Current status:

| Area | Status | Evidence |
| --- | --- | --- |
| DR runbook | OK | Consolidated runbook added with safety rules, RPO/RTO evidence requirements and deploy reproduction path. |
| Database restore evidence | OK for prior backup line | Existing tracker/runbooks record isolated DZ23 Postgres restore evidence; freshness still depends on the release line being claimed. |
| Persistent volume/object DR | BLOCKER for full DR | MinIO, Qdrant, Ollama, Coolify state and observability/status volume restore proof still require isolated evidence before unrestricted DR coverage can be claimed. |

## 2026-07-15 QA/Go-live Agent Evidence - b84e34a

Scope: final automated QA/go-live evidence update only. No functional code,
Billing, Auth, Sofia, runtime env, provider configuration, database data,
secret value or production business rule was changed.

Commands executed from the repository root:

```bash
npm run smoke:public
npm run smoke:e2e:users
npm run security:secrets
npm run smoke:version
```

Results:

- `npm run smoke:public`: OK, `21/21`; public marketing/app routes, API
  health/live/ready/version, billing plans, license auth rejection, allowed
  CORS origins, invalid-login CORS and rejected-origin behavior passed.
- `npm run security:secrets`: OK; no versioned secrets detected.
- `npm run smoke:version`: OK; public API reports version `1.0.0`, build
  `b84e34a0cc5e`, environment `production`; expected build matched.
- `npm run smoke:e2e:users`: OK after rerun with local temporary password
  files removed at command exit. The smoke validated the admin platform owner
  and the common test user without printing password, token or cookie values.

Status classification:

| Area | Status | Evidence |
| --- | --- | --- |
| Public smoke/CORS | OK | `smoke:public` passed `21/21`. |
| Public API version | OK | `smoke:version` passed; build `b84e34a0cc5e`, production. |
| Versioned secret scan | OK | `security:secrets` found no versioned secrets. |
| Authenticated users E2E | OK | `smoke:e2e:users` passed `2/2` with local temporary password files removed at command exit. |

Remaining blockers remain evidence blockers, not low-risk documentation
issues: real paid Woovi provider-origin proof, real WhatsApp provider-origin
inbound/outbound proof, Enterprise self-service mode decision/pricing if
promised, production secret rotation attestation and DR restore evidence.

## 2026-07-15 QA/Security/Docs Substitute Audit - fe9a382

Scope: final go-live evidence consolidation, docs consistency and safe
validation only. No business rule, Auth/Billing functional path, runtime env,
provider secret, payment, webhook, database data or production config was
changed.

Current public runtime observed in this cycle:

- `npm run smoke:version`: OK. Public API build is
  `fe9a3821a1ea`, environment `production`; expected build also resolved to
  `fe9a3821a1ea`.
- `npm run smoke:public:safe`: OK, `7/7`; API health/live/ready/version,
  billing plans, safe Starter validation and blocked external Woovi return URL
  passed. Billing plans report Woovi paid provider and Enterprise
  `manual-or-unconfigured`.
- `npm run smoke:public`: OK, `21/21`; public frontend/API, license auth
  rejection, allowed CORS origins, invalid-login CORS and rejected-origin CORS
  behavior passed.
- `npm run smoke:tls`: OK, `3/3`; public certificates are valid for
  `www.dz23.com.br`, `dz23.com.br` and `api.dz23.com.br`.

Local repository/security validation executed:

```bash
node --check scripts/go-live-validate.mjs
node --check scripts/go-live-preflight.mjs
node --check scripts/qa-public-safe-smoke.mjs
node --check scripts/public-site-smoke.mjs
node --check scripts/public-version-smoke.mjs
node --check scripts/tls-certificate-smoke.mjs
npm run security:secrets
npm run security:rotation
npm run security:rotation-plan
npm --prefix backend run openapi:validate
npm --prefix backend run env:validate:examples
npm --prefix backend run db:migration:validate
npm --prefix backend run test -- tests/scripts.test.ts tests/secret-rotation-check.test.ts -- --maxWorkers=1
npm run go-live:validate
```

Results:

- Script syntax checks: OK.
- `security:secrets`: OK, no versioned secrets detected.
- Local `security:rotation` / `security:rotation-plan`: OK in this local shell
  with `requiredScopes=[]` and `missingScopes=[]`. This is not production
  runtime attestation because this shell does not contain the deployed provider
  secret inventory.
- OpenAPI check: OK, `backend/docs/openapi/dz23-api-1.0.openapi.json` has
  `pathCount=124`.
- Env examples: OK, 4 example files validated.
- Migration validation: OK, `migrationCount=23`.
- Focused security/script tests: OK, 2 files and 33 tests passed.
- `go-live:validate`: expected fail-closed. It refused final signoff because
  private operator evidence was missing for auth credentials, secret rotation
  attestation, exact Woovi checkout id, exact WhatsApp provider/message id,
  Enterprise mode and DR restore rehearsal.

Current status classification:

| Area | Status | Evidence |
| --- | --- | --- |
| Public API/frontend/TLS/CORS | OK | Public version, public safe smoke, full public smoke and TLS smoke passed against `fe9a3821a1ea`. |
| Versioned secrets | OK | `security:secrets` reported no versioned secrets. |
| Local docs/scripts/security contracts | OK | Script syntax, OpenAPI, env examples, migration validation and focused tests passed. |
| Secret rotation production attestation | WARNING/BLOCKER for unrestricted go-live | Local rotation check has no runtime scopes; final signoff still needs `security:rotation` in the deployed API runtime after real provider-side rotation/revocation and exact-scope attestation. |
| Enterprise self-service checkout | WARNING/BLOCKER if promised | Public billing plans still report Enterprise as manual or unconfigured; this is acceptable only if Enterprise remains manual/custom for launch. |
| WhatsApp provider-origin proof | BLOCKER when WhatsApp is a launch channel | No fresh exact external provider message proof was supplied in this cycle. |
| Final `go-live:validate` | BLOCKER | Fails closed without private operator evidence and DR restore attestation. |

Final audited decision:

- `fe9a3821a1ea` may be described as public/runtime-smoke green for the checks
  actually executed above.
- It must not be described as unrestricted paid/customer go-live ready until
  the open external blockers are closed with fresh sanitized evidence.

## 2026-07-15 Post-Deploy b20aad7 Runtime Validation

Scope: deployment validation and evidence update for the current production
build. No runtime environment value, provider secret, business rule, database
migration, Billing/Auth flow or production data was changed.

Current deployed build:

- API container image: `b20aad728057ad2a35fb46219a2d12dd9a139ca2`.
- Frontend container image: `b20aad728057ad2a35fb46219a2d12dd9a139ca2`.
- Public `/api/version`: build `b20aad728057`, `environment=production`.

Validation executed:

```bash
npm run smoke:version
npm run smoke:public
npm run security:secrets
npm --prefix backend run test -- tests/sofia-whatsapp-diagnostics.test.ts tests/scripts.test.ts -- --maxWorkers=1
npm --prefix backend run test -- tests/billing-backend-enterprise.test.ts tests/woovi-node-gateway.test.ts tests/woovi-paid-smoke-script.test.ts -- --maxWorkers=1
npm --prefix backend run typecheck
```

Runtime validation executed inside the API container:

```bash
npm run production:check
npm run db:migration:status
npm run sofia:whatsapp:diagnostics
```

Results:

- `smoke:version`: OK, expected and public build both `b20aad728057`.
- `smoke:public`: OK, `21/21`, including public frontend, API
  health/live/ready/version, billing plans, auth-protected license status and
  allowed CORS origins.
- `security:secrets`: OK, no versioned secrets detected.
- Focused WhatsApp/Sofia tests: OK, 2 files and 31 tests passed.
- Backend typecheck: OK.
- `production:check`: OK, no issues. Warnings remain
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- `db:migration:status`: `pending=0`, `applied=23`, `total=23`.
- Sofia WhatsApp diagnostics: Meta configured/connected with route active and
  auto-reply enabled, but no fresh inbound/outbound evidence; Evolution
  configured with route active and auto-reply enabled, but state is `close` and
  operator action is `reconnect_or_scan_qr`.

Current blockers for unrestricted customer go-live:

- Evolution must be reconnected/paired until `connectionState=open`, then a
  fresh external customer message must prove inbound, Sofia native outbound and
  inbox update.
- If Meta is selected as the launch WhatsApp channel, a fresh provider-origin
  inbound/outbound proof is still required.
- Provider-side secret rotation and exact-scope attestation remain required
  before claiming unrestricted public security readiness.

## 2026-07-15 Frontend/E2E Public and Auth Route QA - 797a88a

Scope: frontend public/auth route QA, safe UI copy alignment and focused
frontend tests only. No backend, Auth core, Billing core, runtime env, provider
config, credentials, cookies, tokens or production data were changed or printed.

Production evidence collected against `https://dz23.com.br`:

- `/`: HTTP `200`, DZ23 landing content rendered, no critical console errors,
  no visible `/marketplace` navigation anchors. Starter CTA resolved to
  `/checkout?plan=starter&cycle=monthly`; Professional and Business CTAs
  resolved to monthly checkout. Enterprise was present but fail-closed with
  unavailable payment state when provider price was not active.
- `/auth/login`: HTTP `200`, login form rendered.
- `/auth/register`: HTTP `200`; Starter, Professional and Business cards route
  to checkout. No old `/marketplace` links and no Starter sales-contact flow
  were found.
- `/checkout?plan=starter&cycle=monthly`: HTTP `200`, automatic free Starter
  copy rendered with no payment/card requirement and no human-contact text.
- `/checkout?plan=professional&cycle=monthly`: HTTP `200`, paid checkout copy
  rendered with `Ir para pagamento`; the button was not submitted during QA.
- `/checkout?plan=business&cycle=monthly`: HTTP `200`, paid checkout copy
  rendered with `Ir para pagamento`; the button was not submitted during QA.
- `/checkout?plan=enterprise&cycle=monthly`: HTTP `200`, controlled page
  rendered without a payment CTA while Enterprise checkout remains unavailable.
- Unauthenticated protected route checks redirected to login:
  `/dashboard`, `/admin-master/overview`, `/modules` and legacy direct
  `/marketplace` all ended at `/auth/login?redirect=...`.

Authenticated QA blocker:

- No `E2E*` credential variables were present in the local runtime environment,
  so dashboard, Admin Master navigation/search, common-user non-admin-master
  enforcement and Sofia floating context after login were not exercised against
  production in this cycle.

Local frontend changes:

- Kept compatibility-only internal references untouched: the legacy
  `/admin/marketplace` mapping and `marketplace.view` permission name remain
  in the codebase and are not new public CTAs.

Validation:

```bash
npm run test -- src/lib/__tests__/navigation.test.ts src/components/sofia/SofiaFloatingButton.test.tsx src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/pages/admin/PlatformAdminPage.test.tsx
npm run typecheck
npm run build
```

## 2026-07-15 Infra/Sofia/WhatsApp Diagnostics Cycle - 797a88a

Scope: Infra/Sofia/WhatsApp diagnostics, safe diagnostic script hardening and
tracker update only. No Billing, Auth, frontend, runtime secret, provider env,
service restart or production data mutation was performed.

Runtime evidence:

- Production API and frontend containers are running image tag
  `797a88a66e5695a876e0e6fc5d708689c6bc6157`.
- Public API reports build `797a88a66e56`, `environment=production`.
- `/api/ready`: HTTP `200`, with database, Redis, storage and AI memory
  connected.
- `infra:diagnostics`: OK overall. Sofia Enterprise is enabled, native pipeline
  is available and `n8nCriticalPath=false`.
- Ollama is running and live: configured model `qwen2.5:0.5b`, tags check OK,
  model available and generation OK. Container model inventory also includes
  `llama3.2:3b`.
- Evolution API, Redis and Postgres containers are running; public
  `https://evolution.dz23.com.br` returns HTTP `200`.
- `cerebrosofia-app` is running.
- Uptime Kuma container is healthy, but `https://status.dz23.com.br` still
  redirects to `/setup-database`; public observability/status page is not
  operationally ready.

WhatsApp/Sofia channel state:

- Evolution `dz23-default` is configured, webhook lookup is configured/enabled,
  the expected native DZ23 webhook URL is configured, secret header presence is
  configured and required events are configured.
- Evolution route is found, active, company-scoped and `autoReplyEnabled=true`.
- Evolution instance state is `connecting`; current blocker is
  `EVOLUTION_QR_PAIRING_REQUIRED`. QR/pairing must be completed before
  expecting inbound/outbound WhatsApp traffic.
- Evolution has no inbound or outbound Sofia conversation evidence in the last
  120 minutes.
- Meta WhatsApp runtime is configured, Graph phone status check reports
  `CONNECTED`, webhook/signature validation is configured, route is active,
  company-scoped and `autoReplyEnabled=true`.
- Meta WhatsApp has no inbound or outbound Sofia conversation evidence in the
  last 120 minutes.

Safe diagnostic improvement:

- `backend/scripts/sofia-whatsapp-diagnostics.ts` now includes sanitized
  `qrPairingRequired` and `operatorAction` fields in Evolution instance status.
  This makes `connecting`, `close`, `open` and unknown states clearer for
  operators without printing QR contents, tokens, phone numbers or env values.
- Added regression coverage for `connecting` and `close` states, including
  secret-redaction assertions.

Next test path:

1. Scan the locally generated Evolution QR or complete pairing until
   `connectionState=open`.
2. Rerun:

```bash
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120
```

3. Send one real external customer WhatsApp text to the selected launch channel
   (Evolution or Meta), privately capture the provider message id and run the
   exact-message smoke/evidence command. Acceptance remains inbound `received`,
   Sofia outbound `answered`/`sent`/`delivered`, workspace inbox update and no
   blocking delivery failure for the exact provider message id.

Validation:

```bash
npm --prefix backend run test -- tests/sofia-whatsapp-diagnostics.test.ts tests/scripts.test.ts -- --maxWorkers=1
npm --prefix backend run typecheck
```

Result:

- Focused tests: OK, 2 files and 31 tests passed.
- Typecheck: OK.
- Blockers: Evolution QR/pairing still required; Meta still needs fresh real
  inbound/outbound proof if selected as launch channel; Uptime Kuma status page
  remains in setup.

## 2026-07-15 Post-Deploy 797a88a QA/Security/Docs Audit

Scope: documentation, QA and security status audit only. No business code,
runtime env value, provider configuration, secret, Billing/Auth/Sofia runtime
path or production data was changed.

Current production context:

- Production is reported by the operator as deployed at commit `797a88a`.
- `production:check` is reported OK with warnings for Enterprise checkout env
  and secret rotation attestation.
- Previous sections for `f68a874`, `024fd69e08ec`,
  `01b2c57b35da6d0a3578bb72c2303d8c319ed212` and older builds remain
  historical evidence only until their commands are rerun against `797a88a`.

Readiness decision:

- The current state may be described as controlled operational readiness only
  for checks actually rerun against `797a88a`.
- It must not be described as unrestricted public/customer go-live while
  Enterprise checkout env and secret rotation attestation warnings remain
  open.
- Script audit found the validation model still fail-closed:
  `scripts/go-live-preflight.mjs` separates public/static gates from private
  operator gates, and `scripts/go-live-validate.mjs` requires explicit final
  evidence inputs, rejects broad `SECRET_ROTATION_ATTESTED_SCOPES=all`, and
  does not print secret values.

Blockers still open for unrestricted public go-live:

- Enterprise checkout env/price or explicit manual/custom Enterprise launch
  decision.
- Real provider-side secret rotation, old-value revocation and exact-scope
  attestation.
- Fresh WhatsApp provider-origin proof for the selected launch provider,
  including Evolution `open` state if Evolution is selected.
- Credential-gated or skipped E2E coverage, which remains non-evidence until
  rerun with approved operator inputs.
- DR persistent volume/object restore proof and alert/observability ownership
  evidence for unrestricted enterprise claims.

## 2026-07-15 Post-Deploy f68a874 QA/Security/Docs Audit

Scope: documentation-only audit of the post-deploy evidence documents. No code,
runtime env, provider configuration, secret, Billing/Auth/Sofia runtime path or
production data was changed.

Findings:

- `docs/INFRA-DEPLOY-OBSERVABILITY-AUDIT-2026-07-15.md` captured runtime
  evidence for image/build `01b2c57b35da6d0a3578bb72c2303d8c319ed212`, while
  production is now reported as deployed at commit `f68a874`. That infra audit
  remains useful for blocker classification, but it is historical until rerun
  against `f68a874`.
- Evolution status was inconsistent by wording across docs: older checklist
  entries said `connecting`, while the infra audit said `close`. The corrected
  blocker language is provider-state neutral: Evolution is not `open`, so it
  cannot be treated as an open launch WhatsApp channel until a fresh diagnostic
  reports `open`.
- The docs correctly distinguish controlled runtime operation from
  unrestricted paid/customer go-live: controlled operation may proceed only for
  executed evidence, while unrestricted signoff still requires external proof.
- No secrets, raw env values, bearer tokens, payment URLs, Pix QR/copia-e-cola,
  raw webhook payloads, phone numbers or customer identifiers were added.

Blockers still open:

- Real provider-side secret rotation plus exact-scope attestation.
- WhatsApp provider proof: Evolution must be `open` or Meta must have a fresh
  provider-origin exact-message proof, depending on launch channel.
- E2E skipped coverage, DR persistent-volume/object restore proof and public
  observability ownership.

## 2026-07-15 Frontend/UX Route and CTA QA

Scope: frontend navigation, Admin Master shell search, Sofia contextual helper,
focused frontend tests and rendered public QA only. No Backend/Auth/Billing
core, Sofia runtime, database migration, provider config or production data was
changed.

Findings:

- Admin Master shell had a visible search input that did not filter navigation
  or show an empty result state.

Fix:

- Renamed the Super Admin item to `Integrações Admin` with id
  `admin-integrations`, keeping the real `/admin-master/integrations` route.
- Added working filtering and an explicit empty state to the Admin Master shell
  search.

Validation:

```bash
npm run test -- src/lib/__tests__/navigation.test.ts src/components/sofia/SofiaFloatingButton.test.tsx
npm run typecheck
npm run lint
npm run build
```

Rendered QA:

- Browser plugin path was attempted first but failed during runtime bootstrap
  with `Cannot redefine property: process`; Playwright fallback used installed
  Microsoft Edge without downloading browsers.
- `http://localhost:5173/` rendered meaningful public landing content, had
  `Criar Starter grátis` pointing to `/checkout?plan=starter&cycle=monthly`,
  had zero forbidden sales-contact CTA links, and produced no console issues.
- Clicking `Criar Starter grátis` reached `/checkout?plan=starter&cycle=monthly`
  and rendered the free Starter copy (`sem pagamento e sem cartão`).
- `/modules` without credentials redirected safely to
  `/auth/login?redirect=%2Fmodules`.

Remaining risks:

- Authenticated Admin Master filtering was covered by code/test/build but not
  visually exercised with a real platform-owner browser session in this shell.
- A local run on `http://127.0.0.1:5173` hit production API CORS for
  `/api/billing/plans`; `http://localhost:5173` was clean and matches the
  allowed local origin documented in prior smoke evidence.

## 2026-07-15 Final Go-Live QA/Security/Docs Audit

Scope: documentation-only final audit consolidation. No runtime server,
environment value, provider configuration, secret, Billing/Auth/Sofia runtime
code or production data was changed.

Audit source:

- Added `docs/FINAL-GO-LIVE-AUDIT-2026-07-15.md` as the compact final
  QA/security/docs blocker view.
- Audited `docs/FINALIZATION-TRACKER.md`, `docs/GO-LIVE-CHECKLIST.md` and the
  available `DZ23_VALIDATION_2026-07-09.md`.
- `DZ23_VALIDATION_2026-07-08.md` was requested for review but is not present
  in this checkout.

Current blockers consolidated:

- Secret rotation attestation remains open. Do not set
  `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` without
  real provider-side rotation, runtime update, restart/redeploy and old-value
  revocation evidence.
- Evolution WhatsApp remains blocked as a launch channel while the selected
  instance is `connecting` instead of `open`; QR/pairing plus exact-message
  Sofia proof are still required.
- Meta WhatsApp still needs fresh provider-origin exact-message proof if Meta
  is selected as a launch channel.
- E2E skipped cases remain non-evidence and must be rerun only with explicit
  operator credentials/flags.
- Full DR and enterprise-ready observability claims remain blocked until
  persistent volume/object restore proof and alert ownership are recorded.

OpenAPI/runbook/manual status:

- Current checkout OpenAPI artifacts exist:
  `backend/docs/openapi/dz23-api-1.0.openapi.json` with 124 backend paths and
  `backend/docs/openapi/dz23-frontend-api.openapi.json` with 10 frontend
  contract paths.
- `backend/docs/openapi-generation.md`, `backend/docs/technical-manual.md`,
  `backend/docs/client-manual.md` and the main production runbooks exist.
- Historical `DZ23_VALIDATION_2026-07-09.md` still mentions OpenAPI
  `pathCount=114`; treat it as stale historical evidence, not final current
  signoff.

No script patch was applied in this audit: the relevant smoke scripts already
fail closed when required operator envs are missing, and the remaining blockers
are external evidence gates rather than a low-risk script defect.

## 2026-07-15 Current Go-Live Situation - build 024fd69e08ec

Scope: documentation-only consolidation of the current go-live situation. No
product code, runtime server, environment value, provider configuration or
secret was changed or printed.

Observed evidence:

- Current public build under review: `024fd69e08ec`.
- Public smoke: OK, `21/21`.
- Production browser E2E: OK for the executed coverage, `4 passed` and
  `4 skipped`. The skipped cases remain intentionally gated and must not be
  counted as executed evidence.
- Runtime API container `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Evolution runtime state: configured but `connecting`, not `open`.

Diagnosis:

- The release line can be described as controlled runtime green for the public
  surface covered by the current smoke evidence.
- The release line must not be described as unrestricted paid/customer go-live
  ready while external/provider gates remain open.
- Enterprise self-service remains manual/custom or blocked until approved real
  Woovi Enterprise monthly and/or yearly price envs are configured.
- Secret rotation remains open until provider-side rotation, old-value
  revocation and private operator attestation exist.
- WhatsApp/Evolution must not be promised as a live launch channel until the
  instance is `open` and a fresh external customer-origin message is validated
  by exact provider message id.

Required next evidence before unrestricted public signoff:

- Rerun public/version smoke against the intended build after any deploy.
- Close `production:check` warnings with real Enterprise price configuration
  or an explicit manual Enterprise launch decision, and real secret-rotation
  attestation.
- Reopen/pair Evolution, then run exact-message Sofia/WhatsApp evidence for
  the selected provider.
- Keep all evidence sanitized: no secrets, raw env values, tokens, cookies,
  payment URLs, QR codes, raw provider payloads, phone numbers or customer
  identifiers in docs.

## 2026-07-15 Sofia WhatsApp Native-First Runtime Hardening

Scope: runtime Sofia/WhatsApp only; no Billing/Auth/Frontend changes and no
production server mutation.

- Hardened the legacy Meta WhatsApp inbound pipeline so Sofia native is the
  primary dispatch path and n8n is only an optional fallback when native
  outbound is not configured or fails in a controlled way.
- Terminal native skips, including duplicate message detection, now remain
  terminal and do not fall through to n8n.
- Hardened `sofia:whatsapp:diagnostics` for Evolution `connecting`: the output
  now reports `EVOLUTION_QR_PAIRING_REQUIRED` with a QR/pairing operational
  blocker and a next check to pair/reopen until `connectionState=open`.
- No secrets, bearer values, raw WhatsApp payloads, message text or provider
  tokens were added to docs or tests.

Validation target:

```bash
npm --prefix backend run test -- tests/meta-whatsapp-cloud-api.test.ts tests/sofia-whatsapp-diagnostics.test.ts tests/sofia-whatsapp-smoke.test.ts tests/sofia-channel-gateway.test.ts -- --maxWorkers=1
```

## 2026-07-15 WhatsApp Evolution/Meta Diagnostics Hardening

Scope: backend Sofia/WhatsApp diagnostics script, focused backend tests and
Sofia readiness docs only. No Billing, Auth, frontend, production env value,
secret or n8n critical-path dependency was changed.

Problem:

- Operators needed a safe way to answer whether WhatsApp messages were missing
  because the provider was not configured, Evolution was not open, webhook was
  wrong, route was missing, inbound did not arrive or Sofia outbound did not
  happen.
- The existing smoke remains release-grade evidence, but it is heavier than a
  first diagnostic and did not directly check Evolution webhook lookup from the
  script.

Evidence:

- `backend/scripts/sofia-whatsapp-diagnostics.ts` now reports only sanitized
  status fields per provider: provider configured, instance/phone status,
  webhook configured, route status, last inbound and last outbound.
- Evolution live checks read `/instance/connectionState/<instance>` and
  `/webhook/find/<instance>` with short timeouts, then compare only expected
  native callback, secret-header presence and required events.
- Meta live checks classify env readiness and, when enabled, Graph phone
  status without printing token, phone payload or raw Graph errors.
- Unit fixtures cover Evolution connection parsing, webhook parsing and
  placeholder/env readiness without exposing secret-shaped values.

Correction:

- Refactored the diagnostics script into import-safe functions plus CLI entry,
  so parsing can be unit-tested without opening Postgres or calling providers.
- Kept database access read-only against `channel_routing` and
  `sofia_conversation_log`; the command does not create production mocks and
  does not require n8n.
- Documented production commands and gates in `docs/SOFIA-NATIVE-READINESS.md`.

Operational commands:

```bash
npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120
npm run sofia:whatsapp:diagnostics -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --since-minutes 120
```

Validation:

```bash
npm --prefix backend run test -- tests/sofia-whatsapp-diagnostics.test.ts tests/whatsapp-runtime-status.test.ts tests/whatsapp-evolution-connection.test.ts tests/sofia-whatsapp-smoke.test.ts -- --maxWorkers=1
npm --prefix backend run typecheck
```

Result:

- Focused tests: OK, 4 files and 22 tests passed.
- Typecheck: OK.
- Remaining go-live gate: send real external customer messages and close the
  smoke with exact provider message ids for Evolution and Meta.

## 2026-07-15 CORS Domain and Preflight Final Audit

Scope: backend CORS parser/security plugin, API foundation tests and this
tracker only. No Auth, Billing, Sofia, runtime env value, production secret,
database, frontend or deployment configuration was changed.

Problem:

- The backend reads CORS from `CORS_ORIGIN`, and also expands explicit trusted
  origins from `APP_PUBLIC_URL`, `BILLING_RETURN_URL_ORIGINS` and canonical
  DZ23 app/marketing hosts when `APP_PUBLIC_URL` is under `dz23.com.br`.
- Before this audit, `CORS_ORIGIN='*'` resolved to allow-all while the CORS
  plugin is configured with credentials enabled. That could produce an unsafe
  wildcard CORS posture if a production env was misconfigured.

Evidence:

- `backend/api/src/config/env.ts` defines the backend CORS env as
  `CORS_ORIGIN`, defaulting to local Vite development.
- `backend/api/src/plugins/security.ts` registers `@fastify/cors` with
  `credentials: true`, supported REST methods and explicit origin resolution.
- Focused tests now cover exact allowed preflight origins:
  `https://dz23.com.br`, `https://www.dz23.com.br`,
  `https://app.dz23.com.br`,
  `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`,
  `http://localhost:8080` and `http://localhost:5173`.
- Unknown origin `https://evil.example` receives no
  `Access-Control-Allow-Origin`; wildcard configuration no longer emits
  `Access-Control-Allow-Origin: *`.

Correction:

- Hardened CORS origin parsing to accept only concrete HTTP(S) origins, reject
  wildcard tokens/patterns, reject credentials/path/query/hash-bearing entries
  for `CORS_ORIGIN`, normalize accepted origins and fail closed when no trusted
  origin remains.
- Preserved explicit DZ23 canonical origins derived from `APP_PUBLIC_URL` so a
  wildcard typo does not open the API broadly.

Safe production curl template:

```bash
for origin in \
  "https://dz23.com.br" \
  "https://www.dz23.com.br" \
  "https://app.dz23.com.br" \
  "https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app" \
  "http://localhost:8080" \
  "http://localhost:5173" \
  "https://evil.example"; do
  curl -sS -o /dev/null -D - \
    -X OPTIONS "https://api.dz23.com.br/api/auth/login" \
    -H "Origin: ${origin}" \
    -H "Access-Control-Request-Method: POST" \
    -H "Access-Control-Request-Headers: content-type,authorization,x-tenant-id,x-request-id,idempotency-key" \
  | grep -Ei '^(HTTP/|access-control-allow-origin|access-control-allow-credentials|access-control-allow-methods|access-control-allow-headers|vary:)'
done
```

Validation:

```bash
npm --prefix backend run test -- tests/app.test.ts tests/config.test.ts tests/config-env.test.ts -- --maxWorkers=1
npm --prefix backend run typecheck
```

Result:

- Focused tests: OK, 3 files and 25 tests passed.
- Typecheck: OK.
- Blockers: none in source. Runtime still requires the deployed environment to
  keep `CORS_ORIGIN` as an explicit comma-separated allowlist, not wildcard.

## 2026-07-15 Ollama/Sofia Runtime Production Readiness

Scope: Sofia LLM provider routing, Ollama diagnostics, production check tests
and Sofia readiness docs only. No Billing, Auth, frontend, server install,
runtime env or deployed provider configuration was changed.

Problem:

- Ollama was preferred in `auto` mode, but the local provider and diagnostics
  still had an operational fallback model in code.
- The live diagnostic checked `/api/tags` availability but did not prove that
  the configured model was present without exposing the tag payload.
- The production contract needed to be explicit: `SOFIA_LLM_PROVIDER=ollama`
  fails closed when URL/model is missing; `auto` may fallback to configured
  premium providers if an earlier provider fails.

Change:

- Ollama now requires `OLLAMA_URL` plus `OLLAMA_MODEL` or `SOFIA_LLM_MODEL`;
  there is no Ollama model hardcode in the provider path.
- `SOFIA_LLM_PROVIDER=auto` builds an ordered provider chain:
  Ollama, OpenAI, OpenRouter, Groq, DeepSeek, Mistral, Anthropic, Google.
  Explicit providers remain single-provider and do not fallback to premium.
- `infra:diagnostics` calls `OLLAMA_URL/api/tags`, verifies the configured
  model, then runs chat only when the model is available. Output is sanitized:
  booleans/status codes only, no tag list, digest, request payload, response
  body, token or secret values.
- `production:check` now blocks explicit Ollama when URL or model is missing.

Impact:

- Sofia can use the existing `ollama-dz23:11434` runtime as default in
  production without hiding a missing model behind code defaults.
- Premium providers remain supported and usable as configured fallback in
  `auto`, preserving the paid-provider safety net.

Blockers:

- To make Ollama the production default, Coolify/API env must set
  `SOFIA_LLM_PROVIDER=auto` or `ollama`, `OLLAMA_URL`, and `OLLAMA_MODEL` or
  `SOFIA_LLM_MODEL`; `/api/tags` must show that exact model.
- Real provider-message Sofia proof remains separate: inbound, Sofia answer,
  outbound delivery and inbox update for the same message id.

## 2026-07-15 Auth/Checkout Production Smoke Hardening

Scope: authenticated smoke design, executable script and QA docs only. No
backend runtime, frontend runtime, database migration, provider config, secret
or deployed environment was changed.

Problem:

- Existing authenticated evidence was split between browser E2E and broader
  backend smoke paths. The broad production smoke can skip auth when
  credentials are absent, which is useful for public checks but too weak for a
  final authenticated login/billing/license/logout proof.
- Billing checkout smoke must not expose passwords, bearer tokens, cookies,
  checkout ids or payment URLs, and it must not accidentally create a checkout
  without explicit operator intent.

Evidence:

- `scripts/e2e-authenticated-users.mjs` fails when browser password sources are
  missing and sanitizes its config, but validates through Playwright UI.
- `backend/scripts/production-smoke-test.ts` already supports login, `/me`,
  sessions, license, optional checkout, refresh, logout and post-logout `/me`,
  but skips auth completely when no auth envs are present.
- `backend/scripts/smoke-license.ts` proves the same backend surface with a
  generated temporary platform owner, but it depends on runtime database access
  and is not an operator-credential production API smoke.

Root cause:

- There was no focused API-only production smoke that requires operator
  credentials, requires an explicit Professional monthly checkout confirmation,
  validates the requested auth/license/billing sequence and emits only
  sanitized evidence.

Change:

- Added `scripts/authenticated-production-smoke.mjs`.
- The script fails closed before network calls unless all required envs are
  present:
  `AUTH_SMOKE_EMAIL`, `AUTH_SMOKE_PASSWORD_FILE` or `AUTH_SMOKE_PASSWORD`, and
  `AUTH_SMOKE_CHECKOUT_CONFIRM=professional-monthly`.
- Optional scoping envs are `AUTH_SMOKE_TENANT_SLUG` and
  `AUTH_SMOKE_COMPANY_SLUG`; URL envs are `AUTH_SMOKE_API_BASE_URL` and
  `AUTH_SMOKE_APP_BASE_URL`.
- The smoke validates, in order: login, `/api/auth/me`,
  `/api/auth/sessions`, `/api/license/status`, `/api/billing/plans`,
  authenticated Professional monthly checkout session, refresh, logout and
  `/api/auth/me` returning `401` after logout.
- Output is JSON with sanitized evidence only: masked e-mail, status codes,
  token-presence booleans, plan/checkout availability, redirect host and
  controlled failure codes. It does not print passwords, tokens, cookies,
  checkout ids or payment URLs.
- Updated `docs/QA-SMOKE-MATRIX.md` with the new Auth API session flow and
  private-shell execution command.

Impact:

- Operators now have a narrow, repeatable authenticated production smoke that
  complements browser E2E and public smoke without modifying runtime code.
- The checkout creation remains intentional because the script requires the
  exact confirmation value before it logs in or calls the checkout endpoint.

Risks:

- A successful run creates a real provider checkout session for Professional
  monthly, but it does not pay it and does not print the payment URL.
- The smoke requires an account with `billing:manage` permission for the chosen
  tenant/company; lower-privilege users should fail at checkout with a
  controlled authorization error.
- Real paid webhook/provisioning proof remains outside this script and must
  still be captured through the Woovi/provider evidence flow.

Validation:

```bash
node --check scripts/authenticated-production-smoke.mjs
node scripts/authenticated-production-smoke.mjs
```

Result: `node --check` OK. Missing-env execution returned controlled non-zero
JSON with `AUTH_SMOKE_REQUIRED_ENV_MISSING`, no checks executed and no network
login attempt.

## 2026-07-15 Sofia WhatsApp/Evolution Native Inbound Reliability

Scope: WhatsApp/Sofia reliability audit and contract tests only. No Billing,
Auth, frontend, runtime env, secrets or provider payloads were changed.

Findings:

- Meta inbound currently normalizes the signed webhook payload, resolves
  `channel_routing` by phone/channel key and schedules `SofiaChannelGateway`.
  The active handler does not dispatch to n8n.
- Evolution inbound normalizes `MESSAGES_UPSERT`, ignores `fromMe` and
  non-message events, resolves the same channel route contract and schedules
  the same native `SofiaChannelGateway`.
- Meta and Evolution outbound share the same native Sofia brain/gateway; the
  channel-specific split is limited to provider adapters.
- Provider send failures return controlled reason codes and are recorded
  through `recordDeliveryFailure` instead of being silently treated as success.

Change:

- Added `backend/tests/sofia-whatsapp-smoke.test.ts` to simulate text inbound
  for both `meta_whatsapp` and `evolution` through the same native gateway,
  assert outbound reply/log behavior without any n8n call, and assert
  controlled provider-failure logging for Meta and Evolution.
- Updated `docs/SOFIA-NATIVE-READINESS.md` to include the new smoke test in the
  text, audit/log and WhatsApp outbound evidence map.

Validation:

```bash
npm --prefix backend run test -- tests/meta-whatsapp-cloud-api.test.ts tests/sofia-whatsapp-smoke.test.ts tests/sofia-llm-provider-routing.test.ts -- --maxWorkers=1
```

Result: OK, 3 files and 30 tests passed.

Remaining blockers:

- Evolution production proof still requires `dz23-default` to be paired/open,
  then a fresh external individual customer message with exact provider
  message id.
- Meta production proof still requires one fresh signed external customer
  message to the configured Meta number and exact-message smoke evidence.
- Production acceptance remains inbound `received`, Sofia outbound `answered`,
  workspace inbox update and no blocking `delivery_failed` for the same
  provider message id.

## 2026-07-15 Deployment Readiness Order Hardening - 3980fa8+

Scope: deploy/readiness docs and go-live validation script messaging only. No
real deploy, no server access, no runtime Auth/Billing/Sofia code change and no
secret value inspection.

Findings:

- Migration `20260715010000_pos_outbox_effect_keys.sql` adds
  `pos_sale_integration_outbox.effect_key` and the indexes needed by POS outbox
  effect-key behavior.
- Existing go-live docs required `db:migration:status`, but the release order
  did not make `db:migration:run` an explicit post-deploy/pre-smoke gate for
  `3980fa8+`.
- Risk: a `3980fa8+` API or worker path could depend on `effect_key` before
  the production database has the column/indexes, creating runtime failures or
  duplicate/out-of-order outbox processing.

Change:

- Added `docs/deploy-3980fa8-readiness-runbook.md` with the canonical order:
  deploy API/frontend, run `db:migration:status`, run `db:migration:run`, run
  final `db:migration:status`, then runtime checks and smoke.
- Updated `docs/GO-LIVE-CHECKLIST.md` so `3980fa8+` uses the new runbook and
  blocks `effect_key` dependent traffic until the final migration status is
  clean.
- Updated `scripts/go-live-preflight.mjs` to print the private runtime
  migration order gate, including `db:migration:run` and the
  `pos_sale_integration_outbox.effect_key` dependency.

Required release order:

1. Deploy the approved `3980fa8+` API/frontend build through the operator
   platform flow.
2. In the deployed API container, run `npm run db:migration:status`.
3. In the deployed API container, run `npm run db:migration:run`.
4. In the deployed API container, rerun `npm run db:migration:status` and
   require zero pending migrations including
   `20260715010000_pos_outbox_effect_keys`.
5. Run `production:check`, diagnostics, runtime security inventory and rotation
   plan.
6. Run public/version/TLS smoke and only then launch traffic or claims that
   depend on `effect_key`.

Validation:

- `node --check scripts/go-live-preflight.mjs`: OK.
- `npm run test -- backend/tests/scripts.test.ts`: not runnable from the root
  package because root Vitest includes only `src/**/*.{test,spec}.{ts,tsx}`.
- `npm --prefix backend run test -- tests/scripts.test.ts`: OK, 1 file and
  25 tests passed.

## 2026-07-15 Dead Code/TODO/Debug/Mocks Audit

Scope: static audit of `src` and `backend/api/src` for
`TODO|FIXME|console.log|mock|fake|placeholder`. Runtime change limited to one
frontend diagnostic log call; no Billing, Auth, Sofia, database, migrations,
provider adapters, test mocks or dev/test fallbacks were removed.

Findings:

- `TODO` / `FIXME`: no matches in `src` or `backend/api/src`.
- `console.log`: four backend database seed/migration runner files use
  `console.log(JSON.stringify(...))` as intentional CLI output; kept.
- Frontend debug logging: `src/lib/contracts/index.ts` had a direct
  dev-only `console.warn` on soft contract parse failures; replaced with the
  existing centralized logger (`logWarn`) to preserve diagnostics without
  leaving an ad hoc console call in shared runtime code.
- `mock` / `fake` / `placeholder`: remaining matches are expected categories:
  UI input placeholders, typed status/provider values, explicit local/mock mode
  gates, test mocks, dev/demo data modules, and validation guards rejecting
  placeholder/fake values. No low-risk production-dead mock removal was proven.

Blocked / kept intentionally:

- `src/features/platform-admin/mock-data.ts`,
  `src/features/platform-admin/PlatformAdminRepository.ts`, `src/mocks/*`,
  `src/hooks/useMe.ts`, `src/config/runtime.ts`, provider/local storage mock
  references and `backend/api/src/config/env.ts` remain because they are tied
  to explicit dev/test/local fallback or fail-closed configuration paths.
- Backend CLI `console.log` calls remain because removing them would break the
  operator-facing JSON output contract for migration/seed commands.

Validation:

```bash
npm run lint
npm run typecheck
```

## 2026-07-15 Go-Live Validation Script Gap Closure

Scope: scripts, script tests and go-live docs only. No runtime/deploy action,
no secret value inspection and no provider event fabrication.

Change:

- `go-live:validate` now requires exact sanitized proof inputs for the current
  blockers before running the final gate: `CHECKOUT_SESSION_ID`,
  `WHATSAPP_MESSAGE_ID`, `WHATSAPP_PROVIDER`, explicit Enterprise checkout
  mode and DR restore rehearsal attestation.
- The final rotation gate rejects broad `SECRET_ROTATION_ATTESTED_SCOPES=all`
  and requires explicit scopes from `security:rotation-plan`.
- Enterprise self-service now fails closed unless `/api/billing/plans` exposes
  approved Woovi Enterprise monthly or yearly checkout config. Manual/custom
  Enterprise remains an explicit launch mode, not a fake self-service pass.
- `ops:evidence` now includes a sanitized DR restore rehearsal attestation
  check for database, MinIO, Qdrant, Ollama, n8n and Coolify evidence scopes.
- Public safe smoke now reports Enterprise as `self-service` only when an
  approved cycle is exposed; otherwise it stays `manual-or-unconfigured`.

Validation:

```bash
cd backend
npx vitest run tests/scripts.test.ts --maxWorkers=1
```

## 2026-07-15 Public Route/CTA Audit

Scope: frontend public router, landing CTAs, public self-service smoke and QA
docs only. No backend, payment provider, Auth, Sofia, database, secret or
business-rule behavior was changed.

Findings:

- Public acquisition already has real self-service routes for Starter and paid
  checkout, but the landing contact block still exposed demonstration/plan
  inquiry CTAs that could divert users from the online checkout path.
- `/pricing/checkout` existed, but direct public pricing aliases were missing;
  a direct `/pricing` visit could fall through instead of landing on the public
  pricing section.
- Pending protected routes remain behind `ProtectedRoute` and controlled
  backend-pending states; no backend route was opened.

Change:

- Added public `/pricing` and `/precos` aliases that redirect to `/#precos`.
- Replaced the public demonstration CTA with the Professional checkout route
  and replaced the plan-inquiry mailto card with an in-page pricing link.
- Hardened the public E2E smoke to reject legacy sales/demo acquisition copy
  and to verify the `/pricing` alias.

Validation:

- `npm run test -- src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/components/billing/PlanCard.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts`:
  OK, 5 files and 25 tests.
- `npm run typecheck`: OK.
- `npx playwright test e2e/smoke.spec.ts --project=chromium --reporter=list --grep "public self-service"`:
  not completed locally. Playwright's configured web server timed out after
  120s; when Vite was started manually on `localhost:8080`, HTTP requests to
  both `localhost` and `127.0.0.1` returned `ERR_EMPTY_RESPONSE` / request-send
  errors before the test could exercise the route assertions.

## 2026-07-15 Starter Self-Service End-to-End Hardening

Scope: audited public pricing/register/checkout/onboarding contracts for the
free Starter plan. No backend billing core, provider env, Stripe, Woovi, secret
or payment-provider behavior was changed.

Findings:

- Public pricing and authenticated plan CTAs route Starter to
  `/checkout?plan=starter&cycle=monthly`; they do not route Starter to a sales
  contact flow.
- The register page uses the existing checkout availability helper, where
  Starter remains `available` even if `/api/billing/plans` is loading or fails.
- Checkout submits Starter through the existing frontend repository method
  `createStarterSignup`, mapped to `POST /api/billing/starter/signup`.
- Backend schemas separate free and paid paths: `POST /api/billing/starter/signup`
  accepts only owner/company data, while `POST /api/billing/checkout/public-session`
  accepts only `professional`, `business` and `enterprise`.
- First access is completed through the existing public
  `POST /api/onboarding/complete` contract with the setup token and password.
- Static scan of the Starter/pricing/register/checkout surfaces found no active
  Starter CTA for `Ativar com vendas`, `Falar com vendas`, `falar com vendedor`
  or `contato comercial`.

Change:

- Added a focused register-page regression proving that Starter stays clickable
  and routes to `/checkout?plan=starter&cycle=monthly` even when paid checkout
  availability cannot be loaded from the plans API.

Validation:

- `npm run test -- src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/components/billing/PlanCard.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts`:
  OK, 6 files and 32 tests.
- `npm --prefix backend run test -- tests/billing-backend-enterprise.test.ts -t "Starter|first access|starter signup"`:
  OK, 1 file, 4 matching tests passed and 42 skipped by filter.

## 2026-07-15 Platform Admin Frontend Fallback Hardening

Scope: frontend Admin Master repository only. No backend, Billing, Auth, Sofia,
infra, runtime env or secret-bearing state was changed.

Findings:

- `LocalPlatformAdminRepository` remains explicit development-only fixture mode,
  reachable only when `VITE_PLATFORM_ADMIN_MODE=local` and `import.meta.env.DEV`
  are both true.
- `RestPlatformAdminRepository` previously kept empty-object/empty-array
  fallback values for API reads and mutation acknowledgements. That could hide
  unavailable `/api/platform/*` contracts in local/dev API mode and made the
  production fail-closed intent harder to prove.

Change:

- Removed REST fallback values and REST catch/return behavior. The REST
  repository now propagates API errors and throws `PLATFORM_ADMIN_EMPTY_RESPONSE`
  for empty backend envelopes instead of fabricating read data or mutation
  success.
- Mock fixtures remain isolated to the local dev repository and are not used as
  a silent fallback by the REST repository.

Validation:

- Focused repository tests cover canonical envelope unwrapping, explicit local
  fallback permission, empty-response fail-closed behavior, API failure
  propagation, and mutation empty-response rejection.

## 2026-07-15 Sofia Evolution Runtime Audit - 039a92c

Scope: verify whether the `EVOLUTION_NOT_OPEN` blocker is caused by API env,
`channel_routing` mismatch or the Evolution instance session itself after API
deploy `039a92c27130f5721b084fe784e4c1d016befffb`.

Findings:

- API runtime Evolution envs are present without printing values:
  `EVOLUTION_URL` configured, `EVOLUTION_API_KEY` configured and
  `EVOLUTION_INSTANCE_DEFAULT` configured.
- `EVOLUTION_API_URL` alias is not set, but this is not a blocker because
  `EVOLUTION_URL` is set and used by the backend.
- API runtime expects instance `dz23-default` and `channel_routing` has the
  matching active, company-scoped, auto-reply-enabled Evolution route.
- Evolution API `/instance/connectionState/dz23-default` returned HTTP 200 with
  state `close`.
- Evolution API `/instance/fetchInstances` listed the same `dz23-default`
  instance with state `close`.
- Evolution webhook lookup for `dz23-default` returned enabled/configured with
  events including `MESSAGES_UPSERT`, `MESSAGES_UPDATE`, `CONNECTION_UPDATE`
  and `QRCODE_UPDATED`.
- `sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default
--since-minutes 120` returned route OK but no provider inbound, no Sofia
  outbound and no WhatsApp inbox thread in the inspected window.

Conclusion:

- No backend/env/route mismatch was found. The blocker is the Evolution
  WhatsApp session state: `dz23-default` is configured correctly but not open.
- Do not mark Evolution/Sofia real-client proof complete until the instance is
  paired/open and a fresh external individual customer message is observed.

Next proof:

1. Pair/reopen Evolution `dz23-default` until `/instance/connectionState` reports
   `open`.
2. Send a fresh external individual WhatsApp text such as `Oi Sofia` to the
   number connected to that Evolution instance. Do not send from the paired
   device itself.
3. Capture the provider message id privately and run:

```bash
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
```

Acceptance: route OK, provider inbound `received`, Sofia outbound `answered`,
WhatsApp inbox updated and no blocking delivery failure for the exact provider
message id.

## 2026-07-15 Sofia WhatsApp Runtime Audit - 5673913

Scope: verify production runtime after deploy
`5673913606d7106d34094e3d1d9b811d7142965f` for Sofia Native, Meta WhatsApp
and Evolution without exposing tokens, phone numbers, raw message bodies or
provider payloads.

Findings:

- API container is running the expected image tag for commit `5673913`.
- `infra:diagnostics`: OK overall; Sofia Enterprise enabled, native pipeline
  available, `n8nCriticalPath=false`, Ollama configured and live on
  `qwen2.5:0.5b`.
- Evolution runtime is configured but not connected: connection state reported
  `close`, warning `EVOLUTION_NOT_OPEN`. This blocks a fresh real Evolution
  customer-message proof until the instance is paired/open again.
- `channel_routing` has active, company-scoped, auto-reply-enabled routes for:
  - `provider='evolution'`, channel key masked as `dz23-d...ault`.
  - `provider='meta_whatsapp'`, channel key masked as `116791...2128`.
- Last 30 minutes after deploy: no Meta/Evolution rows in
  `sofia_conversation_log`, no Sofia human queue rows and no WhatsApp inbox
  updates. `go-live:evidence -- --since-minutes 30` also showed no WhatsApp
  inbound, outbound or inbox evidence.
- Last 24 hours contain historical WhatsApp/Sofia evidence, including Evolution
  and Meta inbound/outbound rows, but these are not fresh post-deploy customer
  proof for this cycle. Recent latest rows include synthetic `codex-*` entries
  and earlier pre-deploy activity, so they must not be used as final real-client
  proof.
- API logs in the inspected post-deploy window show `/api/whatsapp` panel
  traffic only; no Meta/Evolution webhook intake was observed.

Blockers:

- Evolution: reopen/pair `dz23-default` until Evolution reports state `open`,
  then send one fresh external individual customer WhatsApp text to the
  Evolution-connected number.
- Meta: send one fresh external customer WhatsApp text to the official Meta
  number and confirm provider webhook delivery. If no inbound appears, inspect
  Meta app subscription, phone status/name/code verification and webhook
  delivery in the Meta panel.

Expected proof command after the external message:

```bash
npm run sofia:whatsapp:smoke -- --provider evolution --channel-key dz23-default --message-id <provider-message-id> --since-minutes 120
```

or, for Meta:

```bash
npm run sofia:whatsapp:smoke -- --provider meta_whatsapp --channel-key <meta-phone-number-id> --message-id <provider-message-id> --since-minutes 120
```

Acceptance remains: route OK, provider inbound `received`, Sofia outbound
`answered`, WhatsApp inbox update and no blocking delivery failure for the exact
provider message id.

## 2026-07-15 Sofia Evolution Manual Review Fix

Scope: close the root cause for real Evolution inbound text reaching the native
backend, syncing the WhatsApp inbox, but not receiving an automatic Sofia
reply because the decision went to human review.

Findings:

- Runtime evidence for Evolution showed route OK, inbound OK and inbox OK; the
  latest real individual message was not a provider delivery failure. It was
  queued for human review with no outbound `answered`.
- Code audit found the handoff gate in `SofiaEnterpriseService`: text messages
  classified as `unknown` with confidence below `0.5` enter `low_confidence`
  handoff. Very short greetings such as "Oi" were treated as unknown low
  confidence instead of safe support greetings.

Change:

- Added simple greeting/help classification before generic unknown fallback, so
  short non-sensitive text greetings route to support and can receive an
  automatic Sofia answer when `autoReplyEnabled=true`.
- Preserved handoff for explicit human requests, unknown low-confidence noise,
  route misses, unsupported media/sensitive flows and license/auto-reply gates.

Validation:

- `cd backend && npm run typecheck`: OK.
- `cd backend && npx vitest run tests/sofia-enterprise.test.ts --maxWorkers=1`:
  OK, 29 tests.
- Focused Sofia/WhatsApp suite: `tests/public-sofia-channels.test.ts`,
  `tests/meta-whatsapp-webhook.test.ts`, `tests/sofia-channel-gateway.test.ts`,
  `tests/sofia-enterprise.test.ts`, `tests/whatsapp-runtime-status.test.ts`:
  OK, 5 files and 67 tests.

Remaining proof:

- Deploy the fix, send one fresh real external individual WhatsApp text greeting
  to Evolution `dz23-default`, then run the exact-message smoke. Acceptance:
  inbound `received`, Sofia outbound `answered`, inbox update and no blocking
  delivery failure for the provider message id.

## Operational Closure Sequence To Final Customer

Use this short sequence to close the remaining final-customer blockers. Do not
paste secrets, payment URLs, Pix QR/copia-e-cola, provider webhook payloads,
phone numbers, raw message bodies, tokens, cookies or private env values into
docs, tickets or chat.


```bash
CHECKOUT_SESSION_ID=real-id-from-secure-operator-shell \
npm run go-live:evidence -- --since-minutes 120 --checkout-session-id real-id-from-secure-operator-shell
```


2. Close or explicitly defer Enterprise self-service.
   - If Enterprise is manual/custom for launch, record that decision and keep
     automatic Enterprise checkout unavailable.
   - If Enterprise self-service is approved, configure only approved real cent
     values in the secure runtime/Coolify secret store. Do not invent values and
     do not commit them.
   - Restart/redeploy only affected runtime consumers, then validate:

```bash
npm run production:check
curl -fsS https://api.dz23.com.br/api/billing/plans >/dev/null
```

- Acceptance: either Enterprise is explicitly manual/custom, or
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` is gone and `/api/billing/plans`
  exposes the approved Enterprise checkout cycles.

3. Close Sofia Evolution real-message proof.
   - Send exactly one fresh real customer-origin WhatsApp text to the paired
     Evolution launch instance. Do not use the paired device itself as the
     customer.
   - Privately capture the provider message id.
   - Run:

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=evolution \
npm run go-live:evidence -- --since-minutes 120
```

- Acceptance: evidence shows inbound `received`, Sofia outbound `answered`,
  workspace inbox update and no duplicate rows for the exact message id.

4. Close Meta inbound proof if Meta is a launch channel.
   - Send exactly one fresh real customer-origin WhatsApp text to the configured
     Meta number.
   - Privately capture the Meta provider message id.
   - Run:

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=meta_whatsapp \
npm run go-live:evidence -- --since-minutes 120
```

- Acceptance: evidence shows Meta inbound `received`, Sofia outbound
  `answered`, workspace inbox update, valid dedupe and no raw phone,
  message body or provider payload leakage.

5. Close real secret rotation.
   - Run the sanitized plan in the deployed API runtime:

```bash
npm run security:runtime-inventory
npm run security:rotation-plan
```

- Rotate active provider/runtime secrets in their owner systems, update only
  the secure runtime/Coolify secret store, restart affected services, validate
  each integration, then revoke old values.
- Set `SECRET_ROTATION_ATTESTED_AT` and
  `SECRET_ROTATION_ATTESTED_SCOPES` only for scopes actually rotated and
  backed by private operator evidence.
- Validate:

```bash
npm run security:rotation
npm run production:check
npm run go-live:validate
```

- Acceptance: `security:rotation`, `production:check` and
  `go-live:validate` pass in the production runtime without forged or overly
  broad attestation.

6. Close DR persistent volume rehearsal.
   - Database dump restore is already tracked separately. Before full DR claim,
     rehearse persistent volume/object restore in isolated targets only.
   - Required backlog:
     - `minio_dz23_data`
     - `qdrant_dz23_data`
     - `ollama-dz23`
     - `coolify-db`, `coolify-redis` and Coolify compose/env-backup inventory
   - Use `docs/infra-backup-observability-runbook.md` section
     `Volume, MinIO And Coolify Config Evidence`.
   - Acceptance: each restore is rehearsed into an isolated target with
     non-secret evidence of object/file/model/collection/config availability,
     or a named DR blocker remains open for the missing component.

Final customer go-live remains blocked until the relevant launch-scope items
above are closed with fresh sanitized evidence.

## 2026-07-15 Starter CTA Self-Service Audit

Scope: audited frontend Starter entry points in landing/pricing, plans,
checkout and register surfaces. No backend or Auth/Sofia changes.

Evidence:

- Starter CTAs resolve to `/checkout?plan=starter&cycle=monthly` from the
  public landing, authenticated plans page and register plan selector.
- `/checkout?plan=starter&cycle=monthly` submits through the existing frontend
  checkout repository to `POST /api/billing/starter/signup`; it does not create
  a paid checkout, mock provider session or new endpoint.
- Static frontend scan found no active Starter CTA text matching mandatory
  sales handoff phrases such as `Ativar com vendas`, `Falar com vendas`,
  `falar com vendedor` or `contato comercial`.
- Professional and Business remain on paid checkout, and Enterprise remains
  fail-closed until approved real Woovi Enterprise price envs exist.

Validation:

- `npm run test -- PlanCard.test.tsx CheckoutPage.test.tsx RegisterPage.test.tsx checkout-page.helpers.test.ts billing-api-client.test.ts`
- `npm run typecheck`
- `npm run lint`

Cycle 11 update:

- Re-audited Landing, Plans, Register, Checkout, billing API client, public
  billing route, provisioning service, first-login route and onboarding
  completion path for Starter self-service.
- Starter remains automatic: public CTAs route to
  `/checkout?plan=starter&cycle=monthly`, the checkout form calls
  `POST /api/billing/starter/signup`, and backend provisioning creates
  tenant, company, pending owner, memberships, workspace, active customer,
  active Starter subscription and first-access setup token without Stripe,
  Woovi or sales handoff.
- Adjusted first-access copy from payment-specific wording to neutral workspace
  activation wording so the same screen is correct for free Starter and paid
  self-service flows.
- No active Starter CTA/text was found for `Ativar com vendas`, `Falar com
vendas`, `falar com vendedor` or `contato comercial`.

Worker recheck:

- Reconfirmed the current customer entry path without creating real data:
  Landing, Plans and Register route Starter to
  `/checkout?plan=starter&cycle=monthly`; Checkout calls
  `createStarterSignup`, which maps to `POST /api/billing/starter/signup`.
- Focused frontend and backend Starter/first-access tests passed; no active
  Starter sales-contact CTA was found.

## 2026-07-15 Go-Live Decision - Partial Release Only

Decision: DZ23 is **not** approved as `100% cliente final` or unrestricted
public go-live. The current evidence supports a controlled/partial release for
the validated surfaces below, while paid Woovi, Sofia/WhatsApp launch proof and
security rotation remain blockers.

Partial release allowed:

- Production access smoke for commit `617d2fa50a1946112a16619773791c15c1b3bbac`
  is recorded for `adm@dz23.com.br` and `teste@teste.com.br` without exposing
  password, token, refresh token or session cookie values.
- Authorization separation is recorded: admin has `platform:admin`; the test
  operator does not.
- Starter self-service signup is recorded as working through
  `POST /api/billing/starter/signup`: HTTP `200`, plan `starter`,
  tenant/company/user created and onboarding e-mail status `sent`, with no
  Stripe/Woovi payment required.

Blockers that prevent `100% cliente final`:

- Sofia/WhatsApp launch proof is still open unless the launch excludes
  WhatsApp: final signoff needs a real customer-origin message for the selected
  provider, Sofia outbound answer and sanitized evidence for the exact provider
  message id.
- Secret rotation attestation is still open: do not set
  `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` until real
  provider-side rotation, old-value revocation and private operator evidence
  exist.
- Enterprise automatic checkout remains conditional: if Enterprise must be sold
  self-service, approved real Woovi Enterprise price envs are required; if
  Enterprise is manual/custom, keep automatic checkout unavailable and document
  that launch decision.

Final decision: allow controlled access to validated admin/test and Starter
self-service flows, but do not market or operate the system as fully ready for
paid final customers until the blockers above are closed with fresh sanitized
evidence.

## 2026-07-15 Access and Starter Self-Service Evidence - Production 617d2fa

Scope: production access/onboarding evidence for API commit
`617d2fa50a1946112a16619773791c15c1b3bbac`. No password, token, refresh token
or session cookie was recorded.

- `adm@dz23.com.br` was upserted through the official
  `platform:owner:upsert` command. Result: active user, active credential,
  tenant/company slug `dz23`, tenant role `platform_owner`, company role
  `platform_owner`.
- `teste@teste.com.br` was upserted through the official `test-user:upsert`
  command after the originally requested short password was rejected by the
  backend password policy. Result: active user, active credential, tenant role
  `operator`, company role `operator`, Enterprise subscription active,
  `expiresAt=null`.
- Auth smoke for both accounts passed with explicit tenant/company slugs:
  login `200`, `/api/auth/me` `200`, `/api/auth/sessions` `200`, logout `200`,
  `/api/auth/me` after logout `401`.
- Authorization expectation passed: admin has `platform:admin`; test user does
  not have `platform:admin` and is not a Platform Owner.
- Starter self-service signup was exercised through
  `POST /api/billing/starter/signup` with a controlled technical proof account.
  Result: HTTP `200`, plan `starter`, tenant/company/user created, onboarding
  e-mail status `sent`, no Stripe/Woovi payment required.

## 2026-07-15 Security Go-Live Cycle 6 - No False Attestation

Scope: security/go-live decision record for the user-provided production
context `0d87b11cd4898f7d8352ec19f68949c254188110`. This entry does not change
Auth, Billing or frontend business rules and does not create or modify real
runtime secrets.

Decision: keep `SECRET_ROTATION_ATTESTED_AT` and
`SECRET_ROTATION_ATTESTED_SCOPES` unset until real provider-side rotation,
old-value revocation and private operator evidence exist. The user may defer
secret rotation operationally, but DZ23 must not be described as `100% seguro`
or unrestricted final-customer go-live while the rotation gate is open.

Risk matrix:

| Item                                                              | Status                                                                                        | Security decision                                                                                                                   | Why                                                                                                      |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `SECRET_ROTATION_ATTESTED_AT` / `SECRET_ROTATION_ATTESTED_SCOPES` | BLOCKER for `100% seguro`                                                                     | Do not set and do not fake.                                                                                                         | These vars are an attestation, not a feature toggle. They require real rotation and revocation evidence. |
| Configured production secret scopes from `security:rotation`      | BLOCKER for unrestricted public go-live                                                       | Rotate every configured scope in the owner provider/service, update runtime, validate, revoke old values, then attest exact scopes. | Optional integrations still become security scope when their secret is configured.                       |
| `GOOGLE_SPEECH_API_KEY`                                           | OPTIONAL unless `SOFIA_STT_PROVIDER=google`                                                   | Do not block if Google STT is not the active runtime provider.                                                                      | The inventory/production checks only require it for active Google STT.                                   |
| `GOOGLE_TTS_API_KEY`                                              | OPTIONAL unless `SOFIA_TTS_PROVIDER=google`                                                   | Do not block if Google TTS is not the active runtime provider.                                                                      | The inventory/production checks only require it for active Google TTS.                                   |

Operational readout:

- `security:secrets`: may pass locally and still not prove provider rotation.
- `security:runtime-inventory`: authoritative only inside the deployed API
  runtime where production envs are loaded.
- `security:rotation-plan`: use to produce the sanitized per-scope rotation
  plan before touching providers.
- `security:rotation`: expected to fail closed in production until real
  attestation exists.
- Local empty-shell success with zero required scopes is not production
  evidence.

## 2026-07-15 Security Gate Cycle 5 - Production 0d87b11

Scope: security/go-live clarification for production commit
`0d87b11cd4898f7d8352ec19f68949c254188110`. No Billing/Auth/frontend
functional behavior, production env value or provider secret was changed.

- Production commit status: current production context is
  `0d87b11cd4898f7d8352ec19f68949c254188110`.
- Local security scan: `npm --prefix backend run security:secrets` returned OK,
  with no versioned secrets detected.
- Local shell inventory caveat: `npm --prefix backend run
security:runtime-inventory`, `security:rotation-plan` and
  `security:rotation` returned OK locally only because this shell had zero
  runtime secret scopes configured. This is not production attestation and must
  not be used to clear the real go-live gate.
- Runtime gate required for production: rerun `security:runtime-inventory`,
  `security:rotation-plan`, `security:rotation`, `production:check` and
  `go-live:validate` inside the deployed API runtime after real provider-side
  rotation and old-value revocation.
- Classification fix: the runtime inventory now treats independent optional
  integrations individually for required-missing-key counts. For example,
  Google OAuth does not make Microsoft OAuth missing, Resend does not make SMTP
  missing, n8n webhook secret does not make n8n API key missing, and Sentry
  does not make Grafana/PostHog missing. A configured secret still makes its
  scope require rotation attestation.
- `100% cliente final`: still not claimed.

Security blockers after this cycle:

- Obligatory before unrestricted public go-live: real rotation and revocation
  for every configured production runtime secret scope, followed by truthful
  `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES`.
- Obligatory when launch channel: Meta/Evolution/AI provider secrets used by
  Sofia/WhatsApp must be rotated/attested and validated with real message
  evidence.
- Deferrable with explicit launch decision: Enterprise self-service price envs
  if Enterprise remains manual/custom for launch.
- Optional unless enabled/configured: inactive provider alternatives and
  future integrations with no runtime secret present.

## 2026-07-15 Release 6e598bf Runtime Confirmation

Scope: documentation-only release status entry for commit
`6e598bf989176033cbf90b0d5c54ad50b71750e8`
(`chore: add Sofia diagnostics and finalize go-live tracker`).

- Commit status: published as repository HEAD for this cycle.
- Runtime deploy status: API and frontend containers were observed running
  images tagged with `6e598bf989176033cbf90b0d5c54ad50b71750e8`.
- Public HTTP status: `GET /api/health`, `/api/live`, `/api/ready`,
  `/api/version`, `https://dz23.com.br` and `https://app.dz23.com.br` returned
  200 in the release validation window.
- Container validation: `npm run production:check` returned `ok: true`;
  `npm run db:migration:status` returned `pending: 0`, `applied: 22`,
  `total: 22`.
- Known production-check warnings: Enterprise automatic checkout requires
  approved Enterprise Woovi price envs, and public go-live still requires
  real provider-side secret rotation attestation.
- Backup/restore status: post-release dumps were written to
  `/home/ubuntu/dz23-backups/20260715T012531Z`; isolated restore rehearsal
  restored DZ23 with 45 public tables and 22 applied migrations, and n8n with
  67 public tables, 38 workflows and 31 credentials. Temporary restore
  containers were removed.
- 100% final-customer status: not claimed.

Final user matrix for this release cycle:

| Area                              | Status                | Evidence basis                                                                                                                                                                                                                                                          | Required next action                                                                                                              |
| --------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Commit publication                | OK                    | `6e598bf989176033cbf90b0d5c54ad50b71750e8` is published as repository HEAD for this cycle.                                                                                                                                                                              | Keep this commit id attached to the deploy evidence when runtime validation happens.                                              |
| Local validation                  | OK                    | Reported green for this cycle. Exact command output is not embedded in this docs-only entry.                                                                                                                                                                            | Attach exact sanitized command output in a later tracker entry if needed for audit.                                               |
| Deploy of `6e598bf`               | OK                    | API/frontend containers observed on images tagged `6e598bf989176033cbf90b0d5c54ad50b71750e8`; public API/frontends returned 200.                                                                                                                                        | Keep rerunning public/authenticated smoke after any later deploy.                                                                 |
| Sofia/WhatsApp real proof         | BLOCKER               | Historical evidence exists, but final signoff still needs exact real launch message proof.                                                                                                                                                                              | Send or select a real customer-origin message for the selected channel and rerun evidence with the exact provider message id.     |
| Secret rotation attestation       | BLOCKER               | `security:rotation` remains intentionally fail-closed until real provider-side rotation and old-value revocation exist.                                                                                                                                                 | Rotate active provider/runtime secrets, revoke old values, store private operator evidence, then set non-secret attestation envs. |
| Backup/restore                    | OK for database dumps | Post-release backup `/home/ubuntu/dz23-backups/20260715T012531Z` restored the DZ23 database into an isolated temporary Postgres container with 45 public tables and 22 applied migrations. | Add persistent volume/object storage restore evidence before claiming full DR coverage. |
| 100% cliente final claim          | BLOCKER               | External provider proofs, secret rotation and backup refresh are not all closed.                                                                                                                                                                                        | Do not claim `100%` until every blocker above is closed with sanitized evidence.                                                  |

Remaining blockers for `100% cliente final`:

- Fresh real WhatsApp/Sofia proof for the selected launch channel, using the
  exact provider message id and sanitized `go-live:evidence` output.
- Enterprise self-service price envs if Enterprise automatic checkout is part
  of the launch promise; otherwise Enterprise must remain manual/custom.
- Formal provider-side secret rotation, old-value revocation and private
  operator attestation before setting non-secret attestation envs.
- Persistent volume/object storage restore proof before any unrestricted DR
  claim.

## 2026-07-14 Next 24 Hours Go-Live Sequence

Scope: this is the single source of truth for the next operational sequence.
It uses only evidence already recorded in this tracker and the referenced
runbooks. Do not mark DZ23 as `100%` or unrestricted public go-live until the
blockers below are closed with fresh evidence.

### Priority Classification

Use these exact priorities when communicating remaining work. Keep this table
as the canonical "what is missing" source; other docs should point here instead
of duplicating the execution sequence.

| Priority                                      | Item                                                | Current status                                                                                                                                                                     | Exit evidence                                                                                                                                                                                                                     |
| --------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BLOCKER para go-live pago                     | Secret rotation attestation                         | Blocked: `security:rotation` remains fail-closed until real attestation exists.                                                                                                    | Provider-side rotation completed, old values revoked, attestation envs set from private operator evidence, `security:rotation`, `production:check` and `go-live:validate` pass.                                                   |
| BLOCKER para go-live pago when launch channel | WhatsApp/Sofia provider proof                       | Conditional blocker: recent evidence exists, but final signoff still needs exact launch message proof.                                                                             | Fresh real customer-origin message for the selected provider, exact `WHATSAPP_MESSAGE_ID`, inbound `received`, Sofia outbound `answered`, inbox update and sanitized evidence.                                                    |
| HIGH                                          | Final release smoke, OpenAPI and route/CORS recheck | Current deployed-build route audit/CORS evidence is OK for build `4bca5b6`, but it must be refreshed after any deploy, CORS env change or route/login symptom.                     | Public smoke, authenticated route audit, OpenAPI validation and CORS allowlist/rejection evidence recorded for the final release line.                                                                                            |
| HIGH                                          | Backup/restore refresh                              | Recent database restore rehearsal exists for the recorded backup line, but the DZ23 dump predates the latest POS migration and object storage/volume restore still needs evidence. | Fresh post-schema backup plus restore rehearsal and object storage/persistent-volume evidence before a full enterprise-ready claim.                                                                                               |
| MEDIUM                                        | Observability                                       | Readiness and log-count runbooks exist; dashboard/alert ownership is incomplete.                                                                                                   | Dashboard/monitor names, alert owner, escalation path and sanitized event/log evidence.                                                                                                                                           |
| MEDIUM                                        | DR ownership beyond database restore                | Database restore evidence exists; RPO/RTO owner, persistent service volumes and object storage restore evidence remain incomplete.                                                 | RPO/RTO, rollback owner and non-database restore proof recorded in the DR runbook.                                                                                                                                                |
| POST-GO-LIVE                                  | Stripe fallback smoke                               | Optional unless Stripe remains configured as a launch fallback.                                                                                                                    | Validate only if Stripe is intentionally active for launch fallback.                                                                                                                                                              |

### Proximas 24 horas

Execute in this order. Do not print secrets, raw payloads, tokens, payment URLs,
QR codes, phone numbers, e-mails, cookies, private keys or provider exports.

1. Freeze launch scope and owner decisions.
   - Decide whether Enterprise is self-service in this launch or manual/custom.
   - Decide whether WhatsApp Meta, Evolution or both are launch channels.


```bash
CHECKOUT_SESSION_ID=real-id-from-secure-operator-shell \
npm run go-live:evidence -- --since-minutes 120
```

- Re-deliver the same provider event once from the provider panel and rerun
  evidence to prove idempotency.

3. Close WhatsApp/Sofia fresh proof for the selected launch channel.
   - Send a real customer-origin message to the selected Meta or Evolution
     number/instance.
   - Privately capture the provider message id.
   - Run one of:

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=meta_whatsapp \
npm run go-live:evidence -- --since-minutes 120
```

```bash
WHATSAPP_MESSAGE_ID=real-provider-message-id \
WHATSAPP_PROVIDER=evolution \
npm run go-live:evidence -- --since-minutes 120
```

- Exit only when evidence shows inbound `received`, Sofia outbound
  `answered`, workspace inbox update and no duplicate rows for that exact
  message id.

4. Close or explicitly defer Enterprise self-service.
   - If Enterprise is manual/custom for this launch, record that decision and
     keep Enterprise automatic checkout unavailable.
   - If Enterprise is self-service, product/ops must approve real Stripe Price IDs.
   - Configure only in the secure runtime/Coolify secret store:
     `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
     and/or `STRIPE_PRICE_ENTERPRISE_YEARLY`.
   - Restart only the required API/runtime consumers.
   - Run:

```bash
npm run production:check
curl -fsS https://api.dz23.com.br/api/billing/plans
```

- Exit only when `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` is gone for the chosen
  launch policy and `/api/billing/plans` exposes the intended Enterprise
  checkout cycles.

5. Close secret rotation attestation.
   - Run the sanitized plan first:

```bash
npm run security:rotation-plan
```

- Rotate active provider/runtime secrets in their owner systems.
- Update Coolify/runtime secret store without printing values.
- Restart only affected services.
- Validate each rotated integration.
- Revoke old values in provider systems.
- Store private operator evidence outside Git.
- Only then set non-secret attestation envs:
  `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES`.
- Run:

```bash
npm run security:rotation
npm run production:check
npm run go-live:validate
```

- Exit only when these gates pass without forging or broadening attestation
  beyond scopes actually rotated.

6. Final checkpoint.
   - Run public smoke and OpenAPI validation for the release commit.
   - Confirm no new route/CORS/login symptom appeared after the previous steps.
   - Update this tracker with exact sanitized evidence. Do not create another
     checklist unless the source of truth changes.

7. Customer-final readiness decision.
   - If any `BLOCKER para go-live pago` row remains open, keep launch limited
     to controlled/internal validation and do not promise paid customer access.
   - If blockers are closed but `HIGH` rows remain, document the controlled
     launch scope, owner and rollback plan before allowing a final customer.
   - Keep `MEDIUM` and `POST-GO-LIVE` work visible, but do not use it to claim
     `100%` or unrestricted enterprise readiness.

## 2026-07-14 Parallel Docs Classification Cycle

Scope: audited the final tracker, remaining-go-live doc and runbooks already in
the repository, then aligned pending-language only. No functional code, runtime
env, secrets, migrations, deploy state or provider configuration changed.

Documents updated:

- `docs/dz23-final-go-live-checklist.md`
- `docs/GO-LIVE-REMAINING.md`

Classification now used for final-user communication:

- `HIGH`: final release smoke/OpenAPI/route-CORS recheck and backup/restore
  refresh after schema-changing deploys or before any unrestricted launch
  claim.
- `MEDIUM`: observability dashboards, alert ownership, DR/RPO/RTO ownership and
  non-database restore evidence.

Evidence constraints:

- Route audit/CORS is not currently listed as a blocker because the deployed
  build recheck recorded 0 findings and valid CORS for the investigated path.
- Backup database restore is not currently listed as an unrestricted-launch
  blocker for the recorded backup line because DZ23 and n8n dumps restored into
  isolated temporary Postgres containers. It remains hardening to refresh after
  schema-changing deploys and to add object storage/persistent-volume evidence.

## 2026-07-14 Operational Accounts And Self-Service Billing Recheck

Scope: validated the operational admin/test accounts and public billing
self-service paths against `https://api.dz23.com.br` without printing passwords,
tokens, cookies, hashes or provider secrets.

Results:

- `adm@dz23.com.br`: login `200`, `/api/auth/me` `200`,
  `/api/auth/sessions` `200`, effective role `platform_owner`,
  `platform:admin=true`, license status `active`, plan `enterprise`,
  logout `200`, `/api/auth/me` after logout `401`.
- `teste@teste.com.br`: recreated/updated through the official
  `npm run test-user:upsert` command as a non-master `operator`; tenant and
  company are now aligned to `dz23`; billing plan is `enterprise`, status
  `active`, interval `yearly`, `expiresAt=null`. Login `200`,
  `/api/auth/me` `200`, `/api/auth/sessions` `200`, license `active`,
  logout `200`, `/api/auth/me` after logout `401`.
- Starter self-service signup: `POST /api/billing/starter/signup` returned
  `200`, `planCode=starter`, tenant and company ids present, email status
  `sent`, and no password/hash leak markers in the response.
- Professional public checkout: `POST /api/billing/checkout/public-session`
  returned `200`, provider `woovi`, session id present, and no secret leak
  markers. The backend contract returns `{ checkoutSessionId, url, provider }`
  and the frontend mapper accepts `url` as the checkout URL.
- Runtime `npm run production:check`: OK with warnings only for Enterprise
  Woovi price configuration and formal secret-rotation attestation.
- Runtime `npm run db:migration:status`: `pending=0`, `applied=22`,
  `total=22`.

Remaining evidence-based blockers:

- Enterprise public checkout is still intentionally fail-closed until approved
  real `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
  and/or `STRIPE_PRICE_ENTERPRISE_YEARLY` runtime values are configured.
- Public unrestricted security still needs real provider-side secret rotation
  attestation.

## 2026-07-14 Kierkegaard Operational Pending Docs Cycle

Scope: updated final documentation and remaining-gate language only. No
functional code, runtime env, secrets, migrations, provider configuration,
Billing/Auth/frontend/Sofia behavior or deploy state was changed.

Documents updated in this cycle:

- `docs/dz23-final-go-live-checklist.md`
- `docs/GO-LIVE-REMAINING.md`

Operational status preserved:

- Do not declare DZ23 `100%` or unrestricted public go-live while the gates
  below remain open.
- Enterprise self-service checkout still requires approved real
  `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH` and/or
  `STRIPE_PRICE_ENTERPRISE_YEARLY`. Without those envs, Enterprise remains
  manual/custom rather than automatic checkout.
- Secret rotation remains blocked until active provider/runtime secrets are
  rotated, old values revoked and `SECRET_ROTATION_ATTESTED_AT` plus
  `SECRET_ROTATION_ATTESTED_SCOPES` are set from private operator evidence.
- WhatsApp/Sofia final proof requires a fresh real customer-origin message for
  the selected launch channel. Sofia native is the critical path; n8n remains
  optional automation.
- Route audit and CORS require a fresh final-deploy investigation: allowed
  launch origins, rejected untrusted origins, no wildcard, and diagnosis of any
  `429`, timeout, login connectivity or route rendering symptom.
- Backup/restore remains blocked until current backup execution and
  non-production restore rehearsal are recorded for the final release line.
- Observability remains required before a full enterprise-ready claim:
  dashboards/monitors/log access, alert ownership and no observability-secret
  leakage.
- Native mobile remains post-go-live unless it becomes part of the launch
  promise; the current mobile-compatible surface is the PWA/browser flow.

## 2026-07-14 Authenticated Route Audit Recheck

Scope: reran the production route audit against the currently deployed public
frontend and API with secure password-file handling. No raw password, token,
cookie or session value was printed or persisted.

Result:

- `npm run audit:routes`: OK.
- `checkedAt`: `2026-07-14T23:27:48.493Z`.
- Marketing routes: 1/1 OK.
- Public app routes: 5/5 OK.
- Authenticated app routes: 43/43 OK.
- Admin Master routes: 19/19 OK.
- Findings: 0.
- Blocking findings: 0.

This recheck did not reproduce the earlier transient browser CORS failure on
`PUT /api/workspace/recents`. The manual preflight for the same endpoint also
returned a valid CORS response for `https://app.dz23.com.br`, including
`PUT` and the expected request headers.

## 2026-07-14 Ops Evidence Collector

Scope: added and ran a non-destructive operational evidence collector for
public endpoints, Coolify containers, runtime gates, sanitized log counters and
backup artifact integrity. The collector does not print raw env values,
connection strings, cookies, tokens, secrets, private keys, provider payloads
or raw log lines.

Files added:

- `scripts/ops-evidence-preflight.mjs`
- `docs/infra-backup-observability-runbook.md`

Validation:

- `node --check scripts/ops-evidence-preflight.mjs`: OK.
- `npm run ops:evidence`: OK.
- Public API endpoints `/api/health`, `/api/live`, `/api/ready` and
  `/api/version`: HTTP 200.
- Public API build observed by the collector:
  `62c5c4fd5f0e2c34010be75ecfe4f975c5d1d589`.
- API and frontend containers: running on images tagged with
  `62c5c4fd5f0e2c34010be75ecfe4f975c5d1d589`.
- Runtime `production:check`: OK with the known warnings
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `db:migration:status`: OK, `pending=0`, `applied=22`, `total=22`.
- Runtime `infra:diagnostics`: OK; Ollama live OK, Evolution connected,
  n8n optional and configured.
- Sanitized API log summary for the inspected 30-minute window: no
  secret-like lines detected by the collector. Error counters are summarized
  only; raw log lines must be inspected privately on the host if needed.
- Latest backup artifact directory: `/home/ubuntu/dz23-backups/20260714T023555Z`.
- Backup artifact integrity: `gzip -t` OK for the DZ23 dump;
  `SHA256SUMS` verification OK.

Remaining gap:

- The collector validates backup artifact integrity, but it does not replace a
  full restore rehearsal into an isolated non-production target.

## 2026-07-14 Consolidated Go-Live Evidence Deployment

Deployment evidence:

- Latest repository HEAD published to `main`:
  `2b25e9f39825c0c6d4699763c2802d13dbabc78f`.
- API image promoted on the Oracle host:
  `ilpq1qfz496ec30yng1eg14g:2b25e9f39825c0c6d4699763c2802d13dbabc78f`.
- Frontend image promoted on the Oracle host:
  `lplf1bpjzgj7rb5ksyp6c1p3:2b25e9f39825c0c6d4699763c2802d13dbabc78f`.
- Running API container observed after promotion:
  `ilpq1qfz496ec30yng1eg14g-224327652172`.
- Running frontend container observed after promotion:
  `lplf1bpjzgj7rb5ksyp6c1p3-224327623719`.
- Public `GET https://api.dz23.com.br/api/version`: HTTP 200 with build
  `2b25e9f39825c0c6d4699763c2802d13dbabc78f`.
- Public `GET https://api.dz23.com.br/api/health`: HTTP 200.
- Public `GET https://api.dz23.com.br/api/ready`: HTTP 200.
- Public `GET https://dz23.com.br`: HTTP 200.
- Public `GET https://app.dz23.com.br/auth/login`: HTTP 200.

Local and runtime validation:

- Frontend `npm run typecheck`: OK.
- Frontend `npm run lint`: OK.
- Frontend `npm run build`: OK.
- Frontend targeted tests for runtime API URL, API client and login error
  messages: OK, 15 tests.
- Backend `npm --prefix backend run typecheck`: OK.
- Backend `npm --prefix backend run build`: OK.
- Backend `npm --prefix backend run test -- tests/scripts.test.ts`: OK, 20
  tests.
- Backend `npm --prefix backend run security:secrets`: OK, no versioned
  secrets detected.
- Public `npm run smoke:public`: OK, 21/21.
- Runtime `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.

Provider evidence after this deployment:

- Runtime `npm run go-live:evidence -- --since-minutes 1440` was intentionally
  not green for final Woovi signoff:
  - Starter self-service provisioning evidence was present and active.
  - Starter `licenseStatus` now reports the effective active state derived from
    the active subscription when a physical license row is not required.
  - WhatsApp/Sofia: `ok=true`, with inbound, outbound answer, inbox update and
    dedupe evidence present in the inspected window.
- This means the product remains operational, but final commercial go-live
  still needs a fresh paid Woovi event for the exact checkout being released.

Frontend API fallback fix:

- In API mode, a missing or invalid `VITE_API_URL` now falls back to
  `https://api.dz23.com.br` instead of accidentally calling relative `/api/*`
  on the frontend origin.
- Login network and timeout failures now show specific API connectivity
  messages while preserving invalid credential feedback for `401`.

Remaining release gates:

- Formal provider-side secret rotation and attestation.
- Fresh authenticated E2E smoke on this exact deployed build with a secure
  password file.

## 2026-07-14 Ptolemy Infra/Security Preflight

Scope: revalidated infrastructure, CORS, TLS, Coolify runtime, production
checks, rotation preflight, provider evidence helper and backup/rollback
artifacts for public API build `28f9630e1f969e82629886eab7c2ff56fb02ab32`.
No frontend/backend business logic, Billing/Auth/Sofia logic, DNS, firewall,
secrets, env values, migrations or provider configuration were changed.

Public API and CORS:

- `npm run smoke:version`: OK; public API build matched
  `28f9630e1f969e82629886eab7c2ff56fb02ab32`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run smoke:public`: OK, 21/21.
- CORS preflight accepted only the expected launch origins:
  `https://dz23.com.br`, `https://www.dz23.com.br`,
  `https://app.dz23.com.br`,
  `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`,
  `http://localhost:8080` and `http://localhost:5173`.
- CORS rejected `https://attacker.example` without wildcard allow.
- Runtime CORS source was confirmed without printing values:
  `CORS_ORIGIN` present, six configured origins, wildcard disabled.

TLS:

- `npm run smoke:tls`: OK, 3/3.
- `www.dz23.com.br`: Let's Encrypt certificate expires
  `2026-10-03T23:37:09Z`.
- `dz23.com.br`: Let's Encrypt certificate expires
  `2026-10-03T23:37:10Z`.
- `api.dz23.com.br`: Let's Encrypt certificate expires
  `2026-10-01T11:16:41Z`.

Coolify/runtime:

- API container:
  `ilpq1qfz496ec30yng1eg14g-222151228761`, image
  `ilpq1qfz496ec30yng1eg14g:28f9630e1f969e82629886eab7c2ff56fb02ab32`,
  running, exit `0`, Docker healthcheck `none`.
- Frontend container:
  `lplf1bpjzgj7rb5ksyp6c1p3-221459279000`, image
  `lplf1bpjzgj7rb5ksyp6c1p3:6f4fe4996a7bc4a945cdd1051a4cec0c9bcdbbf7`,
  running, exit `0`, Docker healthcheck `none`.
- API Coolify compose project is present and `docker compose ps` reports the
  API service up on port `3333/tcp`.
- Frontend is healthy in public smoke, but its running image tag is not the API
  build SHA. Treat the frontend expected SHA as an operator confirmation item
  before final signoff if a same-commit frontend/API cut is required.

Runtime gates:

- Public `/api/health`, `/api/live`, `/api/ready` and `/api/version`: HTTP
  `200`.
- Runtime `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.
- Runtime `npm run security:runtime-inventory`: `rotationGateOk=false`,
  `requiredScopes=12`, `requiredMissingEnvKeys=0`,
  `requiredConfiguredEnvKeys=36`.
- Runtime `npm run security:rotation-plan`: printed sanitized rotation plan
  only; all required scopes remain `pending-attestation`.
- Runtime `npm run security:rotation`: failed closed as expected because
  `SECRET_ROTATION_ATTESTED_AT` and all required attested scopes are missing.
- Runtime `npm run go-live:evidence` with the default 30-minute window failed
  closed because no fresh provider-origin Woovi or WhatsApp proof was present
  in that window. For final signoff of a new event, rerun with the exact
  checkout session id and/or provider message id.

Rotation preflight matrix:

| Scope           | Status              | Action                                                                                                         | Validation                                                                                                      |
| --------------- | ------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `core`          | pending attestation | Rotate Coolify, Postgres, Redis, MinIO and internal service token material; update runtime; revoke old values. | `production:check`, `db:migration:status`, login, refresh, logout, `/api/ready`.                                |
| `stripe`        | pending attestation | Rotate Stripe API and webhook secrets if Stripe remains configured.                                            | Billing plans, checkout, signed webhook accepted, invalid signature rejected.                                   |
| `meta-whatsapp` | pending attestation | Rotate Meta app/WhatsApp token and verification material.                                                      | Meta handshake, signed POST accepted, invalid token/signature rejected, controlled inbound/outbound smoke.      |
| `evolution`     | pending attestation | Rotate Evolution API and webhook material.                                                                     | Backend status/test-message and webhook with correct secret.                                                    |
| `ai-providers`  | pending attestation | Rotate active AI/STT/TTS/provider keys.                                                                        | `production:check`, Sofia text smoke and STT/TTS smokes for active providers.                                   |
| `oauth`         | pending attestation | Rotate Google OAuth client secret (Google Workspace/Agenda).                                                   | Controlled OAuth config/callback validation.                                                                    |
| `email`         | pending attestation | Rotate Resend/SMTP credentials.                                                                                | First-access email, generic reset request and sender-domain validation.                                         |
| `observability` | pending attestation | Rotate Grafana/Sentry/PostHog credentials according to consumer.                                               | Event/log arrival and frontend bundle hygiene.                                                                  |
| `web-push`      | pending attestation | Rotate VAPID private key if push remains enabled.                                                              | Push subscription smoke or explicit disabled-state evidence.                                                    |

Backups and rollback:

- Existing backup files observed under `/home/ubuntu/dz23-backups/20260714T023555Z`:
  DZ23 Postgres dump, n8n Postgres dump, `SHA256SUMS` and `README.txt`.
- Coolify API and frontend compose files are present, with timestamped
  compose backups for rollback reference.
- Coolify env backup files are present for the API and frontend application
  directories; values were not read or printed.
- Rollback remains operationally possible by restoring a previous Coolify image
  or compose backup, but final go-live still needs a current restore rehearsal
  and accepted RPO/RTO evidence for this final cut.

Remaining blockers:

- Do not set `SECRET_ROTATION_ATTESTED_AT` or
  `SECRET_ROTATION_ATTESTED_SCOPES` until real provider-side rotation,
  old-value revocation and private operator evidence exist.
- Confirm whether the frontend image tag `6f4fe499...` is the intended
  frontend cut for this API build, or redeploy frontend through the normal
  Coolify path before signoff.
- Refresh backup restore rehearsal evidence and observability dashboard proof.

## 2026-07-14 Kierkegaard Documentation Consolidation

Scope: consolidated final documentation, OpenAPI/runbook status and remaining
go-live gates without changing functional code, secrets, runtime envs,
migrations, Billing/Auth/frontend/Sofia behavior or provider configuration.

Primary artifact:

- `docs/dz23-final-go-live-checklist.md`

Current public runtime observation:

- Fresh public probes returned HTTP `200` for `/api/health`, `/api/live`,
  `/api/ready` and `/api/version`.
- Observed public build:
  `28f9630e1f969e82629886eab7c2ff56fb02ab32`.
- This proves public API availability at the time of the probe. It does not
  replace private runtime gates or operator evidence.

Documentation alignment:

- Final checklist now separates `OK confirmado`, `OK com evidencia historica`,
  `Pendente de teste real fresco`, `Blocker` and `Pos-go-live`.
- `docs/GO-LIVE-REMAINING.md` now points to the final checklist and documents
  sanitized `go-live:evidence` usage for `CHECKOUT_SESSION_ID` and
  `WHATSAPP_MESSAGE_ID`.

Current blockers preserved:

- Secret rotation attestation remains blocked until real provider-side
  rotation, old-value revocation and operator attestation exist.
- Enterprise self-service remains blocked until approved real
  `STRIPE_PRICE_ENTERPRISE_*` runtime values are configured, unless the
  product decision keeps Enterprise manual.
- Fresh WhatsApp provider-origin proof remains required for the launch
  channel(s).
- Authenticated smoke must be rerun against the final deployed build with a
  secure password file.
- Current backup execution and restore rehearsal evidence must be recorded
  before unrestricted public go-live.

## 2026-07-14 DZ23 1.0 Enterprise Post-Deploy 7d42141 Objective Status

Scope: consolidated the current tracker and `docs/GO-LIVE-REMAINING.md` at
local HEAD `7d42141`. This is a status update only: no secrets were printed, no
runtime env was changed, no migration was executed and no Auth/Billing/Sofia
logic was changed.

Current classification:

| Area                                   | Status                                                  | Evidence / reason                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public/no-auth frontend routes         | proven for current source                               | Public smoke and no-auth route QA are green; the latest route QA did not reproduce `Sem conexao com o servidor` and confirmed public/protected redirect behavior without credentials.                                                                                                                                                               |
| Secret scan                            | proven locally in previous gate runs; must remain green | `security:secrets` has repeated OK evidence in the tracker and remains part of the final release sequence. Any future positive finding is a blocker.                                                                                                                                                                                                |
| Secret rotation attestation            | blocker                                                 | `security:rotation` is intentionally fail-closed until provider-side rotation, old-value revocation and `SECRET_ROTATION_ATTESTED_AT` plus `SECRET_ROTATION_ATTESTED_SCOPES` are set from real operator evidence. Do not create a fake attestation.                                                                                                 |
| WhatsApp/Sofia provider-origin flow    | blocker for unrestricted public launch                  | Evolution inbound materialization has evidence, but the controlled smoke used a non-customer id and produced outbound `delivery_failed`. A real customer-origin WhatsApp smoke must still prove inbound `received`, Sofia answer/outbound delivery and sanitized logs. Meta official also needs provider-side delivery evidence if used for launch. |
| Authenticated smoke for this final cut | pending evidence                                        | Earlier authenticated backend/browser smokes exist, but the latest public/auth route QA explicitly used no real credential. For `7d42141`, rerun secure authenticated smoke with operator-provided `AUTH_PASSWORD_FILE`/`E2E_AUTH_PASSWORD_FILE` before calling the cut final.                                                                      |
| Backup and restore evidence            | blocker for unrestricted public launch                  | Existing go-live docs require current backup execution and restore rehearsal evidence for Postgres and persistent service volumes. No new proof is recorded in this consolidation.                                                                                                                                                                  |

What is not a remaining blocker by itself:

- Public/no-auth route rendering and CORS smoke are not currently the blocker.
- The documented `GOOGLE_SPEECH_API_KEY`, `GOOGLE_TTS_API_KEY`,
  `TWILIO_API_KEY_SID` and `TWILIO_API_KEY_SECRET` absences are optional/fallback
  absences unless those provider modes are enabled.
- Stripe is not the primary checkout provider for this cut, but Stripe secrets
  remain in the rotation scope if legacy/fallback Stripe stays configured.

Minimum objective path to DZ23 1.0 Enterprise:

1. Complete real provider-side secret rotation/revocation for active scopes and
   then run `security:rotation`.
2. Execute real WhatsApp provider-origin customer message proof for the launch
   channel(s).
3. Re-run secure authenticated smoke against `7d42141` with temp password file
   handling outside Git/chat.
4. Record backup plus restore rehearsal evidence.
5. Run the final gate sequence from `docs/GO-LIVE-REMAINING.md`:
   `security:secrets`, `security:rotation-plan`, `security:rotation`,
   `production:check` and `go-live:validate`.

## 2026-07-14 Evolution Uppercase Event Fix Deployed

Scope: deployed and validated the Evolution webhook event-normalization fix in
commit `22f9c0f67f8c3ca42c062dcf9e6efb7ace9c048f`. No secrets were printed and
no migrations were applied.

Fix:

- `POST /api/webhooks/evolution/whatsapp` now normalizes Evolution event names
  such as `MESSAGES_UPSERT` to `messages.upsert`.
- This aligns the backend with the live Evolution webhook configuration, which
  reports uppercase underscore event names.

Deployment evidence:

- API container image:
  `ilpq1qfz496ec30yng1eg14g:22f9c0f67f8c3ca42c062dcf9e6efb7ace9c048f`.
- Frontend container image:
  `lplf1bpjzgj7rb5ksyp6c1p3:22f9c0f67f8c3ca42c062dcf9e6efb7ace9c048f`.
- Public `/api/version`: HTTP 200, build
  `22f9c0f67f8c3ca42c062dcf9e6efb7ace9c048f`, environment `production`.

Validation:

- `npm --prefix backend run typecheck`: OK.
- `npm --prefix backend run test -- tests\public-sofia-channels.test.ts tests\meta-whatsapp-webhook.test.ts tests\whatsapp-runtime-status.test.ts tests\sofia-enterprise.test.ts`: OK, 4 files, 54 tests.
- `npm --prefix backend run security:secrets`: OK.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.
- `npm run smoke:version`: OK for build `22f9c0f67f8c`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run go-live:preflight`: OK.
- Runtime Evolution uppercase webhook smoke with the secret read only inside the
  API container: HTTP 200, `channelProvider=evolution`, `status=queued`,
  `dispatchedMessages=1`.
- Sanitized database evidence after the controlled runtime smoke:
  - `sofia_conversation_log`: provider `evolution`, inbound `received`,
    count `1`.
  - `sofia_conversation_log`: provider `evolution`, outbound
    `delivery_failed`, count `1`; this was expected because the smoke used a
    non-customer fake WhatsApp id to avoid sending a real outbound message.
  - `workspace_records`: one recent WhatsApp inbox thread updated.

Remaining provider-origin proof:

- Send one real customer-origin WhatsApp message to the connected Evolution
  instance and confirm new `sofia_conversation_log` inbound `received`, outbound
  `answered`, and updated WhatsApp inbox thread.
- If Meta official still fails, repeat the provider-origin smoke in Meta
  delivery tools; backend route/company scope and Graph phone status are already
  configured.

## 2026-07-14 Runtime Alignment - c11868b Deploy Decision

Scope: verified the current Coolify runtime state and decided whether another
deploy was needed for commit `c11868b4c217fddb3e851bad54f654cb770cce76`.
No containers were changed by this validation, no env values were printed and no
migration runner was executed.

Commit classification:

- `a1a5ac1..c11868b` contains only documentation/runbook/tracker changes:
  `docs/FINALIZATION-TRACKER.md` and
  `docs/coolify-redeploy-recovery-runbook.md`.
- No backend runtime code, frontend runtime code, migrations, Billing/Auth
  behavior or Sofia behavior changed in that range.

Runtime observation:

- During validation, an external deploy/reconcile updated the runtime from
  `a1a5ac1e660fb178656ac7a7947e13d29736fc14` to
  `c11868b4c217fddb3e851bad54f654cb770cce76`; this validator did not run
  deploy or recovery commands.
- Current API image:
  `ilpq1qfz496ec30yng1eg14g:c11868b4c217fddb3e851bad54f654cb770cce76`.
- Current frontend image:
  `lplf1bpjzgj7rb5ksyp6c1p3:c11868b4c217fddb3e851bad54f654cb770cce76`.
- Docker state for both containers: `running=true`, `exit=0`, Docker
  healthcheck state `none`.
- Public `/api/version`: HTTP 200, build
  `c11868b4c217fddb3e851bad54f654cb770cce76`, environment `production`.

Validation:

```powershell
ssh dz23-prod "sudo -n docker ps -a --filter name=ilpq1qfz496ec30yng1eg14g --filter name=lplf1bpjzgj7rb5ksyp6c1p3 --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'"
ssh dz23-prod "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-193053208976 npm run production:check"
ssh dz23-prod "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-193053208976 npm run db:migration:status"
$env:API_EXPECTED_BUILD_SHA='c11868b4c217fddb3e851bad54f654cb770cce76'; npm run smoke:version; Remove-Item Env:API_EXPECTED_BUILD_SHA
```

Results:

- `production:check`: OK, `ok=true`, no issues.
- `production:check` warnings only:
  - `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
  - `SECRET_ROTATION_ATTESTATION_MISSING`.
- `db:migration:status`: OK, `pending=0`, `applied=22`, `total=22`.
- Public checks returned HTTP 200 for `/api/health`, `/api/live`,
  `/api/ready`, `/api/version` and `/api/billing/plans`.
- Billing plans remain active for `starter`, `professional`, `business` and
  `enterprise`; Enterprise checkout remains non-automatic until Enterprise
  Woovi prices are configured.

Decision:

- Do not run another redeploy for `c11868b`. It is documentation-only relative
  to `a1a5ac1`, and the runtime is already serving `c11868b` successfully.
- Functional runtime equivalence remains `a1a5ac1` for code behavior, with
  `c11868b` as the current deployed image/build containing only operational
  documentation changes.
- If a future Coolify deploy completes but leaves the API container absent,
  use `docs/coolify-redeploy-recovery-runbook.md` and validate
  `/api/version`, `production:check` and `db:migration:status` before closing
  the incident.

## 2026-07-14 Starter + Default Users Closure Cycle 2

Scope: audited the real Starter free signup and default-user separation paths
without printing secrets, running migrations, touching Sofia/WhatsApp, changing
paid checkout or deploying.

Findings:

- Starter public activation uses `/checkout?plan=starter&cycle=monthly` and
  submits to `POST /api/billing/starter/signup` through the checkout
  repository.
- Backend Starter provisioning already creates tenant, company, pending owner
  user, tenant owner membership, company owner membership, workspace, billing
  customer, active Starter subscription and first-access onboarding without
  Stripe/Woovi checkout or assisted-sales dependency.
- Paid plans remain on `/api/billing/checkout/public-session`; Starter is not
  accepted by the paid public checkout schema.
- The operational test user upsert path keeps the user as `operator`, assigns
  Enterprise, reports `expiresAt: null`, and does not use platform-owner roles.
- Platform owner creation/upsert remains a separate command path for the Admin
  Master account.

Changes:

- Strengthened `billing-backend-enterprise.test.ts` to assert the full Starter
  free signup result: tenant/company/user/workspace, owner memberships,
  active customer/subscription, `free_starter_signup` metadata and no provider
  subscription/trial/period end.
- Added a regression assertion in `scripts.test.ts` that the operational test
  user remains separate from the platform owner and uses `operator` plus
  Enterprise with no expiry.

Validation:

- `npm run test -- src/components/billing/PlanCard.test.tsx src/pages/CheckoutPage.test.tsx src/features/billing/checkoutEligibility.test.ts`:
  OK, 3 files / 9 tests.
- `npm --prefix backend run test -- tests/billing-backend-enterprise.test.ts -t "provisions free Starter without Stripe session or assisted sales"`:
  OK.
- `npm --prefix backend run test -- tests/scripts.test.ts -t "keeps the operational test user separate from the platform owner"`:
  OK.

Known unrelated blockers observed during broader backend test run:

- `tests/scripts.test.ts` broad run still reports `OPENAPI_ARTIFACT_OUT_OF_DATE`.

## 2026-07-14 Runtime Go-Live Private Gates - Cycle 2

Scope: validated deployed Coolify runtime without printing secrets, changing envs,
running migrations or touching Billing/Auth runtime code.

Deployed containers:

- API container image: `ilpq1qfz496ec30yng1eg14g:e8f9f58303d0ef2ff46f62384a525a6add6532f3`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:e8f9f58303d0ef2ff46f62384a525a6add6532f3`.

Private runtime commands executed inside the deployed API container:

```bash
npm run production:check
npm run db:migration:status
```

Results:

- `production:check`: OK, `ok=true`, no issues.
- `production:check` warnings only:
  - `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`.
  - `SECRET_ROTATION_ATTESTATION_MISSING` for active provider scopes.
- `db:migration:status`: OK, `pending=0`, `applied=22`, `total=22`.
- No migration runner was executed.
- No runtime env or secret value was printed or changed.

Public runtime validation:

- `npm run smoke:version`: OK, API build `e8f9f58303d0`, environment
  `production`.
- `npm run smoke:public:safe`: OK, 7/7.
- Public checks returned HTTP 200 for `/api/health`, `/api/live`,
  `/api/ready`, `/api/version` and `/api/billing/plans`.
- Billing plans exposed expected public codes: `starter`, `professional`,
  `business`, `enterprise`.

Remaining blockers:

- Formal provider-side secret rotation attestation is still missing; do not set
  `SECRET_ROTATION_ATTESTED_*` until real rotation and old-value revocation are
  complete.

## 2026-07-14 Runtime Cut c33a497

Scope: deployed and validated commit `c33a497de0a7` after the Cycle 2
readiness hardening. No env values were printed, no migrations were run and no
database writes were performed by the validation commands.

Deployment evidence:

- API image built: `ilpq1qfz496ec30yng1eg14g:c33a497de0a7...`.
- Frontend image built: `lplf1bpjzgj7rb5ksyp6c1p3:c33a497de0a7...`.
- Frontend rolling update completed through Coolify.
- API rolling update completed through Coolify, but the API container was not
  left running afterward and public `/api/health` temporarily returned HTTP 503.
- Recovery action: started the persisted Coolify compose at
  `/data/coolify/applications/ilpq1qfz496ec30yng1eg14g/docker-compose.yaml`
  with `docker compose up -d`.
- Recovered API container:
  `ilpq1qfz496ec30yng1eg14g-190036473153`, image `c33a497de0a7...`.

Validation after recovery:

- Public `/api/health`: HTTP 200, build `c33a497de0a7`.
- `npm run smoke:version`: OK, build `c33a497de0a7`, environment production.
- `npm run smoke:public:safe`: OK, 7/7.
- Runtime `npm run production:check`: OK, no issues.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.

Remaining warnings:

- `SECRET_ROTATION_ATTESTATION_MISSING`: provider-side rotation and attestation
  remain required before final public-security signoff.

## 2026-07-14 Starter Free Signup Closure

Scope: closed the local frontend regression path where the free Starter plan
could be treated like provider checkout or assisted sales. No backend domain,
Sofia/WhatsApp, migrations, deploy or secret-bearing runtime state was touched.

Changes:

- `PlanCard` now treats `starter` as always activatable through its free signup
  path, even if a caller passes provider-checkout loading/unavailable/error
  state.
- `/checkout?plan=starter&cycle=monthly` now states explicitly that Starter is
  free, does not require a card and does not require commercial contact.
- `/auth/register` keeps support optional but routes the help e-mail through the
  general contact helper instead of the sales helper.
- Paid plans remain on the public checkout path and still require configured
  provider checkout metadata before activation.

Validation:

- Static source scan for old mandatory sales CTA strings in `src` and `e2e`:
  no matches for `Ativar com vendas`, `Falar com vendas`, `Contato Enterprise`,
  `comercializado sob consulta`, `Ativar Starter` or `Ativar com`.
- Focused tests:
  `npm run test -- src/components/billing/PlanCard.test.tsx src/pages/CheckoutPage.test.tsx src/features/billing/checkoutEligibility.test.ts`:
  OK, 3 files / 9 tests.
- Frontend typecheck: `npm run typecheck`: OK.

## 2026-07-14 Operational Go-Live Readiness Checklist

Scope: tightened the non-secret deploy/readiness checklist without touching
runtime Billing/Auth code, provider secrets or Coolify deploy state.

Changes:

- `npm run go-live:preflight` now includes `npm run smoke:public:safe` before
  the full public HTTP/CORS smoke.
- The preflight now prints the automated gates it covers:
  build/version, safe public API smoke, TLS, public HTTP/CORS, versioned secret
  scan, env example validation, migration file validation and rotation plan.
- The preflight now prints the external gates that cannot be honestly automated
  from a local shell: Coolify API/frontend deployment confirmation, runtime
  `production:check`, runtime `db:migration:status`, authenticated smoke,
  real provider-side secret rotation attestation, Woovi paid callback evidence
  and WhatsApp inbound plus Sofia outbound provider-origin evidence.

Exact final validation commands:

```powershell
npm run smoke:version
npm run smoke:public:safe
npm run smoke:public
npm run smoke:tls
npm run go-live:preflight
```

Runtime/Coolify commands to run only inside the deployed API container or an
approved secure operator shell:

```bash
npm run production:check
npm run db:migration:status
API_BASE_URL=https://api.dz23.com.br npm run production:smoke
```

Final go-live gate, only after real provider-side secret rotation and explicit
operator-provided credentials:

```powershell
$env:AUTH_EMAIL = "<operator-email>"
$env:AUTH_PASSWORD_FILE = "<secure-temp-password-file>"
$env:SECRET_ROTATION_ATTESTED_AT = "<real-rotation-iso-timestamp>"
$env:SECRET_ROTATION_ATTESTED_SCOPES = "<explicit-rotated-scopes>"
npm run go-live:validate
```

Rules: do not paste secret values into chat/docs/logs; do not set
`SECRET_ROTATION_ATTESTED_*` before real provider rotation and old-value
revocation; do not run deploy or migrations from this checklist without an
approved window and backup.

## 2026-07-14 Go-Live Preflight Automation

Scope: added a non-secret public/static go-live preflight so operators and
parallel workers can validate deploy health without needing user passwords or
claiming provider-secret rotation.

Changes:

- Added `npm run go-live:preflight`.
- Added `scripts/go-live-preflight.mjs`.
- The preflight runs public build/version, TLS, public HTTP/CORS smoke,
  versioned secret scan, example env contract validation, migration file
  validation and the operator rotation plan.
- The preflight intentionally does not replace `npm run go-live:validate`.
  It prints the remaining private gates: authenticated smoke, runtime
  `production:check`, runtime `db:migration:status`, real provider-side secret
  rotation attestation, provider-origin Woovi paid callback evidence, and
  provider-origin WhatsApp inbound plus Sofia outbound evidence.

Validation:

- `node -c scripts/go-live-preflight.mjs`: OK.
- `npm run go-live:preflight`: OK.
- `npm run smoke:version`: OK, public API build `55b6fee0c590`.
- `npm run smoke:public`: OK, 21/21.
- `npm run lint`: OK.

## 2026-07-14 Mobile Native Architecture Decision

Scope: formalized the Android/iOS gap identified by the finalization audit.

Evidence:

- Current production mobile capability was PWA/web install plus backend Sofia
  `mobile_app` channel support. Nota F0-B7: o canal `mobile_app` saiu do
  produto (rota `POST /api/sofia/app/message` removida e provedor `mobile_app`
  retirado do CHECK de `channel_routing`); a superfície mobile da v1 é só o PWA.

Decision:

- Added `docs/mobile-native-adr.md`.
- Business rules remain API-first in the backend; mobile must reuse shared API
  contracts and cannot fork Auth, Billing, License, Sofia or tenant logic.

Remaining mobile work:

- Extract shared API contracts.
- Implement secure mobile auth/session storage.
- Add mobile license/billing/Sofia flows.
- Add Android/iOS build, device smoke and store release runbooks.

## 2026-07-15 Mobile Contracts Foundation

Scope: mobile API contracts foundation only. No native app scaffold, backend
runtime route, Auth/Billing/Sofia business logic, provider config, env value,
database data or secret was changed.

Evidence:

- Audited current web API clients, frontend schemas, backend Auth SDK candidate,
  OpenAPI artifacts and existing mobile docs.
- Added `docs/mobile-api-contract-initial.md` with the initial shareable
  Auth/API-envelope baseline.
- Added `docs/mobile-contracts-foundation-adr.md` recording why
  `packages/api-client` should be extracted in a dedicated package-boundary
  slice instead of copied now.
- Updated `docs/mobile-native-adr.md` so shared API contracts are extracted
  before `apps/mobile` is created.

Decision:

- Do not claim native mobile delivery yet.
- Initial candidate for `packages/api-client` is Auth plus canonical API
  envelope from `backend/packages/frontend-sdk`.

Validation:

- `npm run security:secrets`: OK, no versioned secrets detected.

Remaining mobile work:

- Add workspace ownership for `packages/*`.
- Move, not copy, `backend/packages/frontend-sdk` into `packages/api-client`.
- Point contract tests at the package entrypoint.
- Run root/backend type checks and package Auth SDK tests.

## 2026-07-14 POS Integration Outbox Diagnostic Gate

Scope: reinforced the POS integration outbox release gate without pretending
stock or finance side effects are already production-ledger safe.

Evidence:

- `backend/api/src/pos/pos.repository.ts` creates pending outbox rows for sale
  inventory, sale finance, cancellation inventory reversal and cancellation
  finance reversal.
- `backend/api/src/pos/pos.integration-outbox.ts` remains explicitly
  diagnostic-only while canonical inventory and finance ledgers do not exist.
- The regression now covers pending, failed, processed and unknown integration
  rows, verifies all blocker codes, and asserts that rows must not be marked
  processed until real inventory/finance contracts commit the side effect.

Validation:

- `npm --prefix backend run test -- tests/pos-core.test.ts`: OK, 3/3.
- `npm --prefix backend run typecheck`: OK.

## 2026-07-14 Production Module Gating Audit

Scope: documented frontend/API-mode gating so incomplete modules are not exposed
as working production features.

Confirmed intentionally blocked because no complete backend contract exists:

- Fiscal: `/fiscal`.
- Credit: `/credito`.
- Developers: `/developers`.
- DZ Sign: `/sign` and public signature route contract.

Confirmed blocked despite generic or partial backend support:

- Agents: generic `/api/agents` exists, but execution/orchestration is not
  production-complete.
- Financial Documents: generic `/api/financial-documents` exists, but fiscal
  finance domain is not complete.
- Knowledge Base: generic `/api/knowledge` exists, but KB/RAG management is not
  complete.

Admin status:

- Legacy `/admin/*` sections are gated in API mode when backed only by local or
  pending contracts.
- Modern `/admin-master/*` uses `/api/platform/*` for the real platform console.
- `/admin-master/ai-memory` remains a placeholder until a dedicated
  `/api/platform/ai-memory` contract exists.

Release rule:

- Do not ungate these modules until each has tenant-aware backend contracts,
  permissions, audit, tests and route smoke evidence.

Follow-up hardening:

- `scripts/public-version-smoke.mjs` now treats root `package.json` and
  `package-lock.json` as non-API runtime paths for API build matching. This
  prevents false failures when a commit only adds root operational scripts and
  does not change backend runtime code.
- `e2e/smoke.spec.ts` now creates the destructive public Starter signup smoke
  with a cleanup-allowed `e2e+...@dz23.com.br` address instead of the previous
  `starter-e2e+...@teste.com.br` pattern.
- Validation after follow-up:
  - `node -c scripts/public-version-smoke.mjs`: OK.
  - `node -c scripts/go-live-preflight.mjs`: OK.
  - `npm run smoke:version`: OK, non-API runtime-ahead accepted for local
    commit ahead of deployed API build.
  - Focused checkout tests: OK, 14/14.
  - `npm run lint`: OK.
  - `npm run typecheck`: OK.
  - `npm run go-live:preflight`: OK.

## Baseline

| Field                   | Value                                                                                                                                                                                                                                                                            |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local repository        | `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`                                                                                                                                                                                                                       |
| Remote                  | `https://github.com/lmpradodz23-design/dz23-ia.git`                                                                                                                                                                                                                              |
| Branch                  | `main`                                                                                                                                                                                                                                                                           |
| Baseline commit         | `ef8f2881add8199b21d96527f7785aed40fc4ebe`                                                                                                                                                                                                                                       |
| Latest finalized commit | `40e8df8df0ea3a754e55c2037ae8e5b72ebcc6c9`                                                                                                                                                                                                                                       |
| Package manager         | `npm`                                                                                                                                                                                                                                                                            |
| Root install            | `npm install`                                                                                                                                                                                                                                                                    |
| Backend install         | `npm --prefix backend install`                                                                                                                                                                                                                                                   |
| Root validation         | `npm run typecheck`, `npm run lint`, `npm run build`, `npm run test`, `npm audit --omit=dev`                                                                                                                                                                                     |
| Backend validation      | `npm --prefix backend run typecheck`, `npm --prefix backend run lint`, `npm --prefix backend run build`, `npm --prefix backend run test`, `npm --prefix backend run security:secrets`, `npm --prefix backend run db:migration:validate`, `npm --prefix backend audit --omit=dev` |
| Runtime validation      | `npm run production:check`, `npm --prefix backend run db:migration:status`, public health/live/ready/version, authenticated smoke                                                                                                                                                |

## 2026-07-14 Current Runtime Cut

- Runtime deploy refresh: API and frontend confirmed on commit
  `21ef55e0a57fb9d1d584a025c716c2a6abda57f0`.
- Public safe smoke on commit `21ef55e`: OK, 7/7 (`health`, `live`,
  `ready`, `version`, billing plans, Starter safe validation, Woovi return URL
  sanitization).
- Runtime `production:check`: OK with warnings
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime migrations: `pending=0`, `applied=22`, `total=22`.
- Frontend go-live UX pass after agent audit:
  - dashboard quick action "Abrir Sofia" now routes to `/sofia`;
  - inventory movement reason is forwarded through hooks to the service;
  - documents page now explicitly presents metadata/reference management while
    upload/download/share remains blocked until the storage document contract is
    implemented.
- Local validation for the UX pass: `npm run typecheck` and focused tests
  `src/services/inventory.service.test.ts` plus
  `src/lib/__tests__/navigation.test.ts` passed.

- API deployed commit: `40e8df8df0ea3a754e55c2037ae8e5b72ebcc6c9`.
- Frontend deployed commit: `40e8df8df0ea3a754e55c2037ae8e5b72ebcc6c9`.
- Latest code-finalization commits on `main`: `2b75f34b4cb74117a9da51972907b5e45d938ebb`, `6c47e0e4aacce80b285df709674867989ef6f05a`, `40e8df8df0ea3a754e55c2037ae8e5b72ebcc6c9`, and `85759be`.
- Public frontend checks: `https://dz23.com.br`, `https://www.dz23.com.br`, and `https://app.dz23.com.br`: HTTP 200.
- Runtime API checks: `/api/health`, `/api/live`, `/api/ready`, `/api/version`, `/api/billing/plans`: HTTP 200.
- Runtime `production:check`: OK, with warnings `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime migrations: `pending=0`, `applied=21`, `total=21`.
- TLS checks: `dz23.com.br`, `www.dz23.com.br`, `app.dz23.com.br`, and `api.dz23.com.br` have valid Let's Encrypt certificates expiring between 2026-09-29 and 2026-10-03.
- CORS checks: allowed origins include `https://dz23.com.br`, `https://www.dz23.com.br`, `https://app.dz23.com.br`, the configured Lovable preview, `http://localhost:8080`, and `http://localhost:5173`; `https://attacker.example` receives no `Access-Control-Allow-Origin`.
- Public safe smoke on deployed commit `40e8df8`: OK, 7/7.
- Route audit on deployed commit `40e8df8`: OK, 1 marketing route, 5 public app routes, 43 authenticated routes, 19 Admin Master routes, 0 findings, 0 blocking findings.
- Production E2E smoke with Admin Master credentials on deployed commit `40e8df8`: OK, 4 passed and 1 destructive Starter signup test intentionally skipped.
- Authenticated user checks:
  - `adm@dz23.com.br`: login, `/api/auth/me`, `/api/auth/sessions`, and `/api/license/status` OK; effective role `platform_owner`; platform admin permission present.
  - `teste@teste.com.br`: login, `/api/auth/me`, `/api/auth/sessions`, and `/api/license/status` OK; effective role `operator`; platform admin permission absent.
- Meta WhatsApp webhook smoke: handshake token accepted with challenge echo, wrong verify token rejected with 403, signed POST accepted with queued dispatch, invalid signature rejected with 401.
- Evolution WhatsApp smoke: authenticated `messages.upsert` payload accepted with `status=queued`, `provider=native`, `channelProvider=evolution`, and `dispatchedMessages=1`.
- Local validation after this cut: root `typecheck`, `lint`, `build`, focused frontend tests (`PlanCard`, `CheckoutPage`, `checkout-page.helpers`, `LoginPage`, `billing-api-client`: 5 files, 25 tests), `npm audit --omit=dev`; backend `typecheck`, `lint`, `build`, `security:secrets`, `db:migration:validate`, `npm audit --omit=dev`, focused Sofia/WhatsApp tests (`whatsapp-runtime-status`, `sofia-llm-provider-routing`: 2 files, 11 tests), and `env:validate:examples`.

## 2026-07-14 POS Backend Contract + Sofia Observability Cut

Scope: code-finalization pass, deployed automatically to the public API at
commit `fc46d4a3f8ef80167a756a30c638a4cfe8d0ea32`; migration 22 applied in the
production API container.

Changes completed:

- Added dedicated POS database migration
  `20260714010000_pos_core.sql` with cash registers, sales, sale items,
  payments, cash movements, finalize idempotency and sale integration outbox.
- Added backend POS routes under `/api/pos/*`:
  - `GET /api/pos/register/current`
  - `POST /api/pos/registers/open`
  - `POST /api/pos/registers/:id/close`
  - `POST /api/pos/registers/:id/reopen`
  - `GET /api/pos/sales`
  - `POST /api/pos/sales/finalize`
  - `POST /api/pos/sales/:id/cancel`
  - `GET /api/pos/cash-movements`
  - `POST /api/pos/cash-movements`
- Switched frontend POS service from local Zustand persistence to the new REST
  boundary.
- Added POS tests for register lifecycle, idempotent sale finalization,
  cancellation, cash movement calculation and tenant/company isolation.
- Added a regression test proving the frontend auth mapper accepts the
  production `/api/auth/me` contract with `tenantId` and `companyId`.
- Added sanitized Sofia operational logs for Evolution route misses and inbox
  sync failures, without logging tokens, phone numbers, raw payloads or secrets.
- Re-enabled production pending-route guards for modules that still lack a
  complete backend contract: agents, financial documents, credit, device hub,
  developers, DZ Sign and White Label.
- Redirected legacy `/admin/*` routes and Super Admin navigation entries to the
  real `/admin-master/*` REST-backed Platform Console so the local-only legacy
  admin page is not presented as production functionality.
- Added read-only POS integration outbox diagnostics at
  `GET /api/pos/integration-outbox/status`. It intentionally reports blocked
  inventory/finance contracts instead of marking effects processed without a
  real stock ledger or finance ledger.

Validation:

- `npm --prefix backend run typecheck`: OK.
- `npm --prefix backend run lint`: OK.
- `npm --prefix backend run build`: OK.
- `npm --prefix backend run test -- tests\pos-core.test.ts tests\public-sofia-channels.test.ts tests\sofia-enterprise.test.ts`: OK, 3 files and 38 tests.
- `npm --prefix backend run db:migration:validate`: OK, `valid=true`, `migrationCount=22`.
- `npm --prefix backend run security:secrets`: OK, no versioned secrets detected.
- `npm run typecheck`: OK.
- `npm run lint`: OK.

## 2026-07-15 Frontend Self-Service CTA Final Audit

Scope: public landing/register/checkout/billing card UX only. No backend,
RBAC, billing provider or Admin Master route code changed.

Problem:

- Public acquisition needed a final guard against manual sales CTAs returning
  to the Starter/free and paid checkout paths.

Evidence:

- Static scan of scoped frontend surfaces found legacy/manual sales phrases only
  inside regression assertions, not active production copy.
- Public routes remain separate from authenticated app routes:
  `/checkout`, `/pricing/checkout`, `/checkout/success` and `/checkout/cancel`
  are public; `/admin-master/*` remains inside the authenticated app shell and
  PlatformShell gate.

Correction:

- Reworded the landing contact block and mobile nav from generic contact/handoff
  framing to optional support while keeping Starter and paid checkout CTAs as
  the primary path.
- Hardened public smoke and register tests to fail if links/buttons reintroduce
  `vendedor`, `vendas` or `contato comercial` as acquisition CTAs.

Impact:

- Starter remains routed to `/checkout?plan=starter&cycle=monthly`.
- Professional and Business remain routed to provider checkout.
- Enterprise remains fail-closed unless `/api/billing/plans` exposes a real
  configured checkout cycle.

Validation:

- `npm run test -- src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/components/billing/PlanCard.test.tsx src/features/billing/checkoutEligibility.test.ts -- --runInBand`:
  OK, 4 files / 15 tests passed.
- `npm run typecheck`: OK.
- `npx playwright test e2e/smoke.spec.ts --project=chromium --grep "public self-service entry points" --reporter=list`:
  blocked before test execution; Playwright timed out waiting 120000ms for the
  configured webServer.

Residual risk:

- Full browser E2E did not execute in this pass because the configured
  Playwright webServer did not become ready within its timeout. The strengthened
  smoke assertions are covered when the public smoke suite is executed against a
  ready target environment.
- `npm run build`: OK.
- `npm run test -- --run src\services\auth\auth-mappers.test.ts src\services\providers\RestProvider.test.ts src\features\platform-admin\PlatformAdminRepository.test.ts`: OK, 3 files and 8 tests.
- `npm run test -- --run src\lib\__tests__\navigation.test.ts src\pages\auth\LoginPage.test.ts`: OK, 2 files and 8 tests.
- Runtime `npm run db:migration:run`: OK, `20260714010000_pos_core.sql`
  applied in 119ms.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.
- Runtime `npm run production:check`: OK, with warnings
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.

Remaining before runtime declaration:

- Implement/process the POS integration outbox for stock and finance side
  effects, or explicitly keep it as asynchronous pending work in operations.
- Run authenticated browser smoke for `/pos` after deploy and migration.
- Run real customer-message WhatsApp smoke after the extra Sofia observability
  logs are deployed.

## 2026-07-14 Previous Runtime Cut

- API deployed commit: `5ef799a61a71a67127106ba388d191c6cb1ff922`.
- Frontend deployed commit: `5ef799a61a71a67127106ba388d191c6cb1ff922`.
- Runtime API checks: `/api/health`, `/api/live`, `/api/ready`, `/api/version`, `/api/billing/plans`: HTTP 200.
- Runtime `production:check`: OK, with only `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime migrations: `pending=0`, `applied=21`, `total=21`.
- Public safe smoke: OK, 7/7.
- Route audit with authenticated Admin Master credentials: OK, 43 authenticated routes and 19 Admin Master routes, 0 findings.
- Production E2E smoke: OK, 4 passed, 1 Starter destructive signup test intentionally skipped.
- Meta signed webhook smoke: OK, HTTP 200, queued dispatch.
- Meta real-message smoke: Evolution sent a real WhatsApp message to the configured Meta phone number, and Evolution emitted `messages.update`; no Meta inbound webhook reached the backend during the observation window. Graph lookup confirmed the configured Meta phone number and WABA subscription, but the phone number code verification status is `EXPIRED`.
- `cerebrosofia.dz23.com.br`: restored to HTTP 200 by restarting `cerebrosofia-app` and setting restart policy `unless-stopped`.
- `ia.dz23.com.br`: changed from broken 503/no backend to a temporary 307 redirect to `https://cerebrosofia.dz23.com.br/`, avoiding public exposure of Ollama.
- Ollama runtime diagnostics: OK, provider configured, model `qwen2.5:0.5b`, live generation OK.

## Status Legend

- `not audited`: not inspected in this finalization pass.
- `incomplete`: implementation/evidence is missing.
- `in progress`: active work in current wave.
- `blocked`: cannot be completed without external provider/manual action.
- `implemented`: code exists, not fully validated.
- `tested`: automated tests pass locally.
- `locally validated`: local validation passed.
- `staging validated`: controlled runtime validation passed.
- `production validated`: production runtime validation passed.

## Wave Tracker

| Wave | Area                 | Requirement                                                | Initial state                                                                           | Current action                                                                                                | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Status               | Pending                                                                                                                                                                                                                    | Risk   |
| ---- | -------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1    | Base critical        | Git, package manager, scripts and clean worktree confirmed | clean `main` at `ef8f288`                                                               | captured baseline                                                                                             | `git status --short` empty, npm lockfile present                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | production validated | none                                                                                                                                                                                                                       | low    |
| 1    | Base critical        | Frontend build/test/security baseline                      | previously validated                                                                    | re-run validation before production changes                                                                   | last full local validation passed on 2026-07-12                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | locally validated    | re-run after each code change                                                                                                                                                                                              | medium |
| 1    | Base critical        | Backend build/test/security/migrations baseline            | previously validated                                                                    | re-run validation before production changes                                                                   | last focused backend validation and migration validation passed on 2026-07-12                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | locally validated    | full backend suite is long; use targeted plus runtime gates when needed                                                                                                                                                    | medium |
| 1    | Base critical        | Production health/readiness/migrations                     | API production healthy                                                                  | keep runtime smoke current                                                                                    | `health/live/ready/version=200`, API build `645b3b000097b98d4725c9c505bc6cf774d608d3`, `pending=0`, `applied=21`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | production validated | recheck after deploy                                                                                                                                                                                                       | low    |
| 1    | Security             | Secret scan                                                | versioned secrets scan clean                                                            | keep blocking on committed secrets                                                                            | `security:secrets` passed again on 2026-07-13: no versioned secrets detected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | locally validated    | formal provider rotation attestation                                                                                                                                                                                       | high   |
| 1    | Security             | Secret rotation attestation                                | missing formal attestation                                                              | do not forge; rotate providers and attest after real rotation                                                 | `SECRET_ROTATION_ATTESTATION_MISSING` warning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | blocked              | rotate provider secrets and set attestation envs                                                                                                                                                                           | high   |
| 1    | Multi-tenancy        | Tenant/company/membership auth baseline                    | core flows implemented                                                                  | validate negative isolation in dedicated pass                                                                 | Auth, membership, license smoke exists                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | tested               | add/execute negative tenant-isolation suite                                                                                                                                                                                | high   |
| 2    | Entry and purchase   | Public Starter signup                                      | implemented                                                                             | keep smoke in regression                                                                                      | Public `POST /api/billing/starter/signup` returned 200 and created tenant/company/user/workspace with `planCode=starter`; public landing page no longer contains `Ativar com vendas`; checkout page test confirms Starter workspace creation from the public form without provider payment or sales handoff                                                                                                                                                                                                                                                                                                                                                                                     | production validated | include in route smoke                                                                                                                                                                                                     | low    |
| 3    | Core operation       | CRM/contacts/products/inventory/finance/PDV modules        | app has routes/modules                                                                  | audited service/backend contracts and patched safe REST integration gaps                                      | frontend services now use REST for finance status/sale receivables and inventory movements/stock; focused tests pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | in progress          | PDV dedicated backend contract, inventory metadata persistence, full browser route smoke                                                                                                                                   | high   |
| 4    | Communication        | Meta WhatsApp inbound                                      | backend implemented                                                                     | keep status checks                                                                                            | webhook/signature/subscription configured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | production validated | Meta panel name/code verification                                                                                                                                                                                          | high   |
| 4    | Communication        | Evolution WhatsApp                                         | backend route exists                                                                    | recreated `dz23-default`, restored webhook, generated fresh QR, paired instance, and stabilized echo handling | Runtime `/instance/connectionState` returns `open`; `/webhook/find/dz23-default` points to `/api/webhooks/evolution/whatsapp` with secret header; API build `1504f2b0fa48d6a3ee0011b02a53a95c494ab03e` ignores `messages.update` and `fromMe` echoes; production smoke accepted authenticated Evolution inbound text with `status=queued` and `dispatchedMessages=1`; latest DB log shows inbound `received` and outbound `answered` after the fix                                                                                                                                                                                                                                              | production validated | run a real customer-message smoke from the paired WhatsApp device and monitor delivery logs                                                                                                                                | low    |
| 5    | Sofia                | Ollama provider                                            | service available                                                                       | changed runtime model to a smaller server-compatible model                                                    | API runtime `OLLAMA_MODEL=qwen2.5:0.5b`; API container to Ollama chat returned 200 in 861ms; `production:check` accepts Ollama without external AI secret when `OLLAMA_URL` is configured                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | production validated | keep monitoring latency/quality; upgrade model only after CPU/RAM capacity changes                                                                                                                                         | medium |
| 7    | Documents/platform   | OpenAPI/manuals/runbooks                                   | many docs exist                                                                         | keep current after route changes                                                                              | OpenAPI docs present                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | implemented          | regenerate after API changes                                                                                                                                                                                               | medium |
| 8    | Redesign/UX          | Public/app usability against references                    | broad scope                                                                             | audit current UI before changing                                                                              | not yet audited in this pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | not audited          | route and browser UX audit                                                                                                                                                                                                 | medium |
| 9    | Mobile               | Native iOS/Android apps                                    | requested final scope                                                                   | no validated mobile workspace evidence                                                                        | none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | incomplete           | ADR and mobile implementation plan/build                                                                                                                                                                                   | high   |
| 10   | Security/performance | Headers/CORS/cache/TLS                                     | previously validated                                                                    | re-run smoke when origin/env changes                                                                          | TLS and public smoke previously passed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | production validated | re-run after deploy                                                                                                                                                                                                        | medium |
| 11   | Homologation         | Clean install/E2E/regression                               | partial evidence                                                                        | run wave-specific gates                                                                                       | local and production smokes exist                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | in progress          | full route/E2E matrix                                                                                                                                                                                                      | high   |
| 12   | Production           | Deploy/rollback/go-live                                    | controlled deploy works                                                                 | no production code edits                                                                                      | Coolify/GitHub deploy path validated                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | production validated | formal rollback drill evidence                                                                                                                                                                                             | medium |

## Initial Incompleteness Scan

The initial broad scan for TODO/FIXME/mock/placeholder-style markers produced
expected noise in lockfiles, `.env.example` placeholders, UI input placeholders
and test fixtures. These are not automatically defects.

Wave-1 follow-up:

1. Filtered scan was re-run against production source only.
2. Real UI findings were fixed:
   - Favorites menu no longer shows a disabled `Fixar (em breve)` action; it now pins/unpins and persists ordering.
   - WhatsApp connection modal no longer promises unsupported multi-number behavior.
   - Business templates empty state no longer promises future content.
   - Cell phone store skill no longer advertises IMEI lookup as available.
3. Remaining filtered scan hits are Brazilian phone-number mask examples containing `X`, not incomplete product behavior.

Validation after these fixes:

- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run build`: OK.
- `npm run test`: OK, 29 files and 89 tests.
- `npm run verify:production-bundle`: OK.
- `npm audit --omit=dev`: OK, 0 vulnerabilities.

Deployment evidence:

- Commit `420fa1fd6b51744e4de3537542e1c44715617c7d` was pushed to `origin/main`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:420fa1fd6b51744e4de3537542e1c44715617c7d`.
- API container image: `ilpq1qfz496ec30yng1eg14g:420fa1fd6b51744e4de3537542e1c44715617c7d`.
- `npm run smoke:public`: OK, 21/21.
- `npm run smoke:tls`: OK for `www.dz23.com.br`, `dz23.com.br`, and `api.dz23.com.br`.
- `npm run smoke:version`: OK, API build matches `420fa1fd6b51`.
- Public `GET /api/health`, `/api/live`, `/api/ready`, `/api/version`: 200.
- Runtime `npm run production:check`: OK with only `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Runtime `npm run db:migration:status`: `pending=0`, `applied=20`, `total=20`.
- `npm run audit:routes` with Admin Master credentials: OK.
  - Marketing routes: 1/1.
  - Public app routes: 5/5.
  - Authenticated routes: 43/43.
  - Admin Master routes: 19/19.
  - Findings: 0.
- `npm run smoke:e2e:prod` with Admin Master credentials: OK, 4/4.
  - Login page without seeded auth: OK.
  - Login, API session checks, core routes and logout: OK.
  - Billing/license dashboard, checkout redirect and controlled portal state: OK.
- Operational test user `teste@teste.com.br` was confirmed as an active non-master operator on the Enterprise plan with no expiration using the official `test-user:upsert` command.
- Runtime checks after E2E:
  - `npm run production:check`: OK with only `SECRET_ROTATION_ATTESTATION_MISSING` warning.
  - `npm run db:migration:status`: `pending=0`, `applied=20`, `total=20`.

Additional WhatsApp/Sofia stabilization:

- Commit `c083a2f0fcbfb86f9f20f60ed00030de6eabe93d` was pushed and deployed to the API.
- Evolution webhook now treats authenticated non-message events as controlled no-op events instead of returning retry-inducing `400` errors.
- Focused test `public-sofia-channels.test.ts`: OK, 7/7.
- Backend validation for the fix:
  - `npm run typecheck`: OK.
  - `npm run lint`: OK.
  - `npm run build`: OK.
  - `npm run security:secrets`: OK.
  - `npm run db:migration:validate`: OK, 20 migrations.
- Production validation after deploy:
  - Public `GET /api/health`, `/api/live`, `/api/ready`, `/api/version`: 200.
  - Runtime `npm run production:check`: OK with only `SECRET_ROTATION_ATTESTATION_MISSING` warning.
  - Runtime `npm run db:migration:status`: `pending=0`, `applied=20`, `total=20`.
  - Authenticated Evolution non-message webhook smoke: `200`, `status=skipped`, `reasonCode=SOFIA_EVOLUTION_EVENT_IGNORED`.
- Meta WhatsApp runtime:
  - Graph API phone number read check: OK.
  - WABA `subscribed_apps`: OK, count 1.
  - Public webhook handshake: OK, challenge matched.
  - Signed simulated webhook: accepted and normalized, but outbound delivery failed with `WHATSAPP_GRAPH_REQUEST_FAILED`, expected for simulated inbound outside a real customer WhatsApp session window.
- Evolution runtime:
  - Default instance `dz23-default` is currently `connecting`, not `open`.
  - Delivery through Evolution remains pending until the WhatsApp device is paired/scanned and the instance state becomes `open`.

## Current External Blockers

| Blocker                              | Type                           | Current impact                                                                                                          | Required action                                                                                      |
| ------------------------------------ | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Formal secret rotation attestation   | security governance            | prevents unrestricted public go-live claim                                                                              | rotate exposed provider secrets, revoke old values, set attestation envs                             |
| Real WhatsApp customer-message smoke | provider connection            | backend/Evolution route is production validated, but unrestricted launch still needs a real customer-message path proof | send real inbound from paired WhatsApp, confirm Sofia response, outbound delivery and sanitized logs |
| Meta WhatsApp panel status           | provider/business verification | may limit official WhatsApp production behavior                                                                         | complete Meta verification/name/code flow in Meta panel                                              |
| Frontend route smoke final cut       | QA/release                     | prior route/E2E smokes exist, but final commit `645b3b0` needs a current route smoke record                             | re-run `npm run audit:routes` and `npm run smoke:e2e:prod` with secure credentials                   |
| Backup/DR final evidence             | operations                     | prevents confident rollback/restore claim                                                                               | record current backup execution and non-production restore rehearsal/RPO/RTO evidence                |

## Billing/Onboarding Backend Pass

Date: 2026-07-14.

Scope: backend Billing/Onboarding only. No frontend visual files, real secrets or
real migrations were changed.

Validated contracts:

- Starter self-service uses `POST /api/billing/starter/signup`, provisions
  tenant, company, pending owner, tenant/company owner memberships, workspace,
  active Starter subscription/license source and first-access onboarding without
  Stripe/Woovi checkout or assisted-sales dependency.
- Paid public checkout uses `POST /api/billing/checkout/public-session`, accepts only
  paid self-service plans, validates return origins, creates a provider session
  through the active gateway, and carries provisioning metadata for Stripe/Woovi
  webhook activation.
- Reused `pending` owners are now restricted to the latest self-service
  tenant/company memberships before onboarding completion, preventing ambiguous
  multi-tenant ownership during automatic signup retries or repeated checkout.

Validation:


Remaining blocker:


## Core CRM, Produtos, Estoque, Financeiro e PDV Pass

Date: 2026-07-13.

Scope: Agent 2 audited only CRM, contacts, products, inventory, finance and POS contracts/telas/services. Auth, Billing, License, Sofia and global frontend shell were not changed.

| Module        | Status              | Evidence                                                                                                                                                                                                    | Remaining blocker                                                                                                                                 |
| ------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contacts      | partial             | Frontend route `/contacts` uses `useContacts` -> `contactsService` -> REST `/api/contacts`; backend registers resource through `workspace_records` with tenant/company scope and write permission checks.   | generic JSONB record, not a dedicated contacts schema/table/RLS policy yet                                                                        |
| CRM/Funnel    | partial             | Frontend route `/crm` uses `pipelineService`; deals are persisted through REST `/api/deals`; Kanban stage adapter normalizes columns and writes moves through PATCH.                                        | generic deals record; no dedicated pipeline/stage constraints, SLA automation or kanban ordering contract                                         |
| Products/SKU  | partial             | Frontend route `/products` uses REST `/api/products`; added response schema validation for products.                                                                                                        | no dedicated SKU uniqueness, stock reservation or product/inventory transaction constraint                                                        |
| Inventory     | partial             | `/api/inventory` exists via workspace records; service now persists movements through REST and updates product stock through REST instead of local-only store; focused tests added.                         | inventory metadata still local-only; stock + movement update is not atomic until a backend inventory transaction endpoint/migration exists        |
| Finance/AP/AR | partial             | `/api/finance` exists via workspace records; status changes and PDV receivables now use REST provider; added response schema validation and focused tests.                                                  | categories/cost centers remain local-only; no dedicated accounts payable/receivable schema, ledger, reconciliation or payment collection provider |
| POS/Cash      | placeholder/partial | UI is feature-rich, but service state remains local Zustand; it orchestrates inventory/finance side effects after sale. Backend has no `/api/pos`, `/api/cash-registers` or transaction-safe sale endpoint. | requires migration/product decision for cash registers, sales, payments, cancellations, idempotency and atomic stock/finance writes               |

Validation in this pass:

- `npm run test -- src/services/finance.service.test.ts src/services/inventory.service.test.ts`: OK, 4/4.
- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run build`: OK.

Production-safe patches applied:

- `src/services/inventory.service.ts`: inventory movements and stock updates now call REST providers; list/filter uses backend data.
- `src/services/rest-contracts.ts`: added minimal Zod contracts for products, CRM deals, finance and inventory responses.
- `src/services/finance.service.test.ts` and `src/services/inventory.service.test.ts`: focused regression tests for the integration fixes.

DoD before exposing Core CRM/Finance/PDV broadly:

1. Add dedicated backend contracts/migrations for POS sale transaction, cash register lifecycle, inventory movements, product stock, finance ledger and taxonomy.
2. Enforce tenant/company isolation at DB/RLS or repository level for the dedicated tables, not only generic route scope.
3. Add idempotency keys for POS sale finalization/cancellation and financial posting.
4. Add integration tests proving sale -> stock movement -> finance receivable commits atomically or rolls back together.
5. Run authenticated browser route smoke for `/contacts`, `/crm`, `/products`, `/inventory`, `/finance` and `/pos`.

## 2026-07-15 Operational Modules Audit - CRM, Finance, POS, Products

Scope: audited CRM, contacts, products, inventory, finance, POS, tasks and calendar entry points/services/backend contracts. Auth, Billing, Sofia, infra and secrets were not changed.

| Module          | Current persistence type                                                                                                  | Go-live status                            | Blocker                                                                                                                                                                  |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contacts        | REST `DataProvider.contacts` -> `/api/contacts` -> tenant/company-scoped `workspace_records`                              | Controlled                                | Generic JSONB record only; no dedicated contacts table, uniqueness rules, merge/audit workflow or DB-level RLS evidence beyond repository/route scope.                   |
| CRM / Deals     | REST `pipelineService` -> `/api/deals` -> `workspace_records`, with frontend Kanban stage adapter                         | Controlled                                | No dedicated deal/stage/order contract, SLA automation, kanban ordering persistence or pipeline constraints.                                                             |
| Products / SKU  | REST `DataProvider.products` -> `/api/products` -> `workspace_records`                                                    | Controlled                                | No dedicated product/SKU schema, SKU uniqueness, reservation model or atomic stock coupling.                                                                             |
| Inventory       | Movements via REST `/api/inventory`; stock patch updates product through REST; metadata fail-closed in API mode           | Blocked for final inventory               | Product stock update + movement create are not atomic; min stock/cost/supplier metadata has no REST contract and intentionally rejects local tenant storage in API mode. |
| Finance / AP/AR | Invoices via REST `/api/finance`; status changes and POS receivables call REST provider; taxonomy fail-closed in API mode | Controlled                                | Categories/cost centers have no REST contract; no dedicated ledger, reconciliation, collection-provider posting or transactional tie to POS/inventory.                   |
| POS / Cash      | Dedicated backend tables/routes `/api/pos/*` with idempotent sale finalization and diagnostic integration outbox          | Controlled, not final operational closure | Sale commits are real, but inventory/finance side effects remain diagnostic outbox only until canonical backend contracts/processors exist.                              |
| Tasks           | REST `DataProvider.tasks` -> `/api/tasks` -> `workspace_records` through generic entity hooks                             | Controlled                                | Generic task records only; no dedicated assignment/reminder/calendar SLA backend.                                                                                        |
| Calendar        | REST `DataProvider.calendar` -> `/api/calendar` -> `workspace_records` through generic entity hooks                       | Controlled                                | Generic appointment records only; WhatsApp/team/module side actions are not transactionally coupled to appointment persistence.                                          |

Buttons/forms checked:

- Contacts, Products, Tasks and Calendar create/edit/delete flows call TanStack Query hooks backed by `DataProvider` services, not direct local tenant stores.
- CRM Kanban create/move/update flows call `pipelineService` and write to `/api/deals`.
- Finance create/edit/delete/status flows call REST-backed service methods; charge sending intentionally fails with `FINANCE_CHARGE_PROVIDER_UNAVAILABLE` until a backend provider exists.
- Inventory movement buttons call REST-backed movement/product updates; metadata modal is a known API-mode blocker rather than silent local-only persistence.
- POS open/close/reopen/finalize/cancel/cash movement flows call `/api/pos/*`; suspend/orcamento actions remain local UI reservations and must not be treated as persisted orders.

Evidence files:

- Frontend pages/services: `src/pages/ContactsPage.tsx`, `src/pages/CrmKanbanPage.tsx`, `src/pages/ProductsPage.tsx`, `src/pages/InventoryPage.tsx`, `src/pages/FinancePage.tsx`, `src/pages/PosPage.tsx`, `src/pages/TasksPage.tsx`, `src/pages/CalendarPage.tsx`, `src/services/providers/RestProvider.ts`, `src/services/hooks/index.ts`, `src/services/hooks/createEntityHooks.ts`, `src/services/contacts.service.ts`, `src/services/products.service.ts`, `src/services/pipeline.service.ts`, `src/services/inventory.service.ts`, `src/services/finance.service.ts`, `src/services/tasks.service.ts`, `src/services/calendar.service.ts`, `src/services/pos.service.ts`.
- Backend contracts: `backend/api/src/plugins/public-workspace-records.ts`, `backend/api/src/workspace-records/workspace-records.types.ts`, `backend/api/src/routes/workspace-records/workspace-records.handlers.ts`, `backend/api/src/plugins/public-pos.ts`, `backend/api/src/routes/pos/pos.handlers.ts`, `backend/api/src/pos/pos.repository.ts`, `backend/api/src/database/migration/scripts/20260705020000_workspace_records.sql`, `backend/api/src/database/migration/scripts/20260714010000_pos_core.sql`.
- Tests already covering the audited contracts: `backend/tests/workspace-records.test.ts`, `backend/tests/pos-core.test.ts`, `src/services/finance.service.test.ts`, `src/services/inventory.service.test.ts`, `src/pages/tasks-page.helpers.test.ts`.

Next safe patches:

1. Implement dedicated backend inventory transaction endpoint/table for stock + movement + metadata before claiming inventory final.
2. Implement finance taxonomy/ledger contracts and connect POS outbox processors to inventory/finance with idempotent processing.
3. Add authenticated route smoke for `/contacts`, `/crm`, `/products`, `/inventory`, `/finance`, `/pos`, `/tasks` and `/calendar` after the backend contracts above.

### 2026-07-15 POS Outbox Idempotency Increment

Scope: backend POS side-effect readiness only. No Auth, Billing, Sofia, frontend, secrets or deployment config changed.

Patch applied:

- Added nullable `effect_key` to `pos_sale_integration_outbox` with a partial unique index for non-null keys.
- POS sale finalization now writes deterministic effect keys for `inventory` and `finance` outbox rows.
- POS sale cancellation now writes deterministic effect keys for `inventory_reversal` and `finance_reversal` rows.
- Added a focused test proving effect keys are stable per tenant/company/sale/integration and distinct across forward/reversal effects.

Current status:

- Improved: future POS outbox processors can use `effect_key` as the canonical idempotency key and cannot create duplicate new keyed effects for the same sale/integration.
- Still blocked: no inventory ledger/stock transaction processor and no finance ledger/receivable processor exist yet, so outbox mode remains diagnostic until those canonical backend contracts are implemented.

### 2026-07-15 POS Inventory Outbox Readiness Increment

Scope: backend POS inventory outbox readiness only. Finance, Auth, Billing, Sofia, frontend, secrets and deployment config were not changed.

Patch applied:

- Added an inventory-only processing readiness plan to the POS outbox diagnostic.
- The plan filters only pending `inventory` and `inventory_reversal` rows, validates non-empty `effect_key`, rejects duplicate effect keys, validates item payload quantities and prepares deterministic candidate effects.
- The plan remains `canProcess=false` / `mode=contract_missing`; it does not mark outbox rows as processed and does not mutate stock.

Current status:

- Safe preparation exists for a future idempotent inventory processor using `effect_key`.
- Still blocked: no canonical backend inventory movement/stock transaction table or repository exists. The generic `workspace_records` inventory/product APIs remain insufficient for POS side effects because stock movement and product balance updates are not atomic.

Validation:

- `npm --prefix backend run test -- tests/pos-core.test.ts`
- `npm --prefix backend run typecheck`

## Next Immediate Wave-1 Actions

1. Run filtered incompleteness scan for production source only.
2. Run route audit and production bundle verification.
3. Re-run backend/frontend validation after any fix.
4. Do not deploy code unless local validation is green.

## Frontend Self-Service Checkout Deployment

Date: 2026-07-14.

Scope: frontend deployment and production smoke after removing assisted-sales
dependency from public self-service checkout UX.

Commit deployed:

- `bb31c852baf7f9776f49d6f2a1ace0a5aac37602`

Confirmed changes in production:

- `/auth/register` now exposes Starter, Professional, Business and Enterprise
  as self-service plan choices.
- Starter remains free self-service onboarding through the backend signup flow.
- Paid plans continue through checkout.
- Sales/support copy is optional support, not a required activation path.
- Public bundle no longer contains the old mandatory sales CTA strings checked
  by the smoke.

Deployment evidence:

- Coolify frontend app `dz23-ia:main-lplf1bpjzgj7rb5ksyp6c1p3` redeployed
  successfully and reported deployment `Finished`.
- `npm run smoke:tls`: OK for `www.dz23.com.br`, `dz23.com.br` and
  `api.dz23.com.br`.
- `npm run smoke:version`: OK, API build `bb31c852baf7`.
- Browser smoke for `https://dz23.com.br/auth/register`: OK,
  `hasEnterprise=true`, `hasOldSalesText=false`, `hasNewSupportText=true`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run smoke:public`: OK, 21/21, including Lovable and localhost CORS
  preflight origins.
- `npm run smoke:e2e:prod`: OK, 4 passed and 1 skipped. The skipped case is
  the public signup browser path gated by its explicit E2E flag; authenticated
  login, API session checks, billing/license dashboard, checkout redirect,
  controlled portal state, marketplace persistence and logout passed.
- `npm run smoke:e2e:prod` with `E2E_RUN_PUBLIC_SIGNUP=true`: OK, 5/5. This
  included the public Starter signup browser flow, which created a free
  workspace without requiring sales contact.
- Authenticated WhatsApp runtime status: OK. Evolution was configured and
  connected with state `open`; native Sofia fallback was enabled and reported
  it can reply without n8n.
- Authenticated WhatsApp outbound test through Evolution: OK, `status=sent`
  with a provider message id returned.
- Authenticated Sofia native chat contract: OK, `provider=native`,
  `replyCount=1`, reply text present.
- Focused backend tests for WhatsApp/Sofia channels: OK, 4 files and 43 tests.
- `npm run audit:routes` with `ROUTE_AUDIT_AUTH=false`: OK, 0 findings and
  0 blocking findings across marketing and public app routes.

Remaining blockers before declaring final public go-live:

- Formal secret rotation attestation is still required in the runtime security
  gate after actual provider-side rotations.
- Real customer-initiated WhatsApp inbound response still needs provider-origin
  evidence from an actual customer message reaching the webhook and Sofia
  replying automatically. Outbound via Evolution and native Sofia chat are now
  validated.

## Runtime Stabilization Pass

Date: 2026-07-14.

Scope: production runtime verification after the go-live frontend action fixes
and backend/user stabilization cycle.

Commit deployed:

- `e9da97fb1c313efb270dbcbc1a9cbdb5087c84de`

Confirmed runtime status:

- API and frontend containers were replaced by the Coolify rolling update and
  are serving build `e9da97fb1c31`.
- `npm run smoke:version`: OK.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run production:check` inside the API container: OK with warnings only.
- `npm run db:migration:status` inside the API container: pending `0`,
  applied `22`, total `22`.
- Public checks `GET /api/health`, `/api/live`, `/api/ready` and
  `/api/version`: all HTTP 200.

Runtime warnings still open:

- `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`: Enterprise checkout still needs
  `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH` or
  `STRIPE_PRICE_ENTERPRISE_YEARLY` before it can be fully automated.
- `SECRET_ROTATION_ATTESTATION_MISSING`: provider-side rotation attestation is
  still missing for active production scopes. This must be satisfied only after
  real rotation or confirmed safe replacement in the providers.

Accounts and access:

- `adm@dz23.com.br` was upserted as the final platform owner account using the
  official platform owner command. Login and `/api/auth/me` were verified.
- `teste@teste.com.br` was upserted as a regular non-master user with an active
  Enterprise license and no expiry. The originally requested short password was
  rejected by policy, so the authorized strong operational password was used.
- Test user license endpoints confirmed `status=active`, `planCode=enterprise`
  and Enterprise limits/features available. The user is an `operator`, not a
  platform owner.

Starter self-service:

- Public Starter onboarding was verified directly against the production API:
  `/api/billing/starter/signup` returned success and created tenant, company,
  user and email workflow without requiring a sales contact.
- Current frontend source uses the Starter CTA `Criar Starter gratis`; the old
  mandatory sales activation copy was not present in the current source search.

WhatsApp, Evolution and Sofia:

- `npm run infra:diagnostics` inside the API container: OK. Sofia native
  pipeline is available, n8n is optional, Ollama is reachable and Evolution is
  configured.
- Authenticated `/api/whatsapp/status`: Meta and Evolution configured,
  Evolution connected with state `open`, Sofia native enabled, inbound reply
  path available.
- Evolution outbound test through the backend: OK, provider returned sent state
  and message id.
- Simulated Evolution inbound webhook using the configured runtime secret:
  HTTP 200, route resolved, inbound log persisted, async Sofia channel dispatch
  completed and outbound answer was recorded.
- Channel routing has active routes for both `meta_whatsapp` and `evolution`
  with auto-reply enabled for the main DZ23 tenant/company.

Remaining provider-origin evidence required:

- A real customer-origin WhatsApp message must be sent to the connected
  Evolution/Meta number and confirmed in logs as inbound plus Sofia outbound
  answer. Simulated inbound and backend outbound are green, but provider-origin
  evidence is still the final proof.
- Secret rotation and attestation must be completed without forging local
  evidence.

## Register Checkout Availability Gate

Date: 2026-07-14.

Scope: public registration page alignment with live billing checkout
availability.

Commit deployed:

- `3b8d97c12e9809727658bc13a0a607f65b2859c0`

Reason:

- `/auth/register` listed Starter, Professional, Business and Enterprise as
  self-service options. Starter, Professional and Business are currently
  available in production, but Enterprise has no configured Woovi monthly or
  yearly price. The page now reads live `/api/billing/plans` checkout metadata
  before making a plan clickable.

Result:

- Starter remains clickable and creates a free workspace.
- No sales handoff was reintroduced; unavailable checkout now has a controlled
  product state instead of a broken action.

Validation:

- `npm run typecheck`: OK.
- `npm run test -- src/pages/CheckoutPage.test.tsx src/features/billing/checkoutEligibility.test.ts`: OK, 7/7.
- `npm run lint`: OK.
- `npm run build`: OK.
- Coolify deployments for API and frontend finished on commit `3b8d97c`.
- `npm run smoke:version`: OK, public API build `3b8d97c12e98`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run smoke:public`: OK, 21/21.
- Runtime `npm run production:check`: OK with only the existing Enterprise
  price and formal secret-rotation-attestation warnings.
- Runtime `npm run db:migration:status`: pending `0`, applied `22`, total `22`.
- Runtime `npm run infra:diagnostics`: OK. Sofia native available, Ollama
  reachable, Evolution connected/open, n8n optional.

## Provider-Confirmed WhatsApp Actions And Final Runtime Smoke

Date: 2026-07-14.

Scope: remove misleading UI success states for WhatsApp/Sofia actions and
validate the deployed production runtime.

Commits deployed:

- `f566d7799c4e10c0495f74c553aba65ac2f4ea89`
- `c129c97778863eb940b68a494af84723bb9ceb47`

Reason:


Result:

- New WhatsApp conversations only show success after backend thread creation.
- WhatsApp messages only show success after provider/backend confirmation.
- Inbox replies for non-WhatsApp channels fail closed with a clear provider
  message instead of pretending delivery.
- Agenda confirmations only mark the appointment confirmed after the WhatsApp
  provider send succeeds.
- Sofia suggestions no longer register a fake WhatsApp send or confirm an
  appointment; they route the operator to the appropriate module.

Validation:

- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run test -- src/pages/CheckoutPage.test.tsx src/features/billing/checkoutEligibility.test.ts`: OK, 7/7.
- `npm run build`: OK.
- Coolify deployments for API and frontend finished on commit `c129c97`.
- `npm run smoke:version`: OK, public API build `c129c9777886`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run smoke:public`: OK, 21/21.
- Runtime `npm run production:check`: OK with only Enterprise checkout price
  and formal secret-rotation-attestation warnings.
- Runtime `npm run db:migration:status`: pending `0`, applied `22`, total `22`.
- Runtime `npm run production:smoke` with authenticated operator: OK for
  login, `/me`, sessions, license, Sofia chat, refresh, logout and post-logout 401.
- Runtime `npm run production:smoke` with Admin Master and checkout enabled:
  OK for authenticated checkout session creation; portal returned a controlled
  unavailable state because the tested user has no Stripe customer yet.
- Runtime `node dist/scripts/infra-diagnostics.js`: OK. Sofia Enterprise
  enabled, native pipeline available, Ollama live, Evolution connected/open,
  n8n optional and configured.
- `npm run security:secrets`: OK, no versioned secrets detected.
- `npm audit --omit=dev`: OK, 0 vulnerabilities.
- `npm --prefix backend audit --omit=dev`: OK, 0 vulnerabilities.

Remaining provider-origin evidence required:

- Send a real customer-origin WhatsApp message through the connected provider
  number and confirm provider-origin inbound plus Sofia outbound in
  `sofia_conversation_log` and `workspace_records`.
- Complete real secret rotation/attestation before declaring the environment
  fully hardened for unrestricted public launch.

## Finalization Tracker Deploy Validation

Date: 2026-07-14.

Commit deployed:

- `80c33b8e8fda0ed0fb61ca10592e01bf1b179f00`

Scope:

- Documentation tracker deployment and production smoke validation after the
  provider-confirmed WhatsApp/Sofia UI fixes.

Validation:

- Coolify deployments for API and frontend finished on commit `80c33b8`.
- API container image: `ilpq1qfz496ec30yng1eg14g:80c33b8e8fda0ed0fb61ca10592e01bf1b179f00`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:80c33b8e8fda0ed0fb61ca10592e01bf1b179f00`.
- `npm run smoke:version`: OK, public API build `80c33b8e8fda`.
- `npm run smoke:public:safe`: OK, 7/7.
- `npm run smoke:public`: OK, 21/21.
- Runtime `npm run production:check`: OK with only Enterprise checkout price
  and formal secret-rotation-attestation warnings.
- Runtime `npm run db:migration:status`: pending `0`, applied `22`, total `22`.
- `npm run security:secrets`: OK, no versioned secrets detected.
- `npm audit --omit=dev`: OK, 0 vulnerabilities.
- `npm --prefix backend audit --omit=dev`: OK, 0 vulnerabilities.
- Public cache policy spot check: marketing, app and API endpoints returned
  `Cache-Control: no-store`.

Operational status:

- Runtime is healthy for the currently configured self-service Starter,
  Professional and Business paths.
- Secret rotation remains a formal go-live hardening item and must not be
  attested without real provider rotation.

## WhatsApp/Evolution/Sofia Inbound Contract Audit

Date: 2026-07-14.

Scope:


Findings:

- The registered Meta and Evolution webhook code paths already dispatch through
  the native Sofia channel gateway, not through n8n as a critical dependency.
- Backend tests now prove the contract `provider inbound -> Sofia conversation
log -> provider outbound` for both Meta WhatsApp and Evolution.
- The likely reason messages can be answered/logged but not appear in the
  admin panel is the inbox materialization contract: `workspace_records` sync is
  skipped when the resolved `channel_routing` route is not company-scoped, and
  previous code made that skip too quiet.
- If Meta messages do not reach the backend at all, the blocker remains outside
  this local code path: Meta phone/WABA webhook delivery, app subscription,
  code/name verification or provider session state must be verified in runtime.
- If Evolution messages reach `/api/webhooks/evolution/whatsapp` but do not
  answer, the first runtime check is exact `channel_routing.provider='evolution'`
  plus `channel_key=<Evolution instance>` and active route status, followed by
  Evolution instance `open` state and outbound provider response.

Code/Test changes:

- Added sanitized `sofia_inbox_sync_skipped` warning when Sofia cannot sync the
  WhatsApp admin inbox because `workspace_records` is unavailable or the route
  lacks `company_id`.
- Extended Meta webhook test to assert inbound conversation-log persistence
  before checking the Graph outbound send.
- Extended Evolution webhook test to assert inbound conversation-log persistence
  before checking Evolution outbound send.

Validation:

- `npm --prefix backend run test -- tests\meta-whatsapp-webhook.test.ts tests\public-sofia-channels.test.ts tests\sofia-enterprise.test.ts`: OK, 3 files and 45 tests.

Remaining provider-origin evidence required:

- Send a real customer WhatsApp message through the connected provider number.
- Confirm webhook arrival without exposing secrets.
- Confirm matching `sofia_conversation_log` inbound `received` and outbound
  `answered`.
- Confirm `workspace_records` resource `whatsapp` has the tenant/company inbox
  thread.
- Confirm provider outbound id from Meta `wamid...` or Evolution `key.id`.

## Documents/Uploads/Storage Contract Audit

Date: 2026-07-14.

Scope:

- Local audit and frontend guard only. No Auth, Billing or Sofia changes; no
  real migration; no storage secrets printed.

Findings:

- Documents remains metadata/reference only through generic `/api/documents`.
- MinIO/S3-compatible storage core exists with object-key policy, audit events
  and signed URL support, but the registered upload route is internal-only:
  `POST /api/internal/storage/upload`, protected by internal network and
  internal service auth.
- There is no public tenant-facing document contract for upload, download,
  share, object ownership, signed URL issuance or document/file metadata binding.

Changes:

- Documents UI now shows an explicit storage-document warning instead of relying
  only on disabled action tooltips.
- Download and share/send actions remain disabled; reference metadata creation
  remains available.
- Added a focused frontend regression test for this blocked state.

Validation:

- `npm run test -- src/pages/DocumentsPage.test.tsx`: OK, 1 file and 1 test.

Remaining blockers:

- Define and implement a public document storage contract over MinIO with
  tenant/company authorization, upload/download/share permissions, URL TTL
  limits, audit trail, malware/content validation policy and metadata binding to
  `/api/documents`.

## Go-Live Runtime Cut e8f9f58

Date: 2026-07-14.

Scope:

- Runtime verification after deploying commit `e8f9f58303d0` to API and
  frontend. No migrations were applied and no secrets were printed.

Deployment evidence:

- API container image: `ilpq1qfz496ec30yng1eg14g:e8f9f58303d0...`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:e8f9f58303d0...`.
- Public `/api/version` reports build `e8f9f58303d0`.

Validation:

- `npm run go-live:preflight`: OK.
- Public safe smoke: OK, including health/live/ready/version, billing plans,
  Starter validation and Woovi external return URL rejection.
- Public CORS smoke: OK for `dz23.com.br`, `www.dz23.com.br`,
  `app.dz23.com.br`, Lovable preview, `localhost:8080` and `localhost:5173`;
  wildcard origin remains rejected.
- TLS smoke: OK for `www.dz23.com.br`, `dz23.com.br` and
  `api.dz23.com.br`.
- Runtime container `npm run production:check`: OK.
- Runtime container `npm run db:migration:status`: OK, `pending=0`,
  `applied=22`, `total=22`.

Remaining warnings:

- `SECRET_ROTATION_ATTESTATION_MISSING`: provider-side rotation attestation is
  still required for ai-providers, core, email, evolution, meta-whatsapp, n8n,
  oauth, observability, stripe, twilio, web-push and woovi. This must not be
  bypassed with a false local attestation.

### Cycle 2 Contract Decision

Date: 2026-07-14.

Evidence:

- Registered public API/OpenAPI exposes only `/api/documents` and
  `/api/documents/{id}` for generic workspace-record metadata.
- Storage upload is registered only as `POST /api/internal/storage/upload` and
  explicitly described as internal-only, with internal network and internal
  service auth.
- Storage core can create signed upload/download URLs and validates upload
  policy for `documents`, but no public route binds that capability to a
  document record, end-user permission or share workflow.

Decision:

- Do not connect the frontend to storage yet.
- Do not create an ad-hoc public storage endpoint in this cycle.
- Keep Documents real file actions blocked until the contract below exists.

Minimum public contract to unblock real uploads:

- `POST /api/documents/uploads`: authenticated request that validates
  `documents.view` plus a write permission, resolves tenant/company from
  membership context, validates filename/mime/size through the existing
  `documents` upload policy, creates an object key under
  `tenants/{tenantId}/companies/{companyId}/documents/...`, returns a short TTL
  signed upload URL and a server-generated upload session id.
- `POST /api/documents/uploads/{uploadSessionId}/complete`: authenticated
  completion that verifies the object exists in storage, records size/hash/mime,
  creates or updates the `/api/documents` metadata row with `objectKey`,
  `storageBucket`, `mimeType`, `sizeBytes`, `checksum`, `uploadedBy`,
  `uploadedAt` and `storageStatus=stored`, and writes storage/document audit.
- `POST /api/documents/{documentId}/download-url`: authenticated request that
  validates tenant/company ownership, `documents.view`, object-key prefix,
  storage status and TTL bounds before returning a short-lived signed download
  URL. It must not return MinIO credentials, bucket secrets or raw internal
  object metadata.
- `POST /api/documents/{documentId}/share`: authenticated request that creates a
  scoped share artifact only after explicit permission checks; public access must
  be tokenized, revocable, expiring and audited. Until this exists, "Enviar" must
  stay disabled.

Minimum tests before unblocking UI:

- Backend negative tests for cross-tenant/cross-company object access, missing
  permission, unsafe filename, disallowed mime/extension, oversize file, invalid
  TTL and missing object on completion.
- Backend positive tests for upload URL creation, completion metadata binding,
  signed download URL creation and audit events without secret leakage.
- Frontend tests proving upload/download/share controls remain disabled when the
  contract is unavailable and become enabled only from explicit backend
  capability/status, not from local assumptions.

### Cycle 3 Design Artifacts

Date: 2026-07-14.

Artifacts:

- `docs/document-storage-contract.md` now defines the proposed public document
  storage contract: permissions, schemas, idempotency, TTL, audit events, storage
  key policy, error codes, frontend capability gate and implementation order.
- `backend/tests/document-storage-contract.test.ts` adds a skipped Vitest
  contract skeleton for the future public routes. It intentionally does not
  execute in CI until the backend contract exists.

Decision:

- No production route was added in this cycle.
- Documents UI remains blocked for real upload/download/share.
- The next implementation block should start by making the skipped backend
  contract tests active one route at a time, beginning with
  `POST /api/documents/uploads`.

## Frontend Route Smoke Post-Cut

Date: 2026-07-14.

Scope:

- Local frontend/app smoke against `http://localhost:8080` with
  `VITE_API_MODE=api` and `VITE_API_URL=https://api.dz23.com.br`.
- No backend changes, no deploy, no mocks and no credentials printed.
- Browser plugin path was attempted first, but failed during runtime bootstrap
  with `Cannot redefine property: process`; Playwright local shell was used as
  the fallback validation path.

Routes and surfaces tested:

- Public/landing: `/`.
- Auth: `/auth/login`, `/auth/register`.
- Pricing/checkout: `/checkout?plan=professional&cycle=monthly`,
  `/checkout?plan=starter&cycle=monthly`, `/checkout/success`,
  `/checkout/cancel`.
- Protected no-auth redirects: `/dashboard`, `/admin-master/overview`,
  `/planos`, `/whatsapp`, `/sofia`, `/pos`, `/documentos`.
- Public CTA probes: landing `Criar Starter gratis`, landing `Entrar`, landing
  `Precos`, register Starter/Professional/Business plan links, register
  `Comparar todos os planos`, checkout cancel `Voltar aos planos`, checkout
  success `Ir para login`.

Findings:

- No BLOCKER/HIGH/MEDIUM route break was found in the public/local smoke.
- Protected priority routes redirect to `/auth/login?redirect=...` without
  rendering blank pages, framework overlays, route error states or secret-like
  text.
- `/auth/register` keeps Enterprise disabled with the controlled message
  `Checkout automatico aguardando preco ativo no provedor de pagamento`; this
  matches the current Enterprise checkout-provider gate and was not changed.
- Authenticated in-session dashboard, Admin Master, billing/license, WhatsApp,
  Sofia, POS and Documents workflows were not fully exercised because
  `E2E_AUTH_EMAIL`, `E2E_AUTH_PASSWORD` and `E2E_AUTH_PASSWORD_FILE` were absent
  in the local environment.

Validation:

- `npm run dev -- --port=8080 --strictPort` with API mode/env set locally: OK.
- Custom Playwright route matrix: OK for 14 routes/surfaces; screenshots stored
  outside the repo under the local temp route-smoke directory.
- Custom Playwright CTA probe: OK for 9 public CTAs.
- `ROUTE_AUDIT_AUTH=false PUBLIC_BASE_URL=http://localhost:8080 E2E_BASE_URL=http://localhost:8080 VITE_API_URL=https://api.dz23.com.br npm run audit:routes`:
  OK, 6/6 public routes, 0 findings.

Remaining blockers:

- Re-run `npm run audit:routes` with secure `E2E_AUTH_EMAIL` and
  `E2E_AUTH_PASSWORD_FILE` to cover authenticated and Admin Master route content
  after login.
- Re-run `npm run smoke:e2e:prod` or the equivalent local authenticated suite
  with secure credentials before claiming dashboard, billing/license, WhatsApp,
  Sofia, POS and Documents are final user-ready.

## Frontend Authenticated Route QA Cycle 2

Date: 2026-07-14.

Scope:

- Attempted to advance authenticated route QA for dashboard, Admin Master,
  plans/licenses, WhatsApp, Sofia, POS and Documents without backend changes,
  deploys, mocks or secret exposure.
- Local frontend was served from `http://localhost:8080` with
  `VITE_API_MODE=api` and `VITE_API_URL=https://api.dz23.com.br`.
- Existing scripts were used; no Auth backend, Billing backend or business-rule
  code was changed.

Credential gate:

- Authenticated route audit could not run because secure credentials are absent
  from the process environment.
- Missing required auth env: `E2E_AUTH_EMAIL`.
- Missing required password source: one of `E2E_AUTH_PASSWORD` or
  `E2E_AUTH_PASSWORD_FILE`.
- `E2E_AUTH_PASSWORD_FILE` itself is not set, so no local password file path was
  available to validate.

Validation executed:

- `ROUTE_AUDIT_AUTH=false PUBLIC_BASE_URL=http://localhost:8080 E2E_BASE_URL=http://localhost:8080 VITE_API_URL=https://api.dz23.com.br npm run audit:routes`:
  OK, 6/6 public routes, 0 findings.
- `VITE_API_MODE=api VITE_API_URL=https://api.dz23.com.br npm run e2e`: OK,
  1 passed and 4 skipped. The passed test confirms `/auth/login` renders
  without auto-seeded auth; the skipped tests are the real public signup,
  platform-owner login/core routes/logout, billing/license/checkout and
  marketplace activation flows gated by missing credentials/explicit flags.
- Static priority scan for obvious dead controls in Dashboard, Admin Master,
  Plans, WhatsApp, Sofia, POS and Documents found no `href="#"`, empty handler,
  TODO/FIXME or alert-style placeholder in the focused route files.

Findings:

- No new frontend route or button bug was confirmed in this cycle.
- Documents download/share buttons remain disabled behind the documented storage
  contract gap.
- Authenticated in-session UI content for dashboard, Admin Master,
  plans/licenses, WhatsApp, Sofia, POS and Documents remains unproven until the
  secure E2E credential gate is satisfied.

Remaining blockers:

- Provide `E2E_AUTH_EMAIL` and `E2E_AUTH_PASSWORD_FILE` through secure runtime
  environment, then run authenticated `npm run audit:routes` without printing
  values.
- Re-run `npm run e2e` or `npm run smoke:e2e:prod` with secure credentials to
  exercise the authenticated dashboard, Admin Master, billing/license, WhatsApp,
  Sofia, POS and Documents workflows.

## Authenticated Route QA Cycle 3 Secure Password File Procedure

Date: 2026-07-14.

Scope:

- Frontend QA/scripts/docs only. No backend, Auth backend, Billing backend,
  deployment or business-rule changes.
- No real password was placed in a versioned file, command output or report.
- Validation used fake dry-run credentials and temporary files outside the repo.

Existing script support verified:

- `scripts/production-route-audit.mjs` already accepts
  `E2E_AUTH_PASSWORD_FILE` and reads it without printing the password.
- `scripts/e2e-production-smoke.mjs` already accepts
  `E2E_AUTH_PASSWORD_FILE`, prints only `set via file`, and passes the resolved
  password only to the child Playwright process environment.
- Direct `npm run e2e` still reads only `E2E_AUTH_PASSWORD`; authenticated real
  E2E should use `npm run smoke:e2e:prod` or the secure wrapper unless that
  direct test is extended later.

Changes:

- Added `scripts/secure-auth-route-smoke.ps1` as a local PowerShell wrapper.
- The wrapper prompts for password with `Read-Host -AsSecureString` when no
  password file is supplied, writes a one-use temp password file under the OS
  temp directory, runs either authenticated route audit or production E2E smoke,
  restores env vars and removes the temporary file in `finally`.
- Updated `docs/secure-production-smoke-runbook.md` to prefer the wrapper over
  manual password-file creation.

Validation:

- Wrapper dry-run with fake email and fake temp password file:
  `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 -Mode route-audit -Email e2e@example.invalid -PasswordFile <temp fake file> -AppBaseUrl http://localhost:8080 -PublicBaseUrl http://localhost:8080 -ApiBaseUrl https://api.dz23.com.br -DryRun`: OK.
- Existing production E2E wrapper dry-run with fake email and fake temp password
  file: `npm run smoke:e2e:prod -- --dry-run`: OK; output showed password only
  as `set via file`.

Operational command for the real authenticated route audit:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode route-audit `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -PublicBaseUrl "https://dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

Operational command for the real authenticated E2E:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode e2e-production-smoke `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

Remaining blocker:

- The real authenticated smoke still requires operational credentials entered in
  a secure local shell or supplied via an existing secure `E2E_AUTH_PASSWORD_FILE`.

## Authenticated Frontend Smoke Readiness Cycle 4

Date: 2026-07-14.

Scope:

- Reviewed the authenticated frontend smoke procedure for an operator-run real
  credential pass without exposing password, token or cookie.
- Frontend QA/scripts/docs only. No backend, Auth backend, Billing backend,
  deployment or business-rule changes.

Readiness result:

- Wrapper operational: yes.
- `package.json` contains both commands called by the wrapper:
  `audit:routes` -> `node scripts/production-route-audit.mjs` and
  `smoke:e2e:prod` -> `node scripts/e2e-production-smoke.mjs`.
- `scripts/production-route-audit.mjs` and `scripts/e2e-production-smoke.mjs`
  already support `E2E_AUTH_PASSWORD_FILE`.

Fixes:

- `scripts/secure-auth-route-smoke.ps1` now supports `-DryRun` without requiring
  a password prompt or password file.
- The wrapper now avoids `exit` inside the protected execution block and exits
  after `finally`, making env restoration and temp-file deletion explicit before
  returning the command status.
- `docs/secure-production-smoke-runbook.md` now documents dry-run without a fake
  password file and keeps fake-file dry-run as an optional password-file path
  validation.

Validation without real credentials:

- Wrapper dry-run without password file:
  `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 -Mode route-audit -Email e2e@example.invalid -AppBaseUrl http://localhost:8080 -PublicBaseUrl http://localhost:8080 -ApiBaseUrl https://api.dz23.com.br -DryRun`: OK.
- Wrapper dry-run with fake temp password file and `-Mode e2e-production-smoke`:
  OK.
- After both dry-runs, these process env vars were absent:
  `E2E_AUTH_EMAIL`, `E2E_AUTH_PASSWORD`, `E2E_AUTH_PASSWORD_FILE`,
  `E2E_BASE_URL`, `PUBLIC_BASE_URL`, `VITE_API_URL`, `ROUTE_AUDIT_AUTH`,
  `ROUTE_AUDIT_HEADLESS`.
- Script-name check for `audit:routes` and `smoke:e2e:prod`: OK.

Final operator commands:

Authenticated route audit:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode route-audit `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -PublicBaseUrl "https://dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

Authenticated E2E:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\secure-auth-route-smoke.ps1 `
  -Mode e2e-production-smoke `
  -Email "<email-operacional>" `
  -AppBaseUrl "https://app.dz23.com.br" `
  -ApiBaseUrl "https://api.dz23.com.br"
```

Remaining blocker:

- A real operational smoke still requires the operator to enter the password in
  the local secure PowerShell prompt or provide a secure local
  `E2E_AUTH_PASSWORD_FILE`. No chat-provided password should be used.

## WhatsApp/Evolution/Sofia Inbound Real Cycle 2

Date: 2026-07-14.

Scope:

- Local backend/frontend-contract audit only. No deploy, no Auth/Billing
  changes, no n8n runtime changes and no provider secrets printed.

Findings:

- Meta webhook, Evolution webhook and native Sofia gateway already support
  tenant-aware inbound, conversation log and provider outbound in local
  contract tests.
- The main backend/panel gap remains route materialization: `workspace_records`
  inbox sync requires a company-scoped `channel_routing` route. A tenant-only
  route can still log or answer in some paths, but it is not panel-ready.
- `/api/whatsapp/status` previously reported native reply readiness from an
  active route without proving the route was company-scoped. That could hide
  the exact admin-panel failure mode.
- Unknown/low-confidence inbound content with a resolved tenant/company route
  now has explicit regression coverage for inbound audit plus human queue
  handoff instead of crash or unsafe auto-resolution.

Changes:

- `/api/whatsapp/status` now exposes sanitized Sofia route diagnostics:
  `checked`, `active`, `companyScoped`, `project` and `displayName`.
- Frontend WhatsApp runtime API types were updated for the sanitized route
  diagnostics.
- Added regression tests for:
  - Meta/Evolution runtime routes being active and company-scoped.
  - Evolution connected/open but tenant-only route not being panel-ready.
  - `SofiaEnterpriseActionsService` warning and skipping inbox sync when
    `company_id` is missing.
  - Low-confidence unknown inbound content becoming tenant/company-aware
    conversation log plus human queue handoff.

Validation:

- `npm --prefix backend run test -- tests\whatsapp-runtime-status.test.ts tests\sofia-enterprise.test.ts tests\meta-whatsapp-webhook.test.ts tests\public-sofia-channels.test.ts`: OK, 4 files and 53 tests.
- `npm --prefix backend run typecheck`: OK.

Runtime evidence still required:

- Authenticated `/api/whatsapp/status` in production should show
  `sofia.routes.meta.companyScoped=true` for the official Meta phone route and
  `sofia.routes.evolution.companyScoped=true` for `EVOLUTION_INSTANCE_DEFAULT`.
- A real customer-origin WhatsApp message must hit the provider webhook, then
  produce matching `sofia_conversation_log` inbound `received`, outbound
  `answered`, and a `workspace_records` `whatsapp` inbox thread for the same
  tenant/company.
- If Meta still does not hit the backend, validate provider-side WABA app
  subscription, callback URL, phone code/name verification and webhook delivery
  in Meta without printing tokens.
- If Evolution hits the backend but does not answer/show in panel, validate
  exact `channel_routing.provider='evolution'` plus
  `channel_key=EVOLUTION_INSTANCE_DEFAULT`, active status, non-null
  `company_id`, instance `open`, and outbound provider response id.

## WhatsApp/Evolution/Sofia Provider-Origin Smoke Cycle 3

Date: 2026-07-14.

Scope:

- Provider-origin readiness audit for Meta WhatsApp, Evolution `dz23-default`,
  Sofia native outbound, route status and panel/inbox evidence.

Local contract evidence:

- Local HEAD is `c33a497`.
- `GET https://api.dz23.com.br/api/version` currently reports production build
  `e8f9f58303d0ef2ff46f62384a525a6add6532f3`, not `c33a497`. Therefore the
  production assertion "after deploy c33a497" is still blocked until the public
  API reports the expected build.
- This shell has no `DATABASE_URL`, auth credential env, webhook secret env or
  app secret env present, so direct production DB audit, authenticated
  `/api/whatsapp/status`, Meta signed POST and Evolution authorized POST were
  not executed here.

Code contract audit:

- Meta inbound enters `POST /api/webhooks/meta/whatsapp`, validates
  `X-Hub-Signature-256` when `WHATSAPP_APP_SECRET` is configured, resolves
  `channel_routing.provider='meta_whatsapp'` by phone/channel key and schedules
  `SofiaChannelGateway`.
- Evolution inbound enters `POST /api/webhooks/evolution/whatsapp`, validates
  one of the configured secret headers, ignores non-inbound/self events,
  resolves `channel_routing.provider='evolution'` by instance name and schedules
  `SofiaChannelGateway`.
- `/api/whatsapp/status` now reports sanitized Sofia route diagnostics and only
  marks `inboundCanReplyWithoutN8n=true` when the active Meta or Evolution route
  is company-scoped.
- Inbox/panel visibility depends on a non-null `company_id`: inbound/outbound
  Sofia processing writes `sofia_conversation_log`, then syncs
  `workspace_records` resource `whatsapp` / record type `inbox_thread` for the
  resolved tenant/company.

Secure production checks to run after c33a497 is live:

```sql
SELECT
  provider,
  channel_key,
  company_id IS NOT NULL AS company_scoped,
  project,
  status
FROM channel_routing
WHERE provider IN ('meta_whatsapp', 'evolution')
  AND deleted_at IS NULL
ORDER BY provider, channel_key;
```

Expected:

- Official Meta route: `provider='meta_whatsapp'`, `channel_key` equal to
  runtime `WHATSAPP_PHONE_NUMBER_ID`, `company_scoped=true`, `status='active'`.
- Evolution route: `provider='evolution'`, `channel_key='dz23-default'`,
  `company_scoped=true`, `status='active'`.

Authenticated runtime status, without printing token:

```powershell
$base = 'https://api.dz23.com.br'
$headers = @{ Authorization = "Bearer $env:DZ23_ACCESS_TOKEN" }
$status = Invoke-RestMethod -Method Get -Uri "$base/api/whatsapp/status" -Headers $headers
$status.data.sofia.routes | ConvertTo-Json -Depth 8
$status.data.sofia.inboundCanReplyWithoutN8n
```

Expected:

- `meta.companyScoped=true` for the official Meta phone route.
- `evolution.companyScoped=true` for `dz23-default`.

Authorized Evolution public-endpoint simulation, run only in a secure operator
shell that already has `EVOLUTION_WEBHOOK_SECRET`:

```bash
SMOKE_ID="dz23-smoke-evolution-$(date +%Y%m%d%H%M%S)"
curl -sS -X POST "https://api.dz23.com.br/api/webhooks/evolution/whatsapp" \
  -H "content-type: application/json" \
  -H "x-dz23-webhook-secret: ${EVOLUTION_WEBHOOK_SECRET}" \
  --data "{\"event\":\"messages.upsert\",\"instance\":\"dz23-default\",\"data\":{\"key\":{\"remoteJid\":\"5561999999999@s.whatsapp.net\",\"id\":\"${SMOKE_ID}\",\"fromMe\":false},\"pushName\":\"Smoke Cliente\",\"message\":{\"conversation\":\"DZ23-SMOKE-${SMOKE_ID}\"}}}" \
  | jq '{success:.success,status:.data.status,channelProvider:.data.channelProvider,dispatchedMessages:.data.dispatchedMessages,reasonCode:.data.reasonCode}'
```

Expected:

- HTTP 200 with `success=true`, `status='queued'`,
  `channelProvider='evolution'`, `dispatchedMessages=1`.
- DB shows one inbound `sofia_conversation_log` row with `provider='evolution'`,
  `message_id=$SMOKE_ID`, `direction='in'`, `status='received'`,
  non-null `tenant_id` and non-null `company_id`.
- `workspace_records` has a `whatsapp` / `inbox_thread` row for the same
  tenant/company/channel/contact, with the smoke message in the thread data.

Provider-origin manual smoke:

1. Use a real external WhatsApp number, not the paired Evolution device and not
   an internal bot identity.
2. Send exactly one text to the live Meta/Evolution WhatsApp number:
   `DZ23-SMOKE-YYYYMMDD-HHMM-provider-origin`.
3. Record only safe proof: timestamp, provider, masked sender, masked recipient,
   provider message id, API request id/log code and DB row counts. Do not paste
   tokens, full phone numbers or raw provider payload.
4. Prove inbound: `sofia_conversation_log` has inbound `received` for the
   provider message id with non-null tenant/company.
5. Prove panel: `workspace_records` resource `whatsapp`, record type
   `inbox_thread`, same tenant/company/contact/channel, contains the smoke text.
6. Prove Sofia outbound: `sofia_conversation_log` has outbound `answered` and
   provider returned a sanitized outbound id (`wamid...` for Meta or Evolution
   `key.id`) for Sofia's reply.

Current blocker:

- Production public API has not yet proven c33a497 is deployed. Until
  `/api/version` reports the c33a497 build and a secure operator shell provides
  auth/webhook secrets without printing them, this cycle can only certify local
  contracts and the exact production smoke procedure, not provider-origin
  delivery.

## WhatsApp/Evolution/Sofia Provider-Origin Closure Cycle 4

Date: 2026-07-14.

Scope:

- Runtime refresh after manual API recovery, public endpoint audit and
  provider-origin smoke preparation.

Build evidence:

- `GET https://api.dz23.com.br/api/version`: OK, build
  `c33a497de0a73dc65dce4c5900b67503492790fc`, environment `production`.
- `GET https://api.dz23.com.br/api/health`: OK, build
  `c33a497de0a73dc65dce4c5900b67503492790fc`, status `ok`, environment
  `production`.

Public negative/contract checks:

- `GET /api/whatsapp/status` without bearer token: `401 AUTH_REQUIRED`.
  Endpoint is available but intentionally authenticated.
- `POST /api/webhooks/evolution/whatsapp` without any configured secret header:
  `401 SOFIA_WEBHOOK_UNAUTHORIZED`.
- `POST /api/webhooks/meta/whatsapp` without a valid
  `X-Hub-Signature-256`: `401 WHATSAPP_WEBHOOK_SIGNATURE_INVALID`.
- `GET /api/webhooks/meta/whatsapp` with an invalid verify token:
  `403 WHATSAPP_WEBHOOK_VERIFICATION_FAILED`.
- `POST /api/sofia/chat` without session: `401 SOFIA_AUTH_REQUIRED`.
- `POST /api/sofia/message` without public API key/runtime configuration:
  `401 DEVELOPER_API_KEY_REQUIRED` when no scoped Developer API key is supplied.

Runtime endpoint audit:

- WhatsApp runtime status is `GET /api/whatsapp/status`; code requires
  authentication before returning sanitized Meta, Evolution and Sofia route
  diagnostics.
- Web/app Sofia chat is `POST /api/sofia/chat`; code requires an authenticated
  actor/membership context.
- Public Sofia API is `POST /api/sofia/message`; it fails closed unless a
  tenant/company-scoped Developer API key with `modules:read` is active, valid,
  allowed for the source IP and bound to the requested channel's exact scope.
- Meta WhatsApp webhook is `GET/POST /api/webhooks/meta/whatsapp`; verification
  requires the runtime verify token, and POST requires a valid HMAC signature
  when `WHATSAPP_APP_SECRET` is configured.
- Evolution WhatsApp webhook is
  `POST /api/webhooks/evolution/whatsapp`; it accepts only the configured
  Evolution webhook secret in one of the supported secret headers.

Provider-origin blockers to close:

- Need an authenticated operator token/session to read
  `/api/whatsapp/status` and prove
  `sofia.routes.meta.companyScoped=true`,
  `sofia.routes.evolution.companyScoped=true` and
  `inboundCanReplyWithoutN8n=true` in the current production build.
- Need secure DB/container access to prove `channel_routing` has active
  company-scoped rows for:
  - `provider='meta_whatsapp'` with `channel_key=WHATSAPP_PHONE_NUMBER_ID`.
  - `provider='evolution'` with `channel_key='dz23-default'`.
- Need real provider-origin event or a server-side signed/authorized smoke to
  prove inbound log, Admin WhatsApp inbox thread and Sofia outbound provider id.
- If Evolution status is not `open`, provider-origin outbound is blocked until
  `dz23-default` is paired/open.
- If Meta signed POST reaches the backend but no reply is delivered, verify
  Graph outbound credentials, official phone status, WABA `messages`
  subscription and route/company scope without printing provider tokens.

Secure commands for operator shell:

```powershell
$base = 'https://api.dz23.com.br'
$headers = @{ Authorization = "Bearer $env:DZ23_ACCESS_TOKEN" }
$status = Invoke-RestMethod -Method Get -Uri "$base/api/whatsapp/status" -Headers $headers
$status.data.sofia.routes | ConvertTo-Json -Depth 8
$status.data.sofia.inboundCanReplyWithoutN8n
```

```sql
SELECT
  provider,
  channel_key,
  company_id IS NOT NULL AS company_scoped,
  project,
  status
FROM channel_routing
WHERE provider IN ('meta_whatsapp', 'evolution')
  AND deleted_at IS NULL
ORDER BY provider, channel_key;
```

```bash
SMOKE_ID="dz23-smoke-evolution-$(date +%Y%m%d%H%M%S)"
curl -sS -X POST "https://api.dz23.com.br/api/webhooks/evolution/whatsapp" \
  -H "content-type: application/json" \
  -H "x-dz23-webhook-secret: ${EVOLUTION_WEBHOOK_SECRET}" \
  --data "{\"event\":\"messages.upsert\",\"instance\":\"dz23-default\",\"data\":{\"key\":{\"remoteJid\":\"5561999999999@s.whatsapp.net\",\"id\":\"${SMOKE_ID}\",\"fromMe\":false},\"pushName\":\"Smoke Cliente\",\"message\":{\"conversation\":\"DZ23-SMOKE-${SMOKE_ID}\"}}}" \
  | jq '{success:.success,status:.data.status,channelProvider:.data.channelProvider,dispatchedMessages:.data.dispatchedMessages,reasonCode:.data.reasonCode}'
```

Expected proof after secure smoke:

- Endpoint response has `success=true`, `status='queued'` and
  `dispatchedMessages=1`.
- `sofia_conversation_log` has inbound `received` with non-null tenant/company.
- `workspace_records` has a `whatsapp` / `inbox_thread` row for the same
  tenant/company/contact/channel.
- `sofia_conversation_log` has outbound `answered` and the provider returned a
  sanitized outbound id (`wamid...` for Meta or Evolution `key.id`).

## WhatsApp/Evolution/Sofia Runtime Server Audit Cycle 5

Date: 2026-07-14.

Scope:

- Production SSH/runtime read-only audit plus one small backend fix in the
  Evolution webhook handler and a regression test.

Runtime evidence:

- Public API reports build `c11868b4c217fddb3e851bad54f654cb770cce76` and
  `/api/health` is `ok`.
- API container is running image
  `ilpq1qfz496ec30yng1eg14g:c11868b4c217fddb3e851bad54f654cb770cce76`.
- Evolution API, Redis, Postgres, MinIO and Qdrant containers are running.
- Evolution runtime envs are present, instance default is configured, connection
  state is `open`.
- Evolution webhook lookup for the default instance returns:
  - host `api.dz23.com.br`;
  - path `/api/webhooks/evolution/whatsapp`;
  - header key `x-dz23-webhook-secret` present, value not printed;
  - events include `MESSAGES_UPSERT`, `MESSAGES_UPDATE`,
    `CONNECTION_UPDATE` and `QRCODE_UPDATED`.
- Meta WhatsApp runtime envs are present. Graph phone status check returns
  `CONNECTED`, platform `CLOUD_API`, messaging tier `TIER_250`; token and phone
  id were not printed.

Database evidence:

- Runtime `EVOLUTION_INSTANCE_DEFAULT` and `WHATSAPP_PHONE_NUMBER_ID` are both
  present.
- Matching `channel_routing` rows exist for:
  - provider `evolution`, matching runtime channel, active, tenant present,
    company present, display name `DZ23 Evolution Default`;
  - provider `meta_whatsapp`, matching runtime channel, active, tenant present,
    company present, display name `DZ23 WhatsApp Oficial`.
- Active route summary has exactly one active route for `evolution` and one for
  `meta_whatsapp`; both have at least one company-scoped route.
- Last 24h `sofia_conversation_log` summary shows Evolution inbound
  `received`, outbound `answered`, outbound `delivery_failed` and
  `queued_human`; Meta also has inbound `received` and outbound `answered`.
- `workspace_records` has WhatsApp inbox threads for Evolution default and Meta
  WhatsApp. The latest Evolution inbox thread update observed was earlier than
  the current audit window, and recent API/Evolution logs showed no new webhook
  events.

Code-path audit:

- Meta inbound: `POST /api/webhooks/meta/whatsapp` validates
  `X-Hub-Signature-256`, resolves `channel_routing.provider='meta_whatsapp'`
  by runtime phone/channel key and schedules `SofiaChannelGateway`.
- Evolution inbound: `POST /api/webhooks/evolution/whatsapp` validates the
  configured webhook secret header, ignores self/non-message events, resolves
  `channel_routing.provider='evolution'` by instance and schedules
  `SofiaChannelGateway`.
- Sofia outbound: Evolution sends through `/message/sendText/{instance}` and
  Meta sends through Graph `/messages`; successful sends call `recordOutbound`.
- Panel/inbox: frontend `InboxApiClient` reads `/api/whatsapp`, which maps to
  `workspace_records` resource `whatsapp` / record type `inbox_thread`.

Finding and fix:

- Probable root cause for real Evolution messages being ignored: the live
  Evolution webhook configuration reports event enum `MESSAGES_UPSERT`, while
  the backend accepted only omitted event names or dotted lowercase
  `messages.upsert`. If Evolution sends the configured uppercase enum in real
  payloads, the handler returns `SOFIA_EVOLUTION_EVENT_IGNORED` and never logs
  or syncs the inbox.
- Fixed the Evolution event normalizer to accept uppercase/underscore event
  names by converting separators to dotted lowercase.
- Added regression coverage for `event='MESSAGES_UPSERT'` producing queued
  dispatch.

Validation:

- `npm --prefix backend run test -- tests\public-sofia-channels.test.ts`: OK,
  1 file and 14 tests.

Remaining blockers:

- Deploy the fix, then send one real customer-origin WhatsApp message to the
  connected Evolution instance and tail sanitized API logs for
  `SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED`.
- Confirm new DB evidence after that real message:
  inbound `received`, outbound `answered`, and updated `workspace_records`
  WhatsApp inbox thread.
- If Meta official still fails after this, repeat the provider-origin smoke
  against Meta and verify Meta delivery attempts in app/webhook delivery tools,
  because backend route, company scope and Graph phone status are currently
  configured.

## WhatsApp/Evolution/Sofia Path Closure After 22f9c0f

Date: 2026-07-14.

Scope:

- Backend-only communication/Sofia audit after the `MESSAGES_UPSERT`
  normalizer fix. No Billing/Auth/frontend edits, no runtime mutation and no
  provider secret values printed.

Contract audit:

- Evolution inbound endpoint: `POST /api/webhooks/evolution/whatsapp`.
  Required runtime/header contract:
  - `EVOLUTION_WEBHOOK_SECRET`;
  - one accepted header among `x-dz23-webhook-secret`,
    `x-evolution-webhook-secret`, `x-webhook-secret` or `apikey`;
  - instance source from `instance`, `instanceName`, `data.instance` or
    `EVOLUTION_INSTANCE_DEFAULT`;
  - message id from `data.key.id` or `data.messageId`.
- Evolution outbound endpoint used by Sofia Native:
  `/message/sendText/{instance}` on `EVOLUTION_URL` with `EVOLUTION_API_KEY`.
- Meta WhatsApp inbound endpoint: `GET/POST /api/webhooks/meta/whatsapp`.
  Required runtime/header contract:
  - `WHATSAPP_VERIFY_TOKEN` for GET verification;
  - `WHATSAPP_APP_SECRET` plus `X-Hub-Signature-256` for signed POST when the
    app secret is configured;
  - route key from Meta phone/channel key.
- Meta outbound used by Sofia Native:
  Graph `/messages` with `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`
  and `WHATSAPP_API_VERSION`.
- Sofia status endpoint: `GET /api/whatsapp/status`, authenticated only,
  reports sanitized Meta/Evolution/Sofia route readiness, including
  `companyScoped` and `inboundCanReplyWithoutN8n`.

Finding and fix:

- `MESSAGES_UPSERT` uppercase is now accepted by the Evolution webhook path.
- New regression uncovered a second, safer-to-fix issue: two identical
  Evolution webhooks arriving back-to-back could both dispatch outbound before
  the persisted inbound log had time to act as dedupe evidence.
- Added an in-process pending-message guard for Evolution async dispatch keyed
  by provider, channel and provider message id. A duplicate in-flight webhook
  now returns HTTP 200 with `status='skipped'`,
  `reasonCode='SOFIA_CHANNEL_DUPLICATE_IGNORED'` and does not send a second
  provider outbound. The persisted conversation log still handles duplicates
  after the first dispatch completes.

Validation:

- `npm --prefix backend run test -- tests\public-sofia-channels.test.ts tests\meta-whatsapp-cloud-api.test.ts`:
  OK, 2 files and 34 tests.
- `npm --prefix backend run typecheck`: OK.

Smoke blockers:

- Deploy this backend fix before the next provider-origin WhatsApp smoke.
- Use a real external WhatsApp number; messages sent by the paired Evolution
  account are intentionally ignored as `fromMe`.
- For Evolution, confirm new API logs show `SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED`
  after the real customer message, then confirm sanitized DB evidence:
  inbound `received`, outbound `answered`, and an updated
  `workspace_records` WhatsApp `inbox_thread`.
- For Meta, confirm Meta delivery tooling shows the signed webhook delivery to
  `/api/webhooks/meta/whatsapp`; backend requires a valid Meta signature and
  active company-scoped route before Sofia can reply.

## WhatsApp/Evolution/Sofia Provider-Origin Audit After 3789cef

Date: 2026-07-14.

Scope:

- Production runtime audit after commit `3789cef`; backend/Sofia-only code
  observability fix. No Billing/Auth/frontend/n8n edits, no runtime mutation and
  no provider secret values printed.

Runtime evidence:

- Public API `/api/version` and `/api/health` report build
  `3789cef3d9c11f75dde0eb0f88ae1929a06ecd3c`, environment `production`, health
  `ok`.
- API container is running image
  `ilpq1qfz496ec30yng1eg14g:3789cef3d9c11f75dde0eb0f88ae1929a06ecd3c`.
- Evolution API, Redis, Postgres, MinIO and Qdrant containers are running.
- Evolution instance default is configured, connection state is `open`, webhook
  host/path is `api.dz23.com.br` + `/api/webhooks/evolution/whatsapp`, and a
  secret-like header key is configured without printing its value.
- Meta Graph phone check is configured and returns `CONNECTED`, platform
  `CLOUD_API`, tier `TIER_250`.
- `channel_routing` has active runtime-matching routes for `evolution` and
  `meta_whatsapp`; both have tenant and company present.

Provider-origin findings:

- Evolution provider-origin messages did reach the backend after deploy:
  recent `/api/webhooks/evolution/whatsapp` request completed HTTP 200.
- DB evidence for the recent window shows Evolution inbound text rows with
  `status='received'`, and the WhatsApp inbox thread in `workspace_records`
  updated at the same recent time. So the current "does not appear in panel"
  symptom is not supported for Evolution after the latest smoke; the panel data
  is being materialized.
- The current failure is Sofia outbound through Evolution:
  recent `sofia_conversation_log` rows show matching outbound
  `status='delivery_failed'`; API logs show
  `SOFIA_EVOLUTION_SEND_FAILED`; Evolution logs around the failure show Baileys
  checking the recipient number and not finding it in cache.
- Meta official has no recent inbound rows in the audited window. Backend
  runtime, route and Graph phone status are configured; the likely blocker for
  Meta is provider-side webhook delivery/subscription or no real message sent to
  the official Meta number during the window.

Code-path audit:

- Evolution inbound: `POST /api/webhooks/evolution/whatsapp`, authorized by
  configured webhook secret header, event normalized from `MESSAGES_UPSERT` to
  `messages.upsert`, route resolved by provider/channel key, dispatched through
  `SofiaChannelGateway`.
- Evolution outbound: `EvolutionWhatsAppChannelAdapter` sends
  `/message/sendText/{instance}` with `EVOLUTION_URL` and `EVOLUTION_API_KEY`.
- Meta inbound: `GET/POST /api/webhooks/meta/whatsapp`, verify token for GET and
  `X-Hub-Signature-256` when `WHATSAPP_APP_SECRET` is configured.

Change:

- Improved Evolution outbound failure observability in the backend adapter:
  non-2xx Evolution send responses now return
  `SOFIA_EVOLUTION_SEND_FAILED_HTTP_<status>` instead of the generic
  `SOFIA_EVOLUTION_SEND_FAILED`. No response body, token, phone or payload is
  exposed.

Validation:

- `npm --prefix backend run test -- tests\public-sofia-channels.test.ts tests\meta-whatsapp-cloud-api.test.ts tests\sofia-channel-gateway.test.ts`:
  OK, 3 files and 41 tests.
- `npm --prefix backend run typecheck`: OK.

Next provider-origin smoke:

- Deploy the observability fix.
- Send a real external WhatsApp message to Evolution `dz23-default`.
- Confirm sanitized API log reason. Expected success path:
  `SOFIA_ASYNC_CHANNEL_DISPATCH_COMPLETED` with `status='queued'` and
  `dispatchedMessages=1`.
- If it still fails, use the new HTTP-suffixed reason to separate provider
  auth/config errors from recipient/number errors, then validate the recipient
  number in Evolution/WhatsApp without printing the number.
- For Meta, trigger a real message to the official Meta number and verify
  provider-side webhook delivery to `/api/webhooks/meta/whatsapp`; if Meta does
  not create inbound `received`, the blocker is outside Sofia Native.

## Frontend Public/Auth Route QA Without Secrets Cycle 5

Date: 2026-07-14.

Scope:

- Public and no-auth frontend route QA after the reported login message
  `Sem conexao com o servidor`.
- No real password, bearer token, session cookie or auth smoke credential used.
- No backend, Auth backend, Billing backend or business-rule change.

Runtime/API contract evidence:

- `src/config/runtime.ts` keeps the production API fallback as
  `https://api.dz23.com.br`.
- `src/services/auth/auth-api-client.ts` posts login through the shared REST
  client to `/api/auth/login`; it does not call Supabase, localhost or the app
  domain directly.
- `src/lib/api.ts` builds requests from `runtime.API_URL`; in local/dev, an
  empty `VITE_API_URL` can fall back to same-origin/local behavior, so local
  authenticated QA must set `VITE_API_URL=https://api.dz23.com.br`.

Public production smoke:

- `npm run smoke:public`: OK, 21/21.
  - Marketing root, app root, checkout route, checkout success, first-login and
    service worker all returned HTTP 200.
  - API health/live/ready/version and billing plans returned HTTP 200.
  - Unauthenticated license status returned HTTP 401 as expected.
  - CORS allowed official app/marketing origins plus configured localhost
    origins and rejected the attacker origin.
- `npm run smoke:public:safe`: OK, 7/7.
  - API health/live/ready/version and billing plans passed.
  - Starter signup validation remained safe on invalid payload.
  - Public checkout return-url sanitization blocked an external return URL.

Local route audit against current source:

- Local frontend served from `http://localhost:8080` with
  `VITE_API_MODE=api` and `VITE_API_URL=https://api.dz23.com.br`.
- `ROUTE_AUDIT_AUTH=false PUBLIC_BASE_URL=http://localhost:8080 E2E_BASE_URL=http://localhost:8080 VITE_API_URL=https://api.dz23.com.br npm run audit:routes`:
  OK, no findings.
  - `/`: 200.
  - `/auth/login`: 200.
  - `/auth/register`: 200.
  - `/checkout?plan=professional&cycle=monthly`: 200.
  - `/checkout/success`: 200.
  - `/checkout/cancel`: 200.
- Complementary no-auth Playwright route matrix: OK.
  - Public: `/`, `/#precos`, `/auth/login`, `/auth/register`,
    `/checkout?plan=starter&cycle=monthly`,
    `/checkout?plan=professional&cycle=monthly`,
    `/onboarding/first-login`.
  - Protected without session: `/planos`, `/dashboard`, `/admin-master`,
    `/billing/license`, `/whatsapp`, `/sofia`, `/pos`, `/documentos`.
  - Protected routes redirected to `/auth/login?redirect=...` and showed
    non-empty login content.
  - No visible `Sem conexao com o servidor`, `Ativar com vendas` or
    `falar com vendedor` text was found in the exercised pages.

Starter/free CTA audit:

- Current frontend source uses `Criar Starter gratis` / `Crie seu Starter
gratis` semantics in Landing, checkout and billing catalog.
- Exact legacy/sales phrases `Ativar com vendas` and `falar com vendedor` were
  not present in current `src`.
- No frontend CTA correction was required in this cycle.

Focused tests:

- `npm run test -- src/config/runtime.test.ts src/lib/api.test.ts src/pages/CheckoutPage.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/components/billing/PlanCard.test.tsx`:
  OK, 6 files / 27 tests passed.

Current diagnosis:

- The old `Sem conexao com o servidor` state was not reproduced with the current
  public API, CORS and frontend runtime.
- Most probable historical causes are a stale deployment/runtime configuration,
  temporary API/CORS availability issue, or local/dev execution without
  `VITE_API_URL` pointing at `https://api.dz23.com.br`.
- Public and no-auth route readiness is green; authenticated smoke remains
  prepared by the secure wrapper/runbook and still requires an operator-provided
  temporary password file outside the repository for real credential execution.

## Frontend Self-Service Login/Panel Final Patch

Date: 2026-07-14.

Scope:

- Frontend runtime/API client, login error copy and focused regression tests.
- No backend, Auth server, Billing server, Sofia or provider configuration
  change.
- No real password, bearer token, session cookie or auth smoke credential was
  printed.

Changes:

- `src/config/runtime.ts` now falls back to `https://api.dz23.com.br` whenever
  real API mode is active and no valid `VITE_API_URL` is configured, including
  local/dev API mode. Explicit `mock`/`local` mode remains able to keep the API
  URL empty.
- Login network and timeout failures now show API-specific guidance instead of
  reusing the generic request failure text, while 401 remains
  `E-mail ou senha inválidos.`.
- Added regression coverage proving relative frontend API paths resolve to the
  official backend URL and do not fall back to the app origin.

Validation:

- Focused frontend tests:
  `npm run test -- src/config/runtime.test.ts src/lib/api.test.ts src/pages/auth/LoginPage.test.ts src/pages/CheckoutPage.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/components/billing/PlanCard.test.tsx`:
  OK, 7 files / 38 tests.
- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run build`: OK; PWA service worker generated 164 precache entries.
- `npm run smoke:public:safe`: OK, 7/7. API health/live/ready/version,
  billing plans, Starter invalid-payload validation and Woovi public checkout
  return-url sanitization passed.
- Source/bundle search for old explicit `app/api` frontend URLs:
  `rg -n "app/api|https?://app\\.dz23\\.com\\.br/api|https?://www\\.dz23\\.com\\.br/api|https?://dz23\\.com\\.br/api" src dist public scripts e2e -S`:
  no matches.
- `npm run smoke:e2e:prod -- --dry-run`: OK. The wrapper selected
  `https://app.dz23.com.br` and `https://api.dz23.com.br` and reported auth
  credentials as missing without printing any secret.

Remaining blocker:

- Real authenticated browser smoke for dashboard, Admin Master,
  Billing/License and Marketplace was not executed in this shell because
  `E2E_AUTH_EMAIL`, `E2E_AUTH_PASSWORD`, `E2E_AUTH_PASSWORD_FILE` and
  `AUTH_PASSWORD_FILE` were not set. Run `npm run smoke:e2e:prod` with an
  operator-provided temporary credential source outside the repository before
  calling the authenticated panel flow final.

## Production Deploy and Finalization Cycle f33ecfb

Date: 2026-07-14.

Scope:

- Promote the latest validated source snapshot to the Oracle/Coolify runtime.
- Validate API, frontend, CORS, TLS, Billing, License, Sofia Native, Ollama,
  Evolution and optional n8n integration without printing secrets.
- No business-rule change, no migration, no frontend/backend code change in
  this cycle.

Deployment:

- Source commit promoted: `f33ecfbe1733bf66854057bc3ab86eba1245690b`.
- Public API version later reported build
  `4179ff9d9b11ce4f224ed3fda695371d3e66ec59`; the difference from
  `f33ecfb` is documentation-only and does not change runtime code.
- API image promoted on the Oracle host:
  `ilpq1qfz496ec30yng1eg14g:f33ecfbe1733bf66854057bc3ab86eba1245690b`.
- Frontend image promoted on the Oracle host:
  `lplf1bpjzgj7rb5ksyp6c1p3:f33ecfbe1733bf66854057bc3ab86eba1245690b`.
- Deployment method: source was transferred with `git archive` over SSH,
  images were built on the Oracle host, and the Coolify-generated compose files
  were promoted with timestamped `.env` and `docker-compose.yaml` backups.
- Runtime metadata updated only for `SOURCE_COMMIT` and `BUILD_SHA`; no secret
  values were printed or changed during the promotion.

API evidence:

- `GET https://api.dz23.com.br/api/health`: HTTP 200.
- `GET https://api.dz23.com.br/api/live`: HTTP 200.
- `GET https://api.dz23.com.br/api/version`: HTTP 200 with build
  `4179ff9d9b11ce4f224ed3fda695371d3e66ec59`.
- `GET https://api.dz23.com.br/api/ready`: HTTP 200.
  - `database`: connected.
  - `redis`: connected.
  - `storage`: connected.
  - `aiMemory`: connected.
  - `users`: connected.
  - `credentials`: connected.
  - `sessions`: connected.
  - `membership`: connected.
  - `companies`: connected.
  - `accountFlows`: connected.
- Runtime `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.

Frontend evidence:

- `GET https://dz23.com.br`: HTTP 200.
- `GET https://www.dz23.com.br`: HTTP 200.
- `GET https://app.dz23.com.br/auth/login`: HTTP 200.
- CORS preflight for `POST /api/auth/login` returned exact
  `Access-Control-Allow-Origin` and credentials support for:
  - `https://dz23.com.br`.
  - `https://app.dz23.com.br`.
  - `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`.
  - `http://localhost:8080`.
  - `http://localhost:5173`.

Public smoke:

- `npm run smoke:public`: OK, 21/21.
  - Marketing/app roots, checkout, first-login, service worker, API
    health/live/ready/version, billing plans, license auth guard and CORS matrix
    passed.
- `npm run go-live:preflight`: OK.
  - Public API build/version, public safe API smoke, TLS, HTTP/CORS smoke,
    versioned secret scan, env example validation, migration file validation and
    operator rotation plan passed.
  - Private gates remain runtime confirmation, authenticated smoke, real
    provider-side secret rotation, real Woovi paid callback and real WhatsApp
    inbound/outbound evidence.
- `npm run smoke:public:safe`: OK, 7/7.
  - API health/live/ready/version passed.
  - Starter signup safe validation returned controlled HTTP 400 for invalid
    payload.
- `npm run smoke:tls`: OK, 3/3.
  - `www.dz23.com.br`: Let's Encrypt certificate valid until
    `2026-10-03T23:37:09Z`.
  - `dz23.com.br`: Let's Encrypt certificate valid until
    `2026-10-03T23:37:10Z`.
  - `api.dz23.com.br`: Let's Encrypt certificate valid until
    `2026-10-01T11:16:41Z`.

Authenticated smoke:

- Runtime `npm run smoke:license`: OK.
  - Temporary E2E platform-owner credential was generated and later revoked.
  - Login, `/api/auth/me`, `/api/auth/sessions`, refresh, logout and
    post-logout `/api/auth/me = 401` passed.
  - Billing plans returned four plans with required limits.
  - License status returned the controlled no-subscription state.
  - `sofia.ai` feature check was allowed through audited platform-owner bypass.
  - Billing checkout session creation returned HTTP 200 and a redirect URL.
  - Temporary files were removed by the smoke script.
- Production browser E2E with password supplied through a temporary local file:
  OK.
  - `npm run smoke:e2e:prod`: OK, 4 passed and 1 controlled skip.
  - Login page rendered.
  - Platform-owner login, API session checks, core routes and logout passed.
  - Billing/license dashboard, checkout redirect and controlled portal state
    passed.
  - Public Starter signup test remained skipped because it creates a real
    workspace and is run only when explicitly enabled.
- Authenticated production route audit: OK.
  - Marketing routes: 1.
  - Public app routes: 5.
  - Authenticated routes: 43.
  - Admin Master routes: 19.
  - Findings: 0.
  - Blocking findings: 0.
  - Password was loaded from a temporary file outside the repository and removed
    after the run.

Sofia, Evolution and n8n diagnostics:

- Runtime `npm run infra:diagnostics`: OK.
  - Sofia enterprise mode: enabled.
  - Native Sofia pipeline: available.
  - Ollama configured and live, model `qwen2.5:0.5b`, generation OK.
  - Evolution configured and connected, instance state `open`.

Remaining release gates:

- `SECRET_ROTATION_ATTESTATION_MISSING`: provider-side rotation and old-value
  revocation still require real operator evidence before setting
  `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES`.
- `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`: Enterprise self-service checkout needs
  real `STRIPE_PRICE_ENTERPRISE_MONTHLY`, `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
  and/or `STRIPE_PRICE_ENTERPRISE_YEARLY` values if Enterprise must be purchasable
  online without manual sales.
- Real WhatsApp provider-origin proof is still required: external customer
  message to the configured Evolution or Meta number, backend intake, Sofia
  response dispatch and conversation/audit log.
- Backup/restore rehearsal and observability dashboard evidence should be
  refreshed before declaring full public go-live.

Operational evidence helper added after this cycle:

- `npm run go-live:evidence` / `npm --prefix backend run go-live:evidence`.
- Purpose: read runtime database evidence after real provider-origin events and
  print only sanitized proof for:
  - WhatsApp/Sofia inbound, outbound, human queue and workspace inbox records.
- Required execution context: API runtime or secure shell with `DATABASE_URL`;
  local execution without `DATABASE_URL` fails closed with
  `DATABASE_URL_REQUIRED`.
- Useful flags:
  - `--since-minutes <minutes>`.
  - `--message-id <provider-message-id>` and `--provider evolution|meta_whatsapp`
    for WhatsApp proof.
- This helper does not create payments, does not send WhatsApp messages, does
  not forge webhooks and does not print raw payloads, tokens, phone numbers or
  e-mail addresses.

Decision:

- Runtime is operational after commit `f33ecfb` promotion.
- Not yet declared `100% public go-live` because the remaining gates require
  external provider proofs and real secret-rotation attestation.

## 2026-07-14 - Provider Evidence Runtime Promotion

Deployment evidence:

- Latest repository HEAD published to `main`:
  `28f9630e1f969e82629886eab7c2ff56fb02ab32`.
- API image promoted on the Oracle host:
  `ilpq1qfz496ec30yng1eg14g:28f9630e1f969e82629886eab7c2ff56fb02ab32`.
- Runtime container observed after promotion:
  `ilpq1qfz496ec30yng1eg14g-222151228761`.
- Public `GET https://api.dz23.com.br/api/version`: HTTP 200 with build
  `28f9630e1f969e82629886eab7c2ff56fb02ab32`.
- Public `GET https://api.dz23.com.br/api/health`: HTTP 200.
- Public `GET https://api.dz23.com.br/api/ready`: HTTP 200 with connected
  database, redis, storage, aiMemory, users, credentials, sessions, membership,
  companies, accountFlows and billing.

Runtime checks:

- Runtime `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.

Provider evidence helper:

- Runtime command:
  `npm run go-live:evidence -- --since-minutes 1440`.
- Result: OK.
- WhatsApp/Sofia evidence in the inspected window:
  - inbound message evidence found.
  - outbound Sofia answer evidence found.
  - workspace inbox update evidence found.
  - dedupe evidence found.
  - counts: `conversationLogRows=40`, `humanQueueRows=9`,
    `workspaceWhatsappRows=13`.
- The evidence command masks provider IDs, contacts, e-mails and payload hashes
  and does not print tokens, raw payloads, QR codes, phone numbers or secrets.

Important caveat:

- The 1440-minute evidence validates runtime database records and provider
  processing history in the inspected window. For final release-signoff of a
  specific fresh transaction/message, rerun the same helper with the exact
  `--checkout-session-id` and/or `--message-id` captured from the new event.

Remaining release gates:

- `SECRET_ROTATION_ATTESTATION_MISSING`: still requires real provider-side
  rotation, old-value revocation and operator attestation. Do not set
  `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` without
  that evidence.
- `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`: Enterprise self-service remains blocked
  until approved real Woovi Enterprise price envs are configured or the product
  decision is changed to keep Enterprise manual.

## 2026-07-14 - Post-Deploy Validation for 4bca5b6

Deployment evidence:

- Repository commit deployed to the public API and frontend line:
  `4bca5b6ae4312bf2cd34cdbd3b0c929f34167577`.
- Public `GET https://api.dz23.com.br/api/version`: HTTP 200 with build
  `4bca5b6ae4312bf2cd34cdbd3b0c929f34167577`.
- Public `GET https://api.dz23.com.br/api/health`: HTTP 200.
- Public `GET https://api.dz23.com.br/api/ready`: HTTP 200 with connected
  database, redis, storage, aiMemory and billing readiness.

Runtime checks:

- Runtime `npm run production:check`: OK with warnings only:
  `ENTERPRISE_CHECKOUT_NOT_CONFIGURED` and
  `SECRET_ROTATION_ATTESTATION_MISSING`.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=22`,
  `total=22`.
- `npm run smoke:public`: OK, 21/21 checks.
- `npm run ops:evidence`: OK on the expected API build.

Authenticated route audit:

- Command: `npm run audit:routes` with secure password-file handling.
- Checked at: `2026-07-15T00:13:31.248Z`.
- Marketing routes: 1/1 OK.
- Public app routes: 5/5 OK.
- Authenticated app routes: 43/43 OK.
- Admin Master routes: 19/19 OK.
- Findings: 0.
- Blocking findings: 0.
- The temporary password file and related environment variables were removed
  after the command completed. No password, token, cookie or session value was
  printed.

CORS validation:

- `OPTIONS https://api.dz23.com.br/api/auth/login`: HTTP 204 for:
  `https://dz23.com.br`, `https://www.dz23.com.br`,
  `https://app.dz23.com.br`,
  `https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app`,
  `http://localhost:8080` and `http://localhost:5173`.
- `Access-Control-Allow-Origin` returned the specific requested origin for
  each allowed origin; no wildcard was observed.
- Allowed methods included `GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS`.
- Allowed headers included `content-type`, `authorization`, `x-tenant-id`,
  `x-request-id` and `idempotency-key`.

Remaining release gates:

- Provider-side secret rotation attestation is still missing. Do not set
  `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` without
  real provider rotation and old-value revocation.
- Final unrestricted public signoff still needs fresh provider-origin proof for
  the selected Woovi transaction and selected WhatsApp customer-message flow,
  plus non-production restore rehearsal evidence.

Provider evidence recheck:

- Runtime command:
  `npm run go-live:evidence -- --since-minutes 1440`.
- WhatsApp/Sofia evidence in the inspected window:
  - inbound message evidence: found.
  - outbound Sofia answer evidence: found.
  - workspace inbox update evidence: found.
  - dedupe evidence: found.
  - evidence command masked provider IDs, contacts and payload identifiers and
    did not print tokens or raw payloads.

Backup and restore rehearsal:

- Backup source:
  `/home/ubuntu/dz23-backups/20260714T023555Z`.
- Existing backup integrity checks:
  - `dz23-postgres.dump.gz`: gzip OK.
  - `SHA256SUMS`: OK from the ops evidence collector.
- DZ23 restore rehearsal:
  - Restored `dz23-postgres.dump.gz` into an isolated temporary
    `postgres:18-alpine` container.
  - Restore status: OK.
  - Restored counts: `schema_migrations=21`, `tables=38`,
    `billing_plans=4`, `users=54`, `tenants=48`, `companies=49`.
  - Note: runtime database currently has `applied=22`; this backup predates the
    latest POS migration and therefore rehearses the backup line available at
    the time of the dump, not the current post-POS schema.
  - Temporary restore container removed after validation.

## 2026-07-15 Frontend Authenticated Users E2E Password-File Harness

Scope: prepared the production frontend E2E path for the two operational users
without printing passwords, tokens, cookies or session values.

Changes:

- Added `npm run smoke:e2e:users`, backed by
  `scripts/e2e-authenticated-users.mjs`.
- Added `e2e/authenticated-users.spec.ts` for real UI login against
  `https://app.dz23.com.br` using separate password sources:
  `E2E_ADMIN_PASSWORD_FILE` for `adm@dz23.com.br` and
  `E2E_TEST_PASSWORD_FILE` for `teste@teste.com.br`.
- Password files remain operator-local only; `.gitignore` already excludes
  `.secrets/`, `.credentials/`, `*.password`, `auth-password*.txt` and
  `e2e-password*.txt`.

Covered by the focused spec when operator password files are present:

- Admin user logs in through the real login form, reaches `/dashboard`,
  is verified as platform owner, accesses `/admin-master/overview`, sees
  plans/license, starts Professional monthly checkout, and logs out.
- Test user logs in through the real login form, reaches `/dashboard`,
  is verified as non-platform owner, is blocked from `/admin-master/overview`,
  sees Enterprise plan/license context, receives controlled Professional
  checkout denial, and logs out.
- The spec records critical console/page/request failures and sanitizes
  token-like values in any failure message.

Validation run in this cycle:

- `npm run smoke:e2e:users -- --dry-run`: OK; reported both password sources
  missing without printing secret values.
- `E2E_BASE_URL=https://app.dz23.com.br VITE_API_URL=https://api.dz23.com.br
npx playwright test e2e/authenticated-users.spec.ts --project=chromium
--reporter=list`: OK structure check; 2 tests skipped because password
  files were intentionally absent.
- `npm run typecheck`: OK.
- `npm run lint`: OK.
- `npm run build`: OK.

Remaining blocker:

- Real authenticated browser execution still requires the operator to create
  local password files outside Git and set:
  `E2E_ADMIN_PASSWORD_FILE` and `E2E_TEST_PASSWORD_FILE`.

## 2026-07-15 Frontend Authenticated Users E2E Test Login Diagnosis

Scope: audited the authenticated users E2E after admin passed and
`teste@teste.com.br` appeared to fail with HTTP 401 in the UI flow.

Root cause:

- `e2e/authenticated-users.spec.ts` was asserting that the first
  `POST /api/auth/login` response must be HTTP 200.
- The production UI intentionally attempts login with the configured default
  frontend scope first (`VITE_AUTH_TENANT_SLUG` / `VITE_AUTH_COMPANY_SLUG`,
  defaulting to `dz23` / `dz23`) and falls back to an unscoped login when the
  server returns a scope/membership resolution error.
- The operational test user is now explicitly aligned to the production
  frontend default scope (`dz23` / `dz23`) as an `operator` with an active
  Enterprise subscription, so the UI can validate a regular non-master user
  without requiring a tenant selector on the login screen.

Evidence:

- Frontend `AuthContext.signIn` retries without tenant/company only for
  `LOGIN_MEMBERSHIP_NOT_FOUND` / tenant-scope errors.
- Backend `AuthenticateUserUseCase` verifies active user and credential before
  tenant/company resolution. Therefore `LOGIN_PASSWORD_INVALID` or
  `LOGIN_CREDENTIAL_NOT_FOUND` is not caused by tenant/company payload.
- `test-user:upsert` source and built dist script create/ensure
  `operator` tenant/company membership, Enterprise subscription and rotate or
  save an active credential for the provided test-user password.

Change:

- Updated `e2e/authenticated-users.spec.ts` to record all
  `POST /api/auth/login` responses during the UI login action and require at
  least one sanitized HTTP 200 response after the page reaches `/dashboard`.
- If login never succeeds, the assertion reports only sanitized status/code
  pairs, e.g. `LOGIN_PASSWORD_INVALID` or `LOGIN_MEMBERSHIP_NOT_FOUND`, without
  printing password, token, cookie or raw payload.

Validation:

- `npm run smoke:e2e:users` with password files created in a local temporary
  `.secrets` directory and removed in the command `finally` block: OK, 2 tests
  passed.
- Admin user: dashboard, Admin Master, Enterprise license, checkout endpoint and
  logout validated.
- Test operator: dashboard, no platform-owner permissions, Admin Master blocked,
  Enterprise license visible, checkout permission denied as expected and logout
  validated.
- `npm run typecheck`: OK.
- `npm run lint`: OK.

## 2026-07-15 Live Webhook/Observability Follow-up - d19f596

Scope: live endpoint checks after QA evidence update. No runtime env, provider
secret, payment, database data or production business rule was changed.

Checks executed:

- Meta WhatsApp webhook handshake: `GET /api/webhooks/meta/whatsapp` returned
  HTTP `200` and echoed the expected challenge for the configured verify token.
- Evolution webhook public unauthorized probe: `POST /api/webhooks/evolution/whatsapp`
  without the internal/provider secret returned HTTP `401` with
  `SOFIA_WEBHOOK_UNAUTHORIZED`, confirming fail-closed behavior.
- Evolution provider runtime: `dz23-default` exists but reports
  `connectionState=connecting/close`; logs show QR limit/session refusal before
  the new QR was generated. Current artifact generated for pairing:
  `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\runtime-artifacts\dz23-evolution-qr.png`.
- Observability public status: `https://status.dz23.com.br` redirects to
  `/setup-database`; Uptime Kuma container is healthy but not initialized as a
  usable public status page.

Open actions:

- Scan the current Evolution QR, rerun `npm run sofia:whatsapp:diagnostics`,
  then send a real external customer WhatsApp message to prove inbound,
  Sofia native outbound and inbox/thread creation.
- Initialize Uptime Kuma or replace it with an operational status page before
  claiming public observability readiness.

## 2026-07-15 Sofia/WhatsApp Agent Evidence

Scope: focused local audit for Sofia Native WhatsApp/Evolution/Meta code paths.
No Billing, Auth, Frontend, runtime env, provider secret or production data was
changed.

Files and areas reviewed:

- `backend/api/src/plugins/public-sofia.ts`
- `backend/api/src/routes/sofia/public-sofia.handlers.ts`
- `backend/api/src/ai/sofia/channels/*`
- `backend/api/src/whatsapp/*`
- Focused Sofia/WhatsApp tests under `backend/tests/*sofia*` and
  `backend/tests/*whatsapp*`.

Validation:

- `npm run test -- tests/public-sofia-channels.test.ts tests/sofia-whatsapp-smoke.test.ts tests/sofia-whatsapp-diagnostics.test.ts tests/whatsapp-evolution-connection.test.ts tests/whatsapp-runtime-status.test.ts tests/whatsapp-outbound.test.ts`
  passed: 6 test files, 44 tests.

Result:

- OK: local Sofia/WhatsApp test coverage is green for webhook security,
  normalization, native dispatch, diagnostics, runtime status, Evolution
  connection handling and outbound behavior.
- OK: no local bug was identified in the audited Sofia/WhatsApp scope.
- WARNING: the remaining Evolution proof is operational, not code-level:
  instance pairing must be completed from the current QR, followed by a real
  inbound WhatsApp message and a new `sofia:whatsapp:diagnostics` run.
- BLOCKER for final WhatsApp proof: no recent real inbound/outbound evidence
  can be produced until the Evolution instance is connected and receives a real
  customer message.

## 2026-07-15 Billing/Onboarding Agent Evidence

Scope: focused frontend audit for self-service SaaS entry, Starter activation
and paid checkout CTAs. No Sofia, WhatsApp, Auth, Billing backend structure,
runtime env, provider secret or production data was changed.

Files and areas reviewed:

- `src/components/billing/PlanCard.tsx`
- `src/pages/CheckoutPage.tsx`
- `src/pages/auth/RegisterPage.tsx`
- `src/pages/LandingPage.tsx`
- `src/services/billing/*`

Validation:

- Search for active broken CTAs such as `Ativar com vendas`, `falar com vendedor`,
  `Falar com vendedor`, `sales` and related sales handoff wording in the scoped
  frontend files: no active Starter sales handoff found.
- `npm run test -- src/components/billing/PlanCard.test.tsx src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx`
  passed: 3 test files, 9 tests.

Result:

- OK: Starter `R$ 0` remains self-service. The CTA is `Criar Starter grátis`,
  the checkout page creates a free Starter workspace without payment/card, and
  the flow ends with a secure first-access e-mail state.
- OK: Professional and Business remain on online paid checkout when the billing
  API reports provider checkout availability.
- OK: Enterprise remains fail-closed without a fake price or human-sales CTA
  when provider pricing is not configured for the selected cycle.
- BLOCKER for Enterprise fully automatic purchase: provider prices/env must be
  configured for Enterprise before enabling automatic Enterprise checkout. No
  fictitious price was added.

## 2026-07-15 Infra/Observability Agent Evidence

Scope: public infrastructure and observability audit only. No code, runtime
configuration, Coolify, Oracle, Billing, Auth, Sofia, database data or secrets
were changed.

Public endpoint audit:

| Target | Result | Evidence |
| --- | --- | --- |
| `https://dz23.com.br` | OK | HTTP `200`, `Cache-Control: no-store`, server `nginx/1.27.5`. |
| `https://www.dz23.com.br` | OK | HTTP `200`, `Cache-Control: no-store`, server `nginx/1.27.5`. |
| `https://app.dz23.com.br` | OK | HTTP `200`, `Cache-Control: no-store`, server `nginx/1.27.5`. |
| `https://api.dz23.com.br/api/health` | OK | HTTP `200`, `Cache-Control: no-store`. |
| `https://api.dz23.com.br/api/live` | OK | HTTP `200`, `Cache-Control: no-store`. |
| `https://api.dz23.com.br/api/ready` | OK | HTTP `200`, `Cache-Control: no-store`. |
| `https://api.dz23.com.br/api/version` | OK | HTTP `200`, `Cache-Control: no-store`. |
| `https://status.dz23.com.br` | BLOCKER | HTTP `302` redirect to `/setup-database`; public status page is not initialized. |

Validation:

- `npm run smoke:tls`: OK, `3/3`; `www.dz23.com.br`,
  `dz23.com.br` and `api.dz23.com.br` use valid Let's Encrypt
  certificates with at least 78 days remaining at audit time.
- `npm run smoke:public`: OK, `21/21`; public frontend/API routes,
  billing plans, protected license auth, allowed CORS origins and attacker
  origin rejection checks passed.

Result:

- OK: production frontend and API public availability are green for the audited
  endpoints.
- OK: TLS certificates are valid for the audited public domains.
- BLOCKER for observability readiness: `status.dz23.com.br` is still in Uptime
  Kuma setup flow (`/setup-database`) and cannot yet be used as a public status
  page.
- Required follow-up: initialize Uptime Kuma or replace it with an operational
  status page, then record monitor names, alert owner, escalation path and a
  fresh sanitized status-page evidence run.

Current correction (2026-08-13): the historical status-page blocker above is
closed. `https://status.dz23.com.br/status/dz23` returns HTTP 200 and publishes
DZ23 App, API Health, Live, Ready and Version monitors. The operational
preflight now validates this surface. The same preflight exposed and then
correctly resolved a false backup-integrity failure caused by attempting to
read private artifacts without `sudo`; the latest checksums and gzip tests pass.
A post-migration backup at `20260813T043433Z` restored in isolated PostgreSQL
containers with 164 DZ23 migration rows and 120 n8n public tables. Full go-live
remains gated by real secret rotation and provider-origin business cycles.

## 2026-07-15 Frontend QA Agent Evidence

Scope: focused frontend QA audit for critical CTAs, auth integration and
billing/register smoke coverage. No backend, Auth, Billing provider, runtime env,
database data, infrastructure or secret value was changed.

Files and areas reviewed:

- `src/pages/*`
- `src/components/*`
- `src/services/auth/auth-api-client.ts`
- `src/components/layout/AppShell.tsx`
- `src/components/system/HttpAuthBridge.tsx`

Validation:

- Text search for critical stale/broken strings:
  `Ativar com vendas`, `falar com vendedor`, `Sem conexão com o servidor`,
  `mock`, `placeholder`, `TODO`, `FIXME`, `Supabase`, `supabase`.
- Auth integration review confirmed the login client uses the real REST API
  endpoints in `src/services/auth/auth-api-client.ts`, including
  `/api/auth/login`, `/api/auth/refresh`, `/api/auth/logout`, `/api/auth/me` and
  `/api/auth/sessions`.
- `npm run typecheck`: OK.
- `npm run test -- src/components/billing/PlanCard.test.tsx src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx`:
  OK, 3 test files and 9 tests passed.

Result:

- OK: no active production CTA was found for `Ativar com vendas` or `falar com
  vendedor`; those strings appear only in tests that assert the old CTA is not
  rendered.
- OK: no Supabase Auth usage was found in the critical login path.
- OK: `mock` occurrences in the scoped audit are limited to tests or the
  non-REST legacy hydration path guarded by `runtime.USE_REST_API`; the active
  REST login flow remains API-backed.
- OK: placeholders found are normal input placeholders, not fake production
  behavior.
- No frontend code change was required in this pass.

## 2026-07-15 Runtime/Production Agent Evidence

Scope: production runtime validation through SSH, Docker and public HTTP probes.
No code, runtime env, Billing, Auth, Frontend, Sofia implementation, database data
or secret value was changed.

Runtime containers:

- API container: `ilpq1qfz496ec30yng1eg14g-101605400438`
- API image/build: `b84e34a0cc5e5b2dc1f5e553c4801979c0f458ae`
- Frontend container: `lplf1bpjzgj7rb5ksyp6c1p3-101605371911`
- Frontend image/build: `b84e34a0cc5e5b2dc1f5e553c4801979c0f458ae`

Container validation:

- `npm run production:check`: OK, `ok=true`, no issues.
  - Warning: `SECRET_ROTATION_ATTESTATION_MISSING` for provider-side secret
    rotation attestation.
- `npm run db:migration:status`: OK, `pending=0`, `applied=23`, `total=23`.
- `npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120`:
  BLOCKER, `ok=false`.
  - Evolution provider configured: yes.
  - Evolution webhook configured: yes.
  - Channel route active/company-scoped/auto-reply enabled: yes.
  - Evolution instance state: `close`.
  - Operational blocker: instance must be paired/reconnected through QR until
    `connectionState=open`, then one real external customer message must be sent
    before inbound/outbound Sofia proof can be produced.

Public API validation:

| Endpoint | Result | Evidence |
| --- | --- | --- |
| `https://api.dz23.com.br/api/health` | OK | HTTP `200`, security headers and `Cache-Control: no-store`. |
| `https://api.dz23.com.br/api/live` | OK | HTTP `200`, security headers and `Cache-Control: no-store`. |
| `https://api.dz23.com.br/api/ready` | OK | HTTP `200`; database, Redis, storage, AI Memory/Qdrant, users, membership, companies and billing connected. |
| `https://api.dz23.com.br/api/version` | OK | HTTP `200`, build `b84e34a0cc5e5b2dc1f5e553c4801979c0f458ae`, environment `production`. |

Observability validation:

- Uptime Kuma container: `uptime-kuma-hcp9qvjq2lcpcqsjf2ytlcjf`, image
  `louislam/uptime-kuma:2`, status `Up 38 hours (healthy)`.
- `https://status.dz23.com.br`: BLOCKER, HTTP `302` redirect to
  `/setup-database`; the public status page is not initialized yet.

Result:

- OK: deployed API/frontend runtime is on build `b84e34a0cc5e5b2dc1f5e553c4801979c0f458ae`.
- OK: production readiness and migrations are green.
- OK: public API health/live/ready/version are green.
- BLOCKER: Evolution WhatsApp proof is operationally blocked until QR pairing is
  completed and a real external customer message is received.
- BLOCKER: public observability/status page remains uninitialized at
  `status.dz23.com.br`.

## 2026-07-15 Status Page Agent Evidence

Scope: read-only mapping for the minimum safe path to make
`https://status.dz23.com.br` operational. No Uptime Kuma admin user, password,
monitor, notification channel, container, volume, Billing, Auth, Sofia, database
data or secret value was changed.

Current public evidence:

- `curl -I --max-redirs 0 https://status.dz23.com.br`: HTTP `302`.
- Redirect target: `/setup-database`.
- Conclusion: DNS, TLS and reverse proxy are reaching the Uptime Kuma service,
  but Uptime Kuma has not completed its initial database/owner setup. This is
  not an API/frontend availability issue.

Existing repository evidence reviewed:

- `docs/INFRA-DEPLOY-OBSERVABILITY-AUDIT-2026-07-15.md` already records Uptime
  Kuma as healthy at the container level but not initialized publicly.
- `backend/docs/operations-runbooks.md` lists Uptime Kuma as the intended tool
  for external HTTP checks.
- `docs/GO-LIVE-CHECKLIST.md` already marks the public status page as a
  go-live follow-up.

Minimum safe initialization procedure:

1. Open `https://status.dz23.com.br/setup-database` in the browser.
2. Complete Uptime Kuma initial database setup using the existing persistent
   Coolify volume. Use SQLite only if this instance is intended to remain a
   simple standalone status service; use a dedicated Postgres database only if
   operations wants external DB backups and lifecycle management.
3. Create one owner/admin account and store the password in the approved
   password manager or Coolify secret process. Do not paste it in chat, commit
   it, or put it in public docs.
4. Create a public status page named `DZ23 Status`.
5. Configure the entry page/public route so visitors reach the public status
   page instead of the setup/admin flow.
6. Create notification delivery for the owner/on-call contact before declaring
   observability complete. Email via the existing mail provider is sufficient
   for the first release if it is verified; add a second channel later.

Minimum public monitors:

| Monitor | Type | Expected result |
| --- | --- | --- |
| `DZ23 Frontend Root` | HTTPS GET `https://dz23.com.br` | HTTP `200` |
| `DZ23 Frontend WWW` | HTTPS GET `https://www.dz23.com.br` | HTTP `200` |
| `DZ23 App` | HTTPS GET `https://app.dz23.com.br` | HTTP `200` |
| `DZ23 API Health` | HTTPS GET `https://api.dz23.com.br/api/health` | HTTP `200` |
| `DZ23 API Live` | HTTPS GET `https://api.dz23.com.br/api/live` | HTTP `200` |
| `DZ23 API Ready` | HTTPS GET `https://api.dz23.com.br/api/ready` | HTTP `200` |
| `DZ23 API Version` | HTTPS GET `https://api.dz23.com.br/api/version` | HTTP `200` |
| `DZ23 Billing Plans` | HTTPS GET `https://api.dz23.com.br/api/billing/plans` | HTTP `200` |

Optional second-phase monitors:

- `https://api.dz23.com.br/api/webhooks/meta/whatsapp` only as a controlled
  handshake probe when the verify token is supplied from a private secret store;
  do not expose the token in the monitor name, URL shown publicly, or logs.

Validation after setup:

- `curl -I --max-redirs 0 https://status.dz23.com.br` must no longer redirect
  to `/setup-database`.
- Public visitors must see only the status page, not the admin setup flow.
- All minimum monitors must be green after at least one successful interval.
- A manual notification test must be sent to the configured on-call contact.
- `npm run smoke:public` should still pass after status page setup.

Risks and prerequisites:

- The setup creates privileged admin credentials. They must be stored outside
  the repo and never printed in terminal/chat/report output.
- Public monitor names and descriptions must not include internal hostnames,
  container names, API keys, tokens, raw webhook payloads or customer data.
- If Uptime Kuma is initialized with SQLite, DR evidence must include the Uptime
  Kuma persistent volume backup/restore path. If initialized with Postgres, DR
  evidence must include the database dump/restore path.
- Do not delete or recreate the Uptime Kuma volume without a backup; doing so
  would erase monitors, status pages and notification configuration.

Status:

- Procedure mapped: yes.
- Public blocker remains: yes, until the UI setup is completed and validated.
- Secrets exposed: no.

## 2026-07-15 Evolution Recovery Agent Evidence

Scope: Evolution WhatsApp recovery for the configured `dz23-default` channel.
No Billing, Auth, Frontend, channel route, webhook secret, API key, QR payload,
raw message payload, instance deletion, logout or destructive reset was changed.

Runtime diagnostic:

- API container checked: current production API runtime.
- Command: `npm run sofia:whatsapp:diagnostics -- --provider evolution --channel-key dz23-default --since-minutes 120`.
- Provider env/config: configured.
- Evolution webhook config: enabled and configured.
- Channel route: active, company-scoped and auto-reply enabled.
- Last inbound in the 120-minute window: missing.
- Last outbound in the 120-minute window: missing.

Recovery action:

- Initial Evolution state: `close`.
- Safe reconnection endpoint used: `/instance/connect/{instance}`.
- Destructive actions avoided: no instance delete, no logout, no reset.
- Evolution returned a fresh QR/pairing response successfully.
- QR artifact saved locally for operator pairing:
  `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia\runtime-artifacts\dz23-evolution-qr.png`.
- The QR image is operator-only and must not be committed or pasted into reports.
- State after requesting the new QR: `connecting`.

Current status:

- WARNING: Evolution is no longer merely closed; it is waiting for WhatsApp
  pairing with the new QR.
- BLOCKER: real inbound/outbound Sofia proof cannot be produced until the QR is
  scanned and Evolution reports `connectionState=open`.

Next validation after QR scan:

1. Rerun the Evolution diagnostic command above.
2. Confirm `instanceOpen.open=true` and state `open`.
3. Send one real external customer WhatsApp message to the paired number.
4. Rerun the Sofia WhatsApp smoke for provider `evolution`.
5. Confirm inbound log exists and Sofia native outbound status is
   `answered`, `sent` or `delivered`.

Secrets exposed: no.
QR committed: no.

## 2026-07-15 Final Agent Round Deployment Evidence

Scope: coordinated subagent round plus controlled API promotion to the latest
published backend build. No secrets were printed. No QR artifact was committed.

Commits integrated:

- `e178380`: Evolution recovery evidence.
- `8c441d5`: go-live operations evidence.
- `a62b393`: Ollama base URL alias support.

Deployment:

- API image promoted to build `a62b393b6c908a2ed915b80096f07d13816124c7`.
- Public `/api/version` returned build `a62b393b6c90`.
- Promotion backup timestamp on the server: `20260715T111707Z`.

Validation after promotion:

- `npm run smoke:version`: OK.
- Runtime `npm run production:check`: OK, no issues.
- Runtime `npm run db:migration:status`: OK, `pending=0`, `applied=23`.
- `npm run smoke:public`: OK, 21/21.
- `npm run smoke:tls`: OK, 3/3.
- Focused Ollama/production-check tests: OK, 2 files / 24 tests passed.
- `npm run security:secrets`: OK, no versioned secrets detected.

Known warnings after promotion:

- `ENTERPRISE_CHECKOUT_NOT_CONFIGURED`: Enterprise automatic checkout still
  requires Woovi Enterprise price envs or a formal custom/manual plan decision.
- `SECRET_ROTATION_ATTESTATION_MISSING`: provider-side rotation and exact-scope
  private attestation remain required before unrestricted public security
  signoff.

Evolution status after promotion:

- Evolution provider config: OK.
- Evolution webhook config: OK.
- Sofia route: active, company-scoped, auto-reply enabled.
- Runtime state after deploy: `close`.
- A fresh QR/pairing response was generated from the promoted API runtime and
  saved only as a local operator artifact:
  `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia\runtime-artifacts\dz23-evolution-qr-current.png`.
- BLOCKER: scan the QR in WhatsApp and rerun the Evolution diagnostic before
  claiming real WhatsApp/Sofia inbound and outbound proof.

Subagent work result:

- Auto-onboarding: Starter self-service is automatic; no public assisted-sales
  CTA remains in the audited path.
- Sofia/Ollama: code is ready for Ollama via `OLLAMA_URL` or
  `OLLAMA_BASE_URL`; runtime still needs an active Ollama service and downloaded
  model.
- Go-live ops: public, TLS, runtime production and migration gates are green for
  the validated build; status page setup and secret rotation attestation remain
  open.

## 2026-07-15 Checkout-Onboarding Agent Pass

Scope: public pricing/register/checkout/onboarding frontend contracts only.
No WhatsApp/Evolution, backend Auth/Billing, provider env, server or secret
changes were made.

Audit result:

- Starter remains automatic and free: public CTAs resolve to
  `/checkout?plan=starter&cycle=monthly`, the checkout form calls the existing
  `createStarterSignup` repository method, and the frontend contract maps that
  to `POST /api/billing/starter/signup`.
- Paid plans remain provider-backed only: Professional, Business and
  Enterprise public checkout use the existing availability guard over
  `GET /api/billing/plans` and only call
  `POST /api/billing/checkout/public-session` when a real `stripe` or `woovi`
  checkout cycle is configured.
- First access/onboarding remains contract-backed through
  `POST /api/onboarding/complete` with setup token plus password; no mock
  onboarding endpoint was added.

Change:

- Replaced the register-page plan detection by URL substring with an explicit
  typed `SubscriptionPlanId` per plan entry, preventing a future copy/link edit
  from routing the wrong plan state.
- Added a focused register-page regression covering configured Professional
  and Business checkout links while Enterprise stays blocked when provider
  price metadata is absent.

Validation:

- `npm run test -- src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts`:
  OK, 4 files / 23 tests passed.
- Earlier full focused checkout set in this pass:
  `npm run test -- src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/components/billing/PlanCard.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts`:
  OK before the register hardening, 6 files / 32 tests passed.
- Final focused checkout set after register hardening:
  `npm run test -- src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/components/billing/PlanCard.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts`:
  OK, 6 files / 33 tests passed.
- `npm run typecheck`: OK.
- `npm run build`: OK; Vite production build and PWA generation completed.

Pending:

- Real paid-money-path proof remains outside this frontend pass and still
  requires the controlled provider-origin checkout/webhook evidence already
  tracked above.

## 2026-07-15 Sofia/Ollama Foundation Follow-up

Scope: Sofia Enterprise LLM routing, native WhatsApp pipeline audit and
provider-chain documentation. No Auth, Billing, Frontend, runtime env, provider
secret, Meta webhook contract, Evolution webhook contract, database migration or
production data was changed.

Audit findings:

- Sofia native WhatsApp dispatch is primary in `MetaWhatsAppInboundPipeline`;
  n8n remains only an optional fallback when native outbound is not configured
  or the native pipeline fails.
- The active Sofia source path in this checkout is
  `backend/api/src/ai/sofia`, while the expected task path
  `backend/api/src/sofia` does not exist.
- `SOFIA_LLM_PROVIDER=auto` already orders configured providers as Ollama,
  OpenAI, OpenRouter, Groq, DeepSeek, Mistral, Anthropic and Google.
- Gap found: production `auto` without any usable LLM provider still created
  Sofia Enterprise with a disabled provider, which could produce deterministic
  fallback text instead of failing closed.

Correction:

- Production now refuses to create Sofia Enterprise when
  `SOFIA_LLM_PROVIDER=auto` has no usable Ollama or paid LLM provider.
- `SOFIA_LLM_PROVIDER=disabled` remains the explicit deterministic mode, and is
  documented as not valid AI-readiness evidence.
- Provider-chain/env documentation was updated in
  `backend/docs/agent-sofia-ollama-evidence.md` and
  `backend/docs/sofia-enterprise-native.md`.

Focused validation:

- `npm --prefix backend run test -- tests/sofia-llm-provider-routing.test.ts tests/meta-whatsapp-cloud-api.test.ts -- --maxWorkers=1`:
  OK, 2 files and 31 tests passed.

Remaining blockers:

- Runtime proof still requires the API container to reach Ollama through
  `OLLAMA_URL` or `OLLAMA_BASE_URL` and have the configured model pulled.
- Real WhatsApp/Sofia proof still requires an exact provider-origin inbound and
  outbound message after Evolution is open or Meta is selected.

## 2026-07-15 QA Frontend/UX Critical Routes

Scope: frontend UX audit for entry routes, billing/license, WhatsApp providers,
Sofia/Admin Master and controlled loading/error/empty states. No backend,
Auth guard, Billing backend, provider secret, runtime env, database data or
production configuration was changed.

Audit findings:

- Existing E2E and unit tests already guard public entry/checkout/register
  against dead sales CTAs such as `falar com vendas`, `falar com vendedor` and
  `contato comercial`.
- Most `placeholder` hits are input placeholders and not dead CTAs.
- Legacy `/admin` already blocks API-mode sections without backend contract.
- Gap found in `/admin-master/*`: several pages rendered empty states such as
  `Sem webhooks`, `Sem logs`, `Sem uso registrado` or indefinite loading when
  the `/api/platform/*` contract failed or returned no data. That could hide
  backend/contract outages from the platform owner.
- AI Memory used future-facing copy (`Ficará disponível...`) instead of an
  explicit controlled backend-contract state.

Correction:

- Admin Master pages now show controlled integration errors for failed
  `companies`, `users`, `plans`, `billing`, `integrations`, `webhooks`,
  `services`, `audit`, `logs`, `health`, `sofia`, `storage`, `automation`,
  `security` and `settings` queries.
- AI Memory now states the backend contract is pending and names the required
  RBAC, audit and tenant-filter controls instead of promising a future UI.
- Legacy `/admin` fallback copy now states that no administrative action is
  exposed without a persistent, audited and authorized backend contract.
- No Admin Master RBAC/guard was weakened; unauthenticated browser access still
  redirects to login.

Validation:

- `npm run test -- src/pages/admin-master/pages.test.tsx src/pages/admin/PlatformAdminPage.test.tsx -- --runInBand`:
  OK, 2 files and 4 tests passed.
- Browser plugin path attempted first, but the in-app Browser webview failed to
  attach for the localhost page. Playwright fallback was used.
- Playwright rendered check for
  `http://127.0.0.1:5173/admin-master/ai-memory`: redirected to
  `/auth/login?redirect=%2Fadmin-master%2Fai-memory`, page title `Entrar — DZ23`,
  login UI rendered and Admin Master content was not exposed anonymously.

Known risks:

- Local rendered check logged CORS errors for
  `https://api.dz23.com.br/api/billing/plans` from `http://127.0.0.1:5173`;
  this is an environment/API-origin issue and not caused by the Admin Master UX
  change.
- Authenticated Admin Master visual proof still needs a platform-owner session
  or a controlled authenticated E2E fixture. Current validation intentionally
  did not bypass RBAC.

## 2026-07-15 Billing/Onboarding Agent Pass

Scope: public SaaS acquisition flow from Landing/Register/Plans to Starter signup and paid checkout. No Auth core, Billing core, provider env, server runtime, webhook processing, Sofia or WhatsApp code was changed.

Audit result:

- Starter remains self-service and free: CTAs point to `/checkout?plan=starter&cycle=monthly`, `CheckoutPage` calls `createStarterSignup`, and `BillingApiClient.createStarterSignup` maps to `POST /api/billing/starter/signup` with `skipAuth=true`.
- No active Starter acquisition CTA was found for `Ativar com vendas`, `Falar com vendas`, `falar com vendedor` or `contato comercial` in the scoped frontend path. Remaining occurrences are regression evidence in docs/tests.
- Paid plans remain provider-gated: Professional, Business and Enterprise use `GET /api/billing/plans` checkout metadata and only call `POST /api/billing/checkout/public-session` when the selected provider/cycle is available.

Validation to run for this pass:

- `npm run test -- src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/components/billing/PlanCard.test.tsx src/pages/checkout-page.helpers.test.ts src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts`
- `npm --prefix backend run security:secrets`

Blockers outside this pass:


## 2026-07-15 Frontend/Product QA Developers Pass

Scope: frontend audit for Starter onboarding, checkout, API Keys/Webhooks,
Sofia floating UI, WhatsApp providers and dead buttons. No backend, Auth,
Billing rules, provider envs or production configuration was changed.

Findings:

- Starter onboarding and checkout are already self-service: Register links to
  `/checkout?plan=starter&cycle=monthly`, and Checkout calls
  `createStarterSignup` instead of a sales handoff.
- API Keys and Webhooks already have real REST contracts through
  `/api/developer/api-keys` and `/api/developer/webhooks`, including create,
  update, toggle, rotate/delete and webhook test actions.
- Bug found: `/developers` still showed `Conectores backend pendentes` for the
  whole area in REST mode, even though API Keys and Webhooks are integrated.
- Tester, manual event dispatch and global developer settings remain correctly
  blocked in REST mode because the frontend service still requires an audited
  backend contract for those actions.
- Sofia floating UI opens its panel and did not expose a dead CTA in the scoped
  component audit. WhatsApp provider dev connection save remains blocked in API
  mode until a credential persistence contract exists; QR/status flows stay on
  real backend contracts.

Correction:

- `/developers` now states that API Keys and Webhooks are backend-connected via
  `/api/developer`, while explicitly naming the still-blocked tester/events and
  settings contracts. No disabled control was enabled without a real contract.
- Added a regression test so the Developers page does not label API
  Keys/Webhooks as pending while REST contracts exist.

Validation:

- `npm run test -- src/pages/DevelopersPage.test.tsx`: OK, 1 file / 1 test
  passed.
- `npm run test -- src/pages/DevelopersPage.test.tsx --runInBand`: not
  applicable; this Vitest version rejects the Jest-only `--runInBand` option.

Remaining blockers:

- Authenticated visual proof for `/developers` still needs a tenant session or
  controlled authenticated E2E fixture; this pass did not bypass RBAC.
- Tester, manual event dispatch and developer settings need official backend
  contracts before frontend controls can be safely enabled in REST mode.

Additional validation for 2026-07-15 Frontend/Product QA Developers Pass:

- `npm run test -- src/pages/DevelopersPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/components/billing/PlanCard.test.tsx`: OK, 4 files / 11 tests passed.
- `npm run typecheck`: OK.

## 2026-07-15 Frontend/Product QA Settings Integrations Pass

Scope: frontend/Product QA for API Keys/Webhooks integrations, Starter checkout,
protected Settings and developer UX. No backend, Auth/Billing rules, provider
envs, production config or database data was changed.

Findings:

- `/settings` still rendered API Keys and Webhooks as disabled local-only
  controls in REST mode, with copy saying the backend contract was pending.
- Real backend contracts already exist and are consumed by `/developers` through
  `/api/developer/api-keys` and `/api/developer/webhooks`; leaving disabled
  Settings CTAs created a dead-end UX despite an available integration path.
- Public Starter onboarding remains correct: `/auth/register` links Starter to
  `/checkout?plan=starter&cycle=monthly`, and the checkout page renders the
  free Starter signup form without a sales handoff.

Correction:

- Settings API Keys now shows an active `Gerenciar API Keys` link to
  `/developers` in REST mode instead of a disabled `Nova chave` action.
- Settings Webhooks now shows an active `Gerenciar webhooks` link to
  `/developers` in REST mode instead of a disabled `Novo webhook` action.
- Local/dev Settings store behavior remains unchanged when `USE_REST_API=false`.
- Added focused regression coverage for the Settings API Keys/Webhooks backend
  mode routing.

Validation:

- `npm run test -- src/components/settings/ApiKeysWebhooksSection.test.tsx src/pages/DevelopersPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/pages/CheckoutPage.test.tsx src/components/billing/PlanCard.test.tsx`: OK, 5 files / 13 tests passed.
- `npm run typecheck`: OK.
- `npm run lint`: OK.
- Browser plugin rendered `http://127.0.0.1:5173/auth/register`: Starter link
  was present, no sales handoff copy was present, and paid plans failed closed
  while local API checkout metadata was unavailable.
- Browser plugin interaction clicked Starter and reached
  `/checkout?plan=starter&cycle=monthly`, rendering `Crie seu Starter gratis`
  / `Criar Starter gratis` without sales handoff copy.
- Browser plugin rendered `http://127.0.0.1:5173/settings`: unauthenticated
  access redirected to `/auth/login?redirect=%2Fsettings`, preserving RBAC.

Remaining blockers:

- Authenticated visual proof of the Settings API Keys/Webhooks handoff requires
  a tenant session or controlled authenticated E2E fixture; this pass did not
  bypass RBAC.
- `/settings` still delegates REST API key/webhook management to `/developers`
  rather than duplicating CRUD inside Settings. This is intentional until there
  is a product decision to expose the same controls in both surfaces.

## 2026-07-15 Frontend/UX Sofia Widget and Integration Surfaces Pass

Scope: Sofia floating widget, integration detail UX, document storage warning
state and focused frontend tests. No backend, Billing, Auth, n8n, Woovi,
Stripe, provider env, runtime secret or infra code was changed.

Findings:

- Sofia floating helper still had multiple fixed surfaces in the bottom-right
  corner and no drag behavior, which could cover panel CTAs on dense screens.
- `/settings/integrations/api_keys` and `/settings/integrations/webhooks` still
  behaved like generic blocked connectors, even though the real backend-backed
  surface exists at `/developers`.
- Integration advanced key placeholders used live-looking examples such as
  `sk_live_...`, which is not ideal for a production UX that must not expose or
  encourage real secrets in the browser.
- Documents showed `Storage documental pendente` but the alert itself was not
  actionable, even though metadata/reference creation is supported.

Corrections:

- Sofia launcher is now compact, draggable, viewport-clamped and does not open
  the panel after a drag gesture. The contextual banner auto-collapses quickly,
  is dismissible and no longer leaves a second persistent pill on the screen.
- Sofia panel uses viewport-constrained width/height and keeps pointer events
  scoped to the launcher/panel instead of blocking the surrounding app.
- Integration detail pages for API Keys and Webhooks now route to
  `/developers` in REST mode, where real API key/webhook contracts are already
  consumed.
- Advanced integration key placeholders are masked by provider family and the
  field remains password/autocomplete-off.
- Documents storage warning now offers `Cadastrar referencia`, opening the
  supported metadata reference form while keeping real download/share actions
  blocked.

Validation:

- `npm run test -- src/components/sofia/SofiaFloatingButton.test.tsx src/pages/settings/IntegrationDetailPage.test.tsx src/components/integrations/AdvancedApiKeyPanel.test.tsx src/pages/DocumentsPage.test.tsx src/components/settings/ApiKeysWebhooksSection.test.tsx`: OK, 5 files / 11 tests passed.
- `npm run typecheck`: OK.
- `npm run lint`: OK.

Screenshot note:

- Authenticated visual screenshot of the Sofia widget inside the real app shell
  still requires a tenant session or authenticated E2E fixture. This pass did
  not bypass RBAC or create mock auth state.

Remaining blockers:

- Product decision still needed if Settings should duplicate full API
  Keys/Webhooks CRUD instead of delegating to `/developers`.
- Real storage upload/download/share remains blocked until a public
  tenant-aware storage contract with signed URLs, RBAC and audit is exposed.

## 2026-08-03 Production cut `e8bdd193` and final gate revalidation

Scope: promotion of the CI-approved API/frontend cut, hardened runtime checks,
database-role/RLS verification, public/static go-live checks and operational
evidence. No provider credential was read, printed, rotated or falsely
attested, and no paid or customer-origin provider event was simulated.

Proven current state:

- GitHub Actions run `30779386014` completed successfully for commit
  `e8bdd19330bc3cf93446881297df96f24c361d61`, including frontend, backend,
  PostgreSQL tenant integration, CodeQL, both container scans and SBOM.
- Coolify deployment `4a330b89-5bf5-4f1d-9faa-8a9e9e15a458` finished for the
  exact commit. API and frontend containers both run the exact image tag;
  the API restart count was zero after promotion.
- Public health/live/ready/version and the public status page returned HTTP
  200. `/api/version` identified the exact production build.
- Hardened-container `production-check` passed using compiled Node entrypoints;
  migration validation passed with 117 applied, 0 pending.
- PID 1 exposes the runtime and scheduler database URLs but not the migration
  URL. Runtime role `dz23_app` and scheduler role `dz23_scheduler` are neither
  superuser nor `BYPASSRLS`.
- `workspace_records` and `workspace_activity_events` have RLS and forced RLS
  enabled. An unscoped runtime read returned zero rows and the scheduler's
  direct table read failed with PostgreSQL code `42501`.
- `npm run ops:evidence` passed every collected gate: exact public build,
  service/container probes, runtime diagnostics, sanitized logs, backup
  checksums and the isolated restore attestation for database, MinIO, Qdrant,
  Ollama, n8n and Coolify. The sampled 984 production log lines contained zero
  credential-like lines and zero current errors.
- `npm run go-live:preflight` passed version, seven safe public checks, TLS for
  the three public domains, 21 HTTP/CORS checks, versioned secret scan, example
  env validation, migration validation and the non-secret operator rotation
  plan.

Fail-closed final gate:

- `npm run go-live:validate` correctly refused final certification because a
  secure authenticated smoke credential, real provider-side secret-rotation
  attestation, exact paid Woovi checkout evidence, exact provider-origin
  WhatsApp/Sofia message evidence and the approved Enterprise checkout mode are
  not present in the operator shell.
- Runtime diagnostics additionally report the legacy default Evolution
  fallback instance as closed. Tenant-managed Evolution instances are separate
  and still require a fresh selected-tenant provider cycle.
- Production checkout reports Enterprise as manual/unconfigured until an
  approved Enterprise monthly or yearly amount is configured. No price was
  invented during this pass.

Certification status: **not yet A++++**. The deployed cut is operationally
healthy, but the certificate remains withheld until the private authenticated
smoke, real secret rotations/revocations, one provider-origin paid Woovi cycle,
one provider-origin WhatsApp/Sofia cycle and the explicit Enterprise checkout
policy all pass with sanitized evidence tied to their exact identifiers.

## 2026-08-03 Authenticated browser smoke and RBAC bootstrap correction

Scope: read-only authenticated production smoke using the user's existing
browser session. No form was submitted, no provider was connected, no message
was sent and no business record was created or deleted.

Authenticated evidence:

- Dashboard loaded the real workspace and operational counters without console
  errors or warnings.
- Admin Master loaded for the authenticated platform owner with consolidated
  platform metrics. The direct administrative route was protected and resolved
  the authoritative role before rendering its content.
- Integrator reported 57 available integrations, five managed services, three
  coming-soon entries and one connected integration for this workspace.
- The selected Inbox conversation opened at the end of its message history;
  DOM scroll evidence reported `distanceFromBottom = 0` for the message panel.
- Browser console collection across the inspected routes returned zero error
  and warning entries.

Defect reproduced and corrected:

- During the first navigation to Configurations, `PermissionGuard` rendered
  `Acesso negado` while the authoritative auth refresh was still loading, then
  replaced it with the permitted platform-owner screen. This was a false RBAC
  denial and caused a visible identity/permission flash.
- `PermissionGuard` now renders a neutral permission-loading status until auth
  bootstrap completes. It only decides allow/deny from the hydrated user.
- Focused regression coverage verifies loading, allowed and denied states.
- Validation: 3 focused tests passed; full frontend typecheck and lint passed;
  GitHub Actions run `30803188675` passed all jobs, including backend, frontend,
  PostgreSQL tenant integration, CodeQL, both container scans and SBOM.
- Production frontend image
  `74495d6fd4a333fb1e94b492427fad0ff54b0306` was running with the API remaining
  on the previously certified backend image `e8bdd19330bc3cf93446881297df96f24c361d61`.
- Post-deploy browser revalidation showed no transient or settled access-denied
  state, followed by the authorized Configurations page.

This closes the authenticated UI/RBAC smoke for this cut. It does not replace
the still-required provider-origin Woovi and WhatsApp cycles, provider-side
secret rotation/revocation or the Enterprise checkout price/mode decision.

## 2026-08-03 API version gate correction after frontend-only commits

Scope: public/static go-live verification only. No production service,
provider, credential, database record or tenant state was changed.

Defect and correction:

- `smoke:version` compared the deployed API build with the repository `HEAD`.
  Its existing non-API-ahead policy allowed documentation, tests and scripts,
  but omitted frontend runtime paths. A deployed frontend-only RBAC correction
  therefore caused a false API build mismatch even though the backend remained
  correctly deployed at `e8bdd19330bc`.
- The allowlist now recognizes `src/`, `public/` and `index.html` as non-API
  runtime paths. Backend source, backend runtime configuration and unknown
  paths remain strict; `API_STRICT_BUILD_MATCH=true` still disables the
  exception entirely.
- Focused script regression: 1 file / 26 tests passed.
- `node --check scripts/public-version-smoke.mjs`: passed.
- Full lint: passed with zero warnings.
- `npm run smoke:version`: passed and explicitly reported the deployed API
  build, repository head and three accepted non-API files ahead.
- `npm run go-live:preflight`: passed. Public safe API checks were 7/7, public
  HTTP/CORS checks were 21/21, TLS passed for all three domains, 117 migration
  files validated, environment examples validated and no versioned secrets
  were detected.

Certification remains withheld. This correction makes the build gate accurate;
it does not satisfy provider-side rotation/revocation, the approved Enterprise
checkout policy, a real paid Woovi provider-origin cycle or a real external
WhatsApp/Sofia provider-origin cycle.

## 2026-08-03 Admin integration verification truthfulness

Scope: Admin Master integration verification and secret-rotation guidance. No
secret value, provider configuration or production credential was changed.

Defects corrected:

- The generic integration `Testar` action could return `ok=true` after proving
  only configuration presence and network reachability while explicitly
  reporting `credentialVerified=false`. The contract now returns `ok=false`
  until an authenticated provider-specific check exists, and separately reports
  `connectivityVerified`.
- The UI now labels the action `Verificar conexão` and warns that the credential
  was not authenticated instead of presenting a successful provider test.
- The `Rotacionar` action always returned `rotationStarted=false` because third-
  party keys must first be created and later revoked at their provider. The UI
  now calls this `Ver instruções` and opens a guided dialog containing the
  sanitized provider location, required restart, validation procedure and only
  presence/absence metadata for the affected environment keys.
- Duplicate rotation controls were removed from integration cards that already
  expose the guided action beside their masked secret metadata.
- The development repository no longer returns a fabricated successful secret
  rotation.

Validation:

- Backend Admin Master route tests: 1 file / 9 tests passed.
- Frontend Admin Master tests: 1 file / 7 tests passed, including the guided
  rotation dialog and absence of misleading `Testar`/`Rotacionar` labels.
- Full frontend typecheck: passed.
- Full lint: passed with zero warnings.

Provider-side rotation remains an external operational gate: an administrator
must create the replacement at the provider, update the protected runtime
store, restart the named services, execute the provider-specific validation and
revoke the old value before recording an attestation.

## 2026-08-03 CI OTP same-millisecond stabilization

The first CI execution for the Admin verification correction passed frontend,
PostgreSQL integration, CodeQL, SBOM and both container scans, but the backend
suite reported one failure out of 1,893 tests. The failing account-flow test
created a public OTP challenge and immediately injected its deterministic test
OTP. Both records could share the same millisecond timestamp, leaving the
latest-record sort tied and occasionally verifying the random challenge.

`seedOtpForTest` now revokes the current pending challenge for the exact
email/purpose scope before inserting the deterministic test challenge. This
change is isolated to the explicit test helper and does not weaken production
OTP verification, attempt limits, consumption or replay rejection.

Validation after correction:

- `account-flows-backend.test.ts` passed three consecutive runs: 11/11 each,
  33 successful tests total.
- Backend typecheck passed.

## 2026-08-03 Production go-live gate runtime portability

The deployed API image is intentionally minimal and contains Node.js but not
the npm CLI. The backend `go-live:validate` orchestrator still spawned its
three subgates through `npm run`, so the production-only validation stopped at
`spawn npm ENOENT` before it could report the real migration and rotation
state.

The orchestrator now launches the compiled production-readiness, migration
status and secret-rotation scripts with the current Node executable and
absolute module paths derived from `import.meta.url`. This keeps the gate
independent of package-manager binaries and aligned with the runtime image.

Validation:

- backend typecheck: passed;
- backend production build: passed;
- script regression suite: 1 file / 27 tests passed;
- direct compiled execution reached the production-readiness subgate and
  failed closed on the expected missing local environment instead of failing
  to spawn npm.

Production deployment and runtime proof:

- commit `900ab429535345bd626286764877d56b042cb371` was built and deployed by
  Coolify;
- the active API container uses the exact `900ab429` image, is running with
  zero restarts and `/api/version` reports the same build;
- `go-live:validate` now completes production readiness with `ok=true`, then
  reports 117 applied migrations, 117 total and zero pending before reaching
  the rotation gate;
- provider rotation remains unproved: the active runtime reports 12 required
  scopes and zero attested scopes. No attestation was created automatically
  because provider-side replacement and old-key revocation cannot be inferred
  from configuration presence.
