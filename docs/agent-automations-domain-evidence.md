# Agent Evidence - Automations Domain

> Documento histórico; o produto atual não inclui Woovi/OpenPix nem n8n (ver `PLANO-MESTRE.md`).

Status date: 2026-07-15

Agent: `AUTOMACOES-DOMINIO`

Scope: make the automation layer backend-mediated and productized without
calling, editing, exporting or deleting anything from the real n8n runtime.
This pass did not change Auth, Billing, Woovi, WhatsApp, Sofia pipeline or
global frontend behavior.

## Executive Result

DZ23 now has a small first-class backend automation domain on top of the
existing tenant-aware `workspace_records` persistence:

- template catalog: `GET /api/automation/templates`
- versioned tenant rules: `GET/POST/PATCH /api/automation/rules`
- diagnostic execution contract: `POST /api/automation/rules/:id/test`
- run ledger: `GET /api/automation/runs`
- audit ledger: persisted as `automation_audit_event` records

The implementation intentionally does not execute n8n. n8n is represented only
as a backend-mediated `n8n_reference` executor for future classified workflows.
Testing such a rule records a skipped diagnostic run with
`N8N_WORKFLOW_CLASSIFICATION_REQUIRED`.

## Audit Findings

| Area | Finding | Result |
| --- | --- | --- |
| Existing frontend | `/automations` exists, but still uses generic `DataProvider.automations` CRUD. | Left unchanged to avoid broad frontend scope. |
| Existing storage | `workspace_records` already supports tenant/company scoped `automations`. | Reused as persistence for rules, runs and audit events. |
| Backend routes | No first-class automation API existed before this pass. | Added `/api/automation/*` routes. |

## Backend Contract

Routes added:

```text
GET    /api/automation/templates
GET    /api/automation/rules
POST   /api/automation/rules
PATCH  /api/automation/rules/:id
POST   /api/automation/rules/:id/test
GET    /api/automation/runs
```

Security model:

- all routes resolve tenant/company through existing membership context;
- reads require `workspace:data:read`;
- writes/tests require `workspace:data:write`;
- write routes use existing per-route rate limit config;
- body schemas are strict Zod schemas;
- persisted automation data is passed through existing
  `sanitizeWorkspaceRecordData`, blocking secret-like field names recursively.

## Domain Model

Versioned templates:

- `crm-lead-whatsapp-follow-up`
- `support-human-handoff-alert`

Record types stored under resource `automations`:

- `automation_rule`
- `automation_run`
- `automation_audit_event`

Run behavior in this pass:

- native backend templates: diagnostic-only validation, no side effects;
- no workflow id or credential value is exposed to tenant users;
- credential data is limited to display-name metadata in template code.

## Files Changed

- `backend/api/src/automations/*`
- `backend/api/src/routes/automations/*`
- `backend/api/src/plugins/public-automations.ts`
- `backend/api/src/app.ts`
- `backend/tests/automations-domain.test.ts`
- `docs/agent-automations-domain-evidence.md`
- `docs/FINALIZATION-TRACKER.md`

## Validation

Executed:

```bash
npm --prefix backend run typecheck
npm --prefix backend run test -- tests/automations-domain.test.ts -- --maxWorkers=1
npm run security:secrets
```

Results:

- backend typecheck: OK
- focused automation tests: OK, 1 file / 4 tests
- versioned secret scan: OK, no versioned secrets detected

## Risks And Remaining Work

| Risk | Impact | Next action |
| --- | --- | --- |
| Frontend still uses generic CRUD | Users do not yet get guided builder UX. | Add a scoped frontend client/page pass after backend contract settles. |
| No dedicated automation tables yet | `workspace_records` is adequate for the small base, but high-volume runs need dedicated tables/indexes. | Add migrations when execution volume and retention policy are approved. |
| License/plan quotas not enforced in this module yet | Automation creation is permission-gated but not quota-gated. | Wire `automations.core` and future run limits after billing quota contract is finalized. |

## No-Secret Evidence

This document includes only file paths, endpoint names, statuses and sanitized
architecture notes. No token, secret, credential value, raw webhook payload,
customer data or n8n runtime export was accessed or recorded.
