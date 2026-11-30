# Coolify Staging Deploy Runbook

This runbook describes a controlled staging-style deployment of the DZ23 API on Coolify.
It is operational documentation only: do not access the server, deploy, run real migrations or print secrets from this document.

## Goal

- Deploy the DZ23 API manually and safely through Coolify.
- Validate runtime health before exposing the API to real traffic.
- Keep rollback simple and preserve data.
- Avoid secret leakage in logs, docs, tickets and terminal output.

## Prerequisites

- `api.dz23.com.br` DNS points to the Coolify/Traefik host.
- Coolify is already installed and healthy.
- The API repository is connected to the Coolify project.
- Production Dockerfile is validated.
- Postgres is available for the API.
- Redis is available for the API.
- MinIO is available internally at the Docker/internal endpoint.
- Qdrant is available internally at the Docker/internal endpoint.
- The correct Docker network is selected for API to reach Postgres, Redis, MinIO and Qdrant.
- Production environment variables are configured in Coolify, not in repository files.
- Production secrets are supplied through an approved secret manager or an equivalent audited Coolify secret mechanism; the environment editor must not be the sole uncontrolled copy of credentials.
- `npm run production:check` passes before the deployment window.
- No destructive migration is planned for this staging rollout.

## Coolify Env And Secrets Checklist

Configure these in Coolify's environment/secrets UI. Never paste secret values into docs, commits, issues or chat.

### Core

- `NODE_ENV=production`
- `PORT=3333`
- `HOST=0.0.0.0`
- `SERVICE_NAME=dz23-backend`
- `SERVICE_VERSION`
- `BUILD_SHA=$SOURCE_COMMIT`
- `LOG_LEVEL=info`

Coolify exposes `SOURCE_COMMIT` for Git-based deploys. Map it into runtime as
`BUILD_SHA=$SOURCE_COMMIT` so `/api/version`, `/api/health` and
`npm run production:check` can prove the exact deployed commit. Do not use
manual labels such as `coolify-staging-dry-run`, `local` or `test-build`.

### Public URLs

- `API_PUBLIC_URL=https://api.dz23.com.br`
- `APP_PUBLIC_URL=https://app.dz23.com.br`
- `AUTH_PUBLIC_URL=https://auth.dz23.com.br`
- `CORS_ORIGIN=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br,https://id-preview--1d487777-f455-4d97-b056-e2cd70cc8671.lovable.app,http://localhost:8080,http://localhost:5173`

### Internal URLs

- `API_INTERNAL_URL`
- `STORAGE_INTERNAL_URL`
- `MINIO_INTERNAL_ENDPOINT`
- `QDRANT_INTERNAL_URL`
- `EVOLUTION_INTERNAL_URL`

### Database And Redis

- `DATABASE_URL`
- `DATABASE_POOL_MAX`
- `DATABASE_POOL_MIN`
- `DATABASE_IDLE_TIMEOUT`
- `DATABASE_CONNECTION_TIMEOUT`
- `DATABASE_STATEMENT_TIMEOUT`
- `DATABASE_SSL`
- `DATABASE_RETRY_ATTEMPTS`
- `DATABASE_RETRY_BACKOFF`
- `REDIS_URL`
- `REDIS_TLS`
- `REDIS_CONNECTION_TIMEOUT`
- `REDIS_COMMAND_TIMEOUT`
- `REDIS_RETRY_ATTEMPTS`
- `REDIS_RETRY_BACKOFF`
- `REDIS_KEY_PREFIX`

### JWT And Internal Service Auth

- `JWT_SECRET`
- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `JWT_ALLOWED_ALGORITHMS=HS256`
- `JWT_CLOCK_TOLERANCE_SECONDS`
- `INTERNAL_SERVICE_TOKEN`
- `INTERNAL_SERVICE_NAME`
- `INTERNAL_SERVICE_ALLOWED_NAMES`
- `INTERNAL_ROUTES_ENABLED=false` for production unless the approved internal Sofia routes are enabled.
- If the internal Sofia routes are enabled, configure `production` in `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS` plus explicit Docker-network allowlist in `INTERNAL_ROUTES_ALLOWED_IPS` or `INTERNAL_ROUTES_ALLOWED_CIDRS`.

### MinIO

- `STORAGE_PROVIDER=minio`
- `MINIO_ENDPOINT`
- `MINIO_INTERNAL_ENDPOINT`
- `MINIO_BUCKET_DZ23_STORAGE=dz23-storage`
- `MINIO_ACCESS_KEY`
- `MINIO_SECRET_KEY`
- `MINIO_REGION`
- `MINIO_USE_SSL`
- `STORAGE_SIGNED_URL_TTL_SECONDS`

### Qdrant

- `QDRANT_URL`
- `QDRANT_INTERNAL_URL`
- `QDRANT_API_KEY` if Qdrant auth is enabled
- `QDRANT_COLLECTION_PREFIX`
- `QDRANT_VECTOR_SIZE`
- `QDRANT_DISTANCE`
- `QDRANT_TIMEOUT_MS`
- `QDRANT_RETRY_ATTEMPTS`
- `QDRANT_RETRY_BACKOFF_MS`
- `AI_MEMORY_ENABLED`
- `AI_MEMORY_DEFAULT_TOP_K`
- `AI_MEMORY_SCORE_THRESHOLD`

### Billing / Payment Providers

Billing is enabled for DZ23. Configure payment-provider values in Coolify only
and never print them in reports. Provider secrets must be rotated if they were
exposed outside the secret manager.

- `BILLING_ENABLED=true`
- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_CONNECT_WEBHOOK_SECRET`
- `STRIPE_PRODUCT_STARTER`
- `STRIPE_PRICE_STARTER_MONTHLY`
- `STRIPE_PRICE_STARTER_SIX_MONTH`
- `STRIPE_PRICE_STARTER_YEARLY`
- `STRIPE_PRODUCT_PROFESSIONAL`
- `STRIPE_PRICE_PROFESSIONAL_MONTHLY`
- `STRIPE_PRICE_PROFESSIONAL_SIX_MONTH`
- `STRIPE_PRICE_PROFESSIONAL_YEARLY`
- `STRIPE_PRODUCT_BUSINESS`
- `STRIPE_PRICE_BUSINESS_MONTHLY`
- `STRIPE_PRICE_BUSINESS_SIX_MONTH`
- `STRIPE_PRICE_BUSINESS_YEARLY`
- `STRIPE_PRODUCT_ENTERPRISE`
- `STRIPE_PRICE_ENTERPRISE_MONTHLY`
- `STRIPE_PRICE_ENTERPRISE_SIX_MONTH`
- `STRIPE_PRICE_ENTERPRISE_YEARLY`

Starter and Enterprise may stay without paid checkout when they are free or
custom plans. Professional and Business paid checkout require valid Stripe Price IDs.

### Future Placeholders

These are not required for the current deploy unless their modules are enabled:

- `VAPID_PUBLIC_KEY`
- `VAPID_PRIVATE_KEY`

## Pre-Deploy Checklist

- Confirm no secrets are committed: `npm run security:secrets`.
- Confirm env examples still validate: `npm run env:validate:examples`.
- Confirm migrations are structurally valid: `npm run db:migration:validate`.
- Confirm production image static checks pass after build: `npm run check:production-image`.
- Confirm production check passes: `npm run production:check`.
- Confirm Dockerfile builds in CI or locally before the deployment window.
- Confirm a database backup exists before any migration is run.
- Confirm the target Coolify application uses the expected branch/image.
- Confirm the target commit is the reviewed SHA, not merely the current remote `main`; the local audit work may be ahead of the remote branch until its PR is reviewed and merged.
- Confirm non-Sofia internal routes stay disabled in production.
- Confirm Sofia internal routes are blocked from the public URL and reachable only from the internal Docker/Coolify network with service auth.

## Coolify Deployment Steps

1. Open the API application in Coolify.
2. Confirm domain `api.dz23.com.br` and HTTPS routing.
3. Confirm the API is attached to the correct Docker network.
4. Confirm there are no unreviewed pending configuration changes; do not save a pre-existing draft blindly.
5. Confirm the approved secret manager or audited secret store is available and that no secret values are copied into tickets, chat or shell history.
6. Configure all env variables in Coolify.
7. Trigger build/deploy from Coolify only after recording the current SHA and rollback target.
8. Inspect logs for startup success without copying secret values.
9. Run post-deploy commands from the container/shell only during the approved window.

## Post-Deploy Commands

Run in this order from the deployed API runtime:

```bash
node dist/scripts/production-check.js
node dist/api/src/database/migration/validate.js
node dist/api/src/database/migration/runner.js
node dist/scripts/platform-owner-create.js
node dist/scripts/platform-owner-verify.js
```

The production image deliberately removes `npm` and `npx` after installing
runtime dependencies. Use the compiled entrypoints above inside the container;
the equivalent `npm run ...` commands remain appropriate in a source checkout.

Running `npm run production:check` from a workstation without the production
environment is not a release pass: missing-variable output only proves that the
local environment is incomplete. The authoritative pass must come from the
deployed runtime/container, with values kept out of logs.

Rules:

- `db:migration:run` requires an available backup and human approval.
- Do not run destructive migrations in this staging rollout.
- Do not print platform owner password or hashes.
- If `platform:owner:create` is already provisioned, it should behave idempotently.

## HTTP Validation Checklist

From a trusted operator machine:

```bash
curl -fsS https://api.dz23.com.br/api/health
curl -fsS https://api.dz23.com.br/api/live
curl -fsS https://api.dz23.com.br/api/ready
curl -fsS https://api.dz23.com.br/api/version
```

Then validate login through the controlled smoke script when credentials are intentionally provided in the shell environment:

```bash
API_BASE_URL=https://api.dz23.com.br npm run production:smoke
```

Full public-domain smoke test:

```bash
API_BASE_URL=https://api.dz23.com.br SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br npm run production:smoke
```

## DZ23 cutover específico — Connect e catálogo semestral

### Artefatos a promover

- Core: `fe79396` — ingress assinado `POST /api/webhooks/stripe/connect`.
- Core: `837de3d` — ciclo `sixMonth` no checkout, catálogo e persistência.

Não usar apenas o commit de documentação `e86125f` como critério de promoção. O
artefato publicado deve conter os commits de código acima ou um merge equivalente
verificável em `/api/version` e no SHA do build.

Antes de promover, registrar para cada produto `git rev-parse HEAD`,
`git rev-parse origin/main` e `git rev-list --left-right --count origin/main...HEAD`.
Se houver commits locais à frente do branch remoto, abrir e revisar um PR
específico; não fazer push ou merge em lote para contornar o gate.

### Ordem de execução

1. Criar backup e registrar o SHA atualmente publicado.
2. Confirmar no Coolify as variáveis novas, sem colar valores em terminal ou documentação.
3. Fazer deploy do Core e aguardar `/api/health`, `/api/live`, `/api/ready` e `/api/version`.
4. Executar a migration semestral somente após backup e aprovação: `node dist/api/src/database/migration/runner.js`.
5. Confirmar que `GET /api/billing/plans` expõe semestral somente quando o Price ID real está configurado.
6. Confirmar que `POST /api/webhooks/stripe/connect` deixou de retornar 404; não testar enviando payload não assinado.
7. Executar smoke autenticado, isolamento cross-tenant e reconciliação dos webhooks Stripe em staging/homologação.
8. Monitorar logs e erros por uma janela definida antes de liberar tráfego comercial.

### Rollback

- Core: voltar o SHA do container para o SHA previamente registrado, restaurar as variáveis anteriores e redeployar.
- Banco: não remover a coluna semestral durante rollback de aplicação; a migration é aditiva e o código antigo deve continuar lendo mensal/anual. Só executar o down migration em uma operação separada, após confirmar que não existem assinaturas `sixMonth`.
- Stripe: desativar temporariamente novos Price IDs/destinos somente no painel do provedor se houver evento incorreto; preservar evidências e não apagar eventos.
- Supabase: manter o projeto Ohio separado; o cutover regional tem rollback próprio descrito em `docs/deployment/SUPABASE_REGION_MIGRATION_RUNBOOK.md`.

Optional authenticated smoke test:

```bash
API_BASE_URL=https://api.dz23.com.br AUTH_EMAIL=<configured-email> AUTH_PASSWORD=<configured-password> npm run production:smoke
```

The smoke script validates `/api/version` build metadata, API cache/security headers and public-site cache/security headers when `SMOKE_PUBLIC_SITE_URLS` is provided. It never prints password, access token or refresh token.

## Smoke Test Checklist

- API responds on `/api/health`.
- API responds on `/api/live`.
- API responds on `/api/version`.
- `/api/version` reports the deployed Git commit hash.
- `/api/health` returns `Cache-Control: no-store` and required security headers.
- `/api/ready` includes dependency statuses.
- `app.dz23.com.br`, `www.dz23.com.br` and `dz23.com.br` return trusted HTTPS, `Cache-Control: no-store` and required security headers.
- `database` is connected.
- `redis` is connected or matches the expected disconnected-safe status for the rollout.
- `storage` reflects MinIO connectivity or the expected disconnected-safe status.
- `users`, `credentials`, `sessions`, `membership` and `companies` are present in readiness.
- Platform owner login succeeds.
- `GET /api/auth/me` succeeds after login.
- `GET /api/auth/sessions` succeeds after login.

## Rollback Checklist

- Do not run destructive migrations.
- Keep a database backup before any migration.
- If startup or readiness fails, preserve logs without secrets and stop the rollout.
- Roll back to the previous Coolify image/deployment.
- Preserve existing env values unless the failure is confirmed to be env-related.
- Validate `GET /api/health` after rollback.
- Validate `GET /api/ready` after rollback.
- Validate login after rollback if auth was affected.
- Do not delete volumes during rollback.

## Failure Triage

Use this order:

1. Check container startup and port binding.
2. Check Coolify/Traefik routing for `api.dz23.com.br`.
3. Check missing env keys by running `npm run production:check`.
4. Check `/api/ready` dependency sections.
5. Check database migration state.
6. Check user/platform owner verification.

Never paste secret values into incident notes. Use variable names only.
