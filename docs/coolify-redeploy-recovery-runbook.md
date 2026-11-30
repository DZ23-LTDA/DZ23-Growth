# Coolify Redeploy Recovery Runbook

Use this runbook when Coolify reports a completed rolling deployment, but the
public API is unavailable or the expected API container is missing. This is a
recovery path for the Coolify-managed compose project only; it must not be used
to change environment variables, run migrations, or bypass an active deployment.

## Preconditions

- Confirm no Coolify deployment is still running for the API application.
- Confirm the target API build SHA from the deployment record.
- Do not print `.env` files, container environment, or provider secrets.
- Do not run migration apply commands. Use status checks only.

## Read-only status checks

```powershell
ssh dz23-prod "sudo -n docker ps -a --filter name=ilpq1qfz496ec30yng1eg14g --filter name=lplf1bpjzgj7rb5ksyp6c1p3 --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}'"

ssh dz23-prod "sudo -n docker inspect --format '{{.Name}} image={{.Config.Image}} status={{.State.Status}} running={{.State.Running}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} exit={{.State.ExitCode}} started={{.State.StartedAt}} finished={{.State.FinishedAt}}' ilpq1qfz496ec30yng1eg14g-190036473153 lplf1bpjzgj7rb5ksyp6c1p3-190036655896"

ssh dz23-prod "sudo -n docker compose --project-directory /data/coolify/applications/ilpq1qfz496ec30yng1eg14g -f /data/coolify/applications/ilpq1qfz496ec30yng1eg14g/docker-compose.yaml ps"
```

If the API container is running with the expected image tag, prefer validation
over recovery.

## Manual recovery

Run this only after confirming the API container is missing or exited and no
Coolify deployment is still active:

```powershell
ssh dz23-prod "sudo -n docker compose --project-directory /data/coolify/applications/ilpq1qfz496ec30yng1eg14g -f /data/coolify/applications/ilpq1qfz496ec30yng1eg14g/docker-compose.yaml up -d"
```

This command recreates the service from Coolify's persisted compose file and
keeps the existing application environment managed by Coolify. It must not be
combined with edits to compose, `.env`, or secrets.

## Post-recovery gates

```powershell
ssh dz23-prod "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-190036473153 node dist/scripts/production-check.js"

ssh dz23-prod "sudo -n docker exec ilpq1qfz496ec30yng1eg14g-190036473153 node dist/api/src/database/migration/status.js"

$env:API_EXPECTED_BUILD_SHA='<expected-api-build-sha>'; npm run smoke:version; Remove-Item Env:API_EXPECTED_BUILD_SHA

node -e "const base='https://api.dz23.com.br'; const paths=['/api/health','/api/live','/api/ready','/api/version','/api/billing/plans']; (async()=>{for(const p of paths){const r=await fetch(base+p,{headers:{accept:'application/json'}}); console.log(JSON.stringify({path:p,status:r.status,ok:r.ok})); if(!r.ok) process.exitCode=1;}})()"
```

Expected result:

- API and frontend containers use the target deployment SHA.
- `/api/health`, `/api/live`, `/api/ready`, `/api/version`, and
  `/api/billing/plans` return HTTP 200.
- `production:check` exits 0.
- `db:migration:status` reports `pending: 0`.

The hardened runtime image intentionally removes `npm` and `npx`. Operational
checks inside that image must execute their compiled Node entrypoints directly;
an `npm: executable file not found` result is an invalid operator command, not
evidence that the application check itself failed.

## Current incident note

For the `c33a497de0a73dc65dce4c5900b67503492790fc` deployment, the persisted
compose project was valid and the API started successfully after manual compose
recovery. The observed failure is therefore most consistent with a transient
Coolify orchestration/finalization gap or stale deployment state, not with a bad
runtime image or application startup crash. Future redeploys should be watched
until Docker shows both API and frontend containers running on the expected SHA.
