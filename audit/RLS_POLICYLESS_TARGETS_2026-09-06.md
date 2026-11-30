# Policyless high-signal tables — 2026-09-06

This is a derived summary from `docs/dz23-transformation/RLS_TENANT_CLASSIFICATION_2026-09-06.md`
using the live PostgreSQL catalog snapshot captured from the production API
container on build `ca514b5bf73ce1f0300f503a0bc63a1002745885`.

The goal here is not to call every policyless table a defect. The goal is to
isolate the policyless tables that still matter for tenant/company isolation,
billing integrity, or integration safety, so they can be treated as explicit
application-protected surfaces or promoted to RLS-backed surfaces if the audit
proves a gap.

## Tenant / company core

- `companies`
- `company_memberships`
- `company_settings`
- `tenant_documents`
- `tenant_memberships`

These currently rely on application contracts and grants rather than table RLS.
They are the first place to re-check for tenant escape, cross-company access,
and membership-context mismatches.

## Billing / finance

- `billing_customers`
- `billing_events`
- `billing_onboarding_requests`
- `invoice_history`
- `payment_attempts`
- `plan_features`
- `plans`
- `subscription_audit`
- `subscription_items`
- `subscriptions`

These are not all tenant-owned business data, but they are all high-impact
because they touch plan state, payments, and entitlement boundaries.

## Integration / external access

- `external_access_grants`
- `external_identities`
- `external_sessions`
- `integration_connections`
- `integration_oauth_grants`
- `integration_oauth_states`

These remain important because they affect credential routing, provider
handshakes, and the ability to infer or execute against external systems.

## Audit next step

For each table above, verify:

1. whether the lack of table RLS is intentional and covered by an application
   contract;
2. whether the grants still fail closed for cross-tenant or cross-company
   access;
3. whether any of these tables should move to RLS or tighter grants if a real
   gap is found.

This summary does not change production state. It only narrows the next
adversarial review slice.

## Table-by-table disposition after code-and-test review

The following disposition is based on the live repository contracts, the
database migrations, and focused runtime tests (`8 files`, `69 tests`, all
passed in this review pass).

| Table | Ownership / access model | Direct SQL / trigger / function paths | RLS status | Residual risk |
|---|---|---|---|---|
| `companies` | Tenant/company core; application-protected through `CompanyPolicy`, `tenant-aware.repository`, and membership context checks | Internal repositories and bootstrap migrations only; no public SQL surface found in the app | Policyless by design for now; service-owner guarded | Medium if the app role is bypassed, but no tenant-escape gap was proven in the service path |
| `company_memberships` | Membership ledger for company access; app-authoritative | Repository methods enforce tenant/company/user scope; no public write path | Policyless by design for now; scoped in the app | Medium; safe as long as only the service role touches it |
| `tenant_memberships` | Tenant membership ledger; app-authoritative | Repository methods enforce tenant/user scope; no public write path | Policyless by design for now; scoped in the app | Medium; no exploitable bypass found |
| `company_settings` | Company-owned operational profile; application-protected | `company-settings.service` and repository filter by tenant/company; update path is guarded | Policyless by design for now; company-scoped contract | Low-to-medium; no cross-company path proven |
| `tenant_documents` | Tenant/company document ledger; scope-coupled to upload sessions and document shares | Enforced by `tenant_documents`/`document_shares`/`document_upload_sessions` triggers and scoped repositories | Policyless, but trigger-coupled and fail-closed | Low; cross-scope write attempts are rejected by trigger checks |
| `billing_customers` | Tenant/company billing ledger | Repository and service paths carry tenant/company scope | Policyless by design; service-owned | Low-to-medium; billing path is internally scoped |
| `billing_events` | Tenant/company billing audit trail | Service-owned writes only; read paths stay scoped | Policyless by design; audit ledger | Low; no cross-company read/write path proven |
| `billing_onboarding_requests` | Public/self-serve onboarding workflow state, keyed by checkout/session/token | Public onboarding and provisioning flows; unique-session/token lookups | Policyless by design; externally initiated but service-controlled | Low-to-medium; exposed by workflow design, not tenant data access |
| `invoice_history` | Tenant billing history; some rows may have companyless tenant-wide provenance | Scoped repository access; provider callbacks resolve into tenant/company context | Policyless by design; service-owned history | Low-to-medium; no tenant escape proven |
| `payment_attempts` | Tenant billing attempt ledger; some rows may be tenant-scoped only | Scoped repository access; provider callbacks and subscription flows resolve scope | Policyless by design; service-owned history | Low-to-medium |
| `plan_features` | Global entitlement catalog | Global catalog reads only; no tenant/company ownership expected | Intentionally global / catalog | Low; should remain policyless |
| `plans` | Global plan catalog | Global catalog reads only; no tenant/company ownership expected | Intentionally global / catalog | Low; should remain policyless |
| `subscription_audit` | Tenant/company subscription audit trail | Scoped repository access only | Policyless by design; audit ledger | Low-to-medium |
| `subscription_items` | Tenant/company subscription line items | Scoped repository access only | Policyless by design; service-owned | Low-to-medium |
| `subscriptions` | Tenant/company subscription state | Scoped repository access only | Policyless by design; service-owned | Low-to-medium |
| `external_access_grants` | Tenant/company external-identity grant ledger | Trigger-enforced against `external_identities` plus scoped repository access | Policyless, but trigger-coupled and fail-closed | Low; cross-tenant grant mismatch is rejected |
| `external_identities` | Tenant/company external identity registry | Trigger-guarded by scope match and used only through external-identity services | Policyless, but trigger-coupled and fail-closed | Low; no bypass proven |
| `external_sessions` | Tenant/company external session ledger | Trigger-guarded and scoped by repository/service access | Policyless, but trigger-coupled and fail-closed | Low |
| `integration_connections` | Tenant/company integration credential registry | Service methods, webhook path resolution, and trigger `enforce_integration_tenant_company_scope()` | Policyless, but trigger-coupled and service-owned | Low-to-medium; public webhook paths are still runtime-authenticated by connectionId + credential material |
| `integration_oauth_states` | Tenant/company OAuth handshake state | Trigger-guarded; consumed only by integration OAuth flow | Policyless, but trigger-coupled and service-owned | Low |
| `integration_oauth_grants` | Tenant/company OAuth grant ledger | Trigger-guarded; consumed only by integration OAuth flow | Policyless, but trigger-coupled and service-owned | Low |

## Review conclusion

No live tenant-escape or privilege-escalation defect was proven in the
policyless-table slice reviewed in this pass. The tables above are a mix of:

- intentionally global catalog rows (`plans`, `plan_features`);
- service-owned ledgers and onboarding state that rely on application contracts
  plus scoped repositories;
- scope-coupled ledgers with trigger enforcement (`tenant_documents`,
  `external_*`, `integration_*`).

The remaining risk is architectural, not an active bypass in the reviewed
paths: if the application role were to gain broader direct SQL access than the
current contracts assume, these tables would deserve a follow-up RLS/grants
hardening wave. That risk was not proven in this review, so no production
change was made here.
