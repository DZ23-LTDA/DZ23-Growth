# Frontend Integration State Audit

This file records the current frontend integration boundary so future work does not duplicate stores, services, or provider contracts.

## Already Routed Through DataProvider Hooks

- `companies` and `users` are exposed through the same hook barrel as the other entities and are backed by `RestProvider` in API mode.
- `GET /api/companies` and `GET /api/companies/:id` now read from the canonical CompaniesService and filter by the authenticated membership scope. Generic workspace-record writes remain available only for compatibility until official settings/update contracts exist.
- `PATCH /api/companies/:id` now updates the canonical company profile (`name`, optional `slug`) through CompaniesService with RBAC and tenant/company membership scope.
- `GET /api/companies/:id/settings` and `PATCH /api/companies/:id/settings` now persist tenant-scoped company profile settings through the backend. The Settings > Empresa screen consumes this contract in API mode and keeps `useCompanyStore` only as a compatibility mirror for legacy readers.
- `GET /api/users` and `GET /api/users/:id` now read company members through MembershipService and UsersService, filtered by the authenticated company scope.
- `PATCH /api/users/:id/membership` now updates existing company membership role/status through MembershipService with tenant/company checks, write permission, self-change protection, and protected-role blocking. Settings > Equipe consumes this contract in API mode.
- `POST /api/users/invitations` now creates or reuses a pending user and invited tenant/company memberships for the authenticated company scope, returning a one-time accept link while storing only the hashed invitation token. Settings > Equipe consumes this contract in API mode instead of creating fake members.
- `GET /api/auth/invitations/:token/preview` and `POST /api/auth/invitations/:token/accept` now power the public invitation acceptance screen, activate pending users/memberships, and create/rotate credentials without exposing raw tokens, password hashes, refresh hashes, or headers.
- The floating Sofia assistant now calls the authenticated native backend contract `POST /api/sofia/chat` through `SofiaApiClient`; it no longer fabricates local replies in the browser.
- Legacy Supabase provider selection was removed from the frontend runtime. `VITE_API_MODE=api` now uses the official REST client path and `VITE_API_MODE=mock` remains the only local/dev fallback.
- Settings > Sessions now uses the official Auth API session contracts in API mode: list sessions, revoke a specific session, and revoke all other device sessions. The local auth store remains only for mock/dev behavior.
- WhatsApp Inbox now reads sanitized runtime status from `GET /api/whatsapp/status`, enables backend-backed test messages through `POST /api/whatsapp/test-message`, and presents Meta/Evolution/Sofia Native readiness without pretending that QR/local connection exists in production.

## Stores That Remain Intentionally Local Or Specialized

- `useAuthStore`: canonical frontend auth session/token store.
- `useInboxStore`, `useWhatsappStore`, `useWhatsAppProvidersStore`: operational messaging state. In API mode WhatsApp conversations and text send go through backend contracts, while provider metadata, queue, quick replies, templates, QR, and media sends are empty/disabled until official Meta/Evolution management and multimodal contracts exist.
- `useCompanyStore`: compatibility mirror for company settings and mock-mode backing data. Do not introduce new writes here when `VITE_API_MODE=api`; use the official company settings REST contract.
- `useTeamStore`: settings/team mock-mode backing data and compatibility source for local-only modules. In API mode its seed is empty so fake team members do not mask backend integration.
- UI/preference stores such as notifications, settings, theme, health-score, and monitoring remain local until their operational APIs are defined.

## Next Safe Integration Contracts

- Company profile writes now have official canonical and settings contracts. Next company work should focus on audit history and branding asset upload rather than creating another profile endpoint.
- Team invite/account lifecycle: tokenized invite creation and acceptance are implemented. E-mail delivery remains intentionally separate; the authenticated inviter receives the secure accept URL for controlled delivery until the mail provider flow is enabled.
- Inbox/WhatsApp: conversation list, message send, provider connection status, quick replies, macros, assignment, and human handoff APIs. Sofia web chat already uses the native backend contract; do not duplicate it in a WhatsApp-only client.

## Remaining Production Blockers Found In UI Copy/Actions

These are not safe to remove by renaming messages. Each one needs a real backend/provider contract or the UI must be feature-gated until the contract exists.

- Automations page can create and edit rules through the DataProvider. In API mode, manual execution now fails closed until an audited backend orchestrator contract is connected; only mock/dev mode keeps a local test log.
- Fiscal page now treats documents as operational drafts and blocks real fiscal send when no fiscal provider is configured. Production issuance still needs a provider-backed backend flow.
- Financial documents now block signed PDF, WhatsApp, and e-mail actions when no provider/backend delivery exists. Draft generation remains local.
- Finance charge delivery now fails closed when no communication/charge provider exists.
- WhatsApp management now reads sanitized backend runtime status and sends text/test messages through backend endpoints. Evolution lifecycle and Meta Cloud credential lifecycle are backend-backed: Meta compound credentials are provider-validated, encrypted per tenant/company, never returned, and bind a signed public webhook plus outbound sends to the owning phone channel. Quick replies, queue changes, Meta template mutations, and media sends remain disabled or empty in API mode until their specific contracts exist.
- The integrations catalog connects supported API-key/OAuth providers through official backend contracts with encrypted server-side credentials and audit. Providers without a registry contract remain unavailable; no browser-only connection result is treated as operational.
- Developer API keys, webhook mutations, signed event dispatch with bounded retries, and delivery logs use tenant-scoped backend contracts in API mode. One-time secrets never return after creation. The public `/v1` tester and platform-wide CORS/rate-limit/retention/maintenance policies remain fail-closed pending `F2-03`; their tabs state the reason instead of exposing local values.
- Settings session/security/billing controls no longer mutate local fake sessions, 2FA, passwords, or subscription state in API mode. Billing actions route to the real Plans/Billing flow; session and security management must use authenticated backend contracts before becoming writable.
- Segment-specific packages still import segment stores directly for compatibility, but CRUD mutations are disabled in API mode until tenant-scoped backend contracts exist for each vertical package.
- Hub de Consultas can still use public/free lookup APIs, validation helpers, cache, and history. BYO provider key configuration for IMEI, vehicle, and barcode enrichment is disabled in API mode until provider credentials are stored server-side with encryption and audit.
- POS sensitive permission confirmation no longer exposes or accepts the local demo PIN in API mode; it requires an audited backend authorization contract before production use.
- Module configuration keeps local display preferences, but simulated automatic billing controls are disabled in API mode until a real Billing/charge automation contract exists.
- Monitoring incidents and provider connections use tenant-scoped backend contracts in API mode. Uptime Kuma, Grafana, Prometheus, Datadog and custom HTTPS endpoints are validated server-side; optional API keys are encrypted and never returned, while registration, activation, deactivation, removal and denied attempts are audited. Service/queue/job metrics remain empty until a connected provider supplies real ingestion data.
- Agent configuration can use the canonical DataProvider, but local agent test-log writes are disabled in API mode until a Sofia per-agent execution contract exists.
- Password reset screens use the official public backend reset request/confirm contracts. The legacy public invite screen is disabled in API mode; team invitations must be created from the authenticated Settings > Equipe flow and accepted through the tokenized invite screen.
- Developer tester never displays a demo bearer token in API mode. API keys, webhooks, event dispatch and delivery logs are backend-backed; the `/v1` tester and platform policy editor remain explicitly blocked by `F2-03`.
- The onboarding wizard now completes through the authenticated `/api/onboarding/operational/complete` contract in API mode. Company profile, company settings, workspace preferences, completion state, and the scoped audit event are committed atomically; tenant/company come from authenticated membership, and WhatsApp remains explicitly pending until its backend connection is confirmed.
- DZ23 Sign now uses authenticated tenant/company-scoped contracts for verified documents, envelopes, participants, activation, public viewing, sequential signing or decline, cancellation, and evidence-package export. Invitation tokens are returned once and stored only as hashes; signer identity is encrypted and bound into the evidence digest; public document access uses a short-lived signed URL. API mode exposes only these contract-backed actions and explicitly avoids claiming ICP-Brasil qualified signatures. Automatic provider-backed e-mail/WhatsApp invitation dispatch, reusable templates, and advanced signing settings remain unavailable and hidden until their audited contracts exist; users can share the one-time invitation links manually through native controls.

## Guardrail

Before migrating another store, confirm that the backend/API mode already exposes the same behavior, not just a generic list endpoint. If behavior is missing, add the backend contract first or keep the local store as an explicit compatibility layer.
