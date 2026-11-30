# Sofia production proof — 2026-09-06

Commit chain:

- Functional change: `3cef1578` (`feat: expose Sofia governance matrix and BU scope`)
- Evidence/docs reconciliation: `047f42b2`

Coolify rollout:

- API application UUID: `ilpq1qfz496ec30yng1eg14g`
- Deployment UUID: `nsob47wx5hijvcrw2nutfccq`
- New API container: `ilpq1qfz496ec30yng1eg14g-154114351463`
- New API image: `ilpq1qfz496ec30yng1eg14g:047f42b2c0b611fe71404207ec7c965969b3f19b`
- Deployment result: `finished`
- Rollback preserved: previous API container remained healthy until drain

Runtime verification:

- `node dist/scripts/production-check.js` inside the new API container: `ok=true`
- `node dist/api/src/database/migration/status.js` inside the new API container:
  `pending=0`, `applied=180`, `total=180`
- Public probes:
  - `GET /api/version` → `200`
  - `GET /api/health` → `200`
  - `GET /api/live` → `200`
  - `GET /api/ready` → `200`
- Anonymous Sofia smoke:
  - `POST /api/sofia/realtime/calls` → `401 AUTH_REQUIRED`
  - No real message sent
  - No provider call executed

Scope proven:

- The Sofia realtime sideband exposes the real governance matrix.
- Tool access remains role-aware and Business Unit-aware.
- Read-only anonymous access is denied by default.
- No critical action was executed during production verification.
