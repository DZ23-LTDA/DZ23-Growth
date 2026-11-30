# Security Diff Review — Sofia governance matrix

Date: 2026-09-06

## Scope

Reviewed the Sofia realtime governance changes in:

- `backend/api/src/ai/sofia/realtime/sofia-realtime-sideband.ts`
- `backend/api/src/plugins/public-sofia.ts`
- `backend/tests/sofia-realtime-sideband.test.ts`

## Result

No reportable security finding.

## Reviewed surfaces

- Realtime session bootstrapping now carries the authenticated `role` and
  `businessUnitIds` into the Sofia sideband.
- The new governance matrix is read-only and returns the same authorized scope
  already present in the session.
- `create_task` accepts an optional `businessUnitId` only when it belongs to
  the authenticated session scope; out-of-scope units are rejected.
- Existing Sofia enterprise flows, multimodal behavior, and tenant/company
  isolation were not widened by this change.

## Notes

The test suite exercised the governance matrix and the Business Unit rejection
path without sending outbound messages or performing critical external actions.
