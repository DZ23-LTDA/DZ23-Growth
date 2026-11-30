# Security Diff Scan — calendar unit scope

## Scope and result

Diff from `180622a4` across the three changed backend source files. The threat
model covered same-company ID guessing, forged unit assignment, cross-unit
availability inference, incomplete Route Policy and legacy no-unit events.

- Outcome: completed.
- Diff coverage: complete.
- Reportable findings: 0.
- Validation: source review plus adversarial CRUD, conflict and policy tests.
- TAC: unavailable; review completed sequentially.

The formal `scan-manifest.json`, `findings.json`, `coverage.json` and derived
report were sealed successfully by `finalize_scan_contract.py`. The temporary,
hash-verified `tomli` compatibility path documented in the task checkpoint was
reused; no repository, lockfile or production dependency changed.

## Controls verified

- All seven calendar method/path entries carry an explicit permission policy.
- Create/read/update/delete validate effective active unit membership.
- Unit assignment is immutable through generic update.
- Legacy events without `businessUnitId` remain company-wide.
- List and professional-conflict lookup share the canonical SQL unit filter.
