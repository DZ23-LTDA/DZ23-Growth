# Production Deploy Readiness

This document is the manual readiness checklist for deploying the DZ23 API to Coolify.
It does not contain secrets and must never be used as a place to store production values.

For the controlled Coolify staging rollout procedure, use [Coolify Staging Deploy Runbook](./coolify-staging-deploy-runbook.md).
For SSL/TLS operations on OCI, use [SSL / Let's Encrypt Runbook For OCI](./ssl-oci-letsencrypt-runbook.md).

## Scope

- Prepare the API for a real production deploy.
- Validate Docker, package scripts, environment contracts, health endpoints, readiness and bootstrap commands.
- Do not run production migrations from a developer machine.
- Do not print or version secrets.

## Docker

The production Dockerfile uses a multi-stage build:

- `deps`: installs dependencies with `npm ci`.
- `build`: compiles TypeScript with `npm run build`.
- `runner`: sets `NODE_ENV=production`, installs `npm ci --omit=dev`, copies `dist`, exposes port `3333` and starts `node dist/api/src/main.js`.

Coolify should use the repository Dockerfile and configure environment variables in the Coolify secret/env interface.

## Required Package Scripts

The following scripts must exist before deployment:

- `npm run start`
- `npm run build`
- `npm run db:migration:validate`
- `npm run db:migration:run`
- `npm run platform:owner:create`
- `npm run platform:owner:verify`
- `npm run production:check`
- `npm run check:production-image`

## Production Environment Checklist

Set real production values in Coolify only. Keep repository examples as placeholders.

### Core

- `NODE_ENV=production`
- `HOST=0.0.0.0`
- `PORT=3333`
- `SERVICE_NAME`
- `SERVICE_VERSION`
- `BUILD_SHA=$SOURCE_COMMIT`
- `LOG_LEVEL`

`BUILD_SHA` must be the deployed Git commit hash. Coolify exposes the predefined
`SOURCE_COMMIT` value for Git deployments, so configure `BUILD_SHA=$SOURCE_COMMIT`
as a runtime environment variable. Do not use manual labels such as
`coolify-staging-dry-run`, `local` or `test-build`; `/api/version` and
`production:check` rely on this value to prove which commit is actually running.

### Public And Internal URLs

- `APP_PUBLIC_URL=https://app.dz23.com.br`
- `API_PUBLIC_URL=https://api.dz23.com.br`
- `API_INTERNAL_URL` using Docker/internal network when possible
- `AUTH_PUBLIC_URL=https://auth.dz23.com.br`
- `STORAGE_INTERNAL_URL=http://minio-dz23:9000`
- `MINIO_INTERNAL_ENDPOINT=http://minio-dz23:9000`
- `QDRANT_INTERNAL_URL=http://qdrant-dz23:6333`
- `EVOLUTION_INTERNAL_URL`

### API Security

- `JWT_SECRET` with a strong non-placeholder value
- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `JWT_ALLOWED_ALGORITHMS`
- `JWT_CLOCK_TOLERANCE_SECONDS`
- `CORS_ORIGIN`
- `WEBAUTHN_ORIGIN`, `WEBAUTHN_ADMIN_ORIGIN` and `WEBAUTHN_RP_ID`: exact https origins of the site and of the platform admin, both listed in `CORS_ORIGIN`, under one registrable domain. The production check blocks wildcards, shared suffixes and `localhost`.
- `CORS_ORIGINS` deployment checklist alias for future multi-origin support; the current backend runtime uses `CORS_ORIGIN`.
- `INTERNAL_SERVICE_TOKEN` with a strong non-placeholder value
- `INTERNAL_SERVICE_NAME`
- `INTERNAL_SERVICE_ALLOWED_NAMES`
- `INTERNAL_ROUTES_ENABLED=false` by default in production
- For the approved internal Sofia routes only: `INTERNAL_ROUTES_ENABLED=true`, `INTERNAL_ROUTES_ALLOWED_ENVIRONMENTS=production,test,development`, and explicit `INTERNAL_ROUTES_ALLOWED_IPS` or `INTERNAL_ROUTES_ALLOWED_CIDRS` for the internal Docker network.

### Database

- `DATABASE_URL` with a real production credential
- `DATABASE_POOL_MAX`
- `DATABASE_POOL_MIN`
- `DATABASE_IDLE_TIMEOUT`
- `DATABASE_CONNECTION_TIMEOUT`
- `DATABASE_STATEMENT_TIMEOUT`
- `DATABASE_SSL`
- `DATABASE_RETRY_ATTEMPTS`
- `DATABASE_RETRY_BACKOFF`

### Redis

- `REDIS_URL`
- `REDIS_TLS`
- `REDIS_CONNECTION_TIMEOUT`
- `REDIS_COMMAND_TIMEOUT`
- `REDIS_RETRY_ATTEMPTS`
- `REDIS_RETRY_BACKOFF`
- `REDIS_KEY_PREFIX`

### MinIO / S3

- `STORAGE_PROVIDER=minio`
- `MINIO_ENDPOINT=http://minio-dz23:9000`
- `MINIO_INTERNAL_ENDPOINT=http://minio-dz23:9000`
- `MINIO_BUCKET_DZ23_STORAGE=dz23-storage`
- `MINIO_ACCESS_KEY`
- `MINIO_SECRET_KEY`
- `MINIO_REGION`
- `MINIO_USE_SSL`
- `STORAGE_SIGNED_URL_TTL_SECONDS`

### Qdrant / AI Memory

- `QDRANT_URL=http://qdrant-dz23:6333`
- `QDRANT_INTERNAL_URL=http://qdrant-dz23:6333`
- `QDRANT_API_KEY` only if the Qdrant instance is configured to require one
- `QDRANT_COLLECTION_PREFIX`
- `QDRANT_VECTOR_SIZE`
- `QDRANT_DISTANCE`
- `QDRANT_TIMEOUT_MS`
- `QDRANT_RETRY_ATTEMPTS`
- `QDRANT_RETRY_BACKOFF_MS`
- `AI_MEMORY_ENABLED`
- `AI_MEMORY_DEFAULT_TOP_K`
- `AI_MEMORY_SCORE_THRESHOLD`

### Stripe / Billing

Billing is active. Keep payment-provider secrets out of Git and configure real
values in Coolify only. Stripe Product/Price IDs should still be
managed through environment variables so plan mapping stays deployment-specific.

- `STRIPE_SECRET_KEY`
- `STRIPE_WEBHOOK_SECRET`
- `STRIPE_PRODUCT_STARTER`
- `STRIPE_PRICE_STARTER_MONTHLY`
- `STRIPE_PRICE_STARTER_YEARLY`
- `STRIPE_PRODUCT_PROFESSIONAL`
- `STRIPE_PRICE_PROFESSIONAL_MONTHLY`
- `STRIPE_PRICE_PROFESSIONAL_YEARLY`
- `STRIPE_PRODUCT_BUSINESS`
- `STRIPE_PRICE_BUSINESS_MONTHLY`
- `STRIPE_PRICE_BUSINESS_YEARLY`
- `STRIPE_PRODUCT_ENTERPRISE`
- `STRIPE_PRICE_ENTERPRISE_MONTHLY`
- `STRIPE_PRICE_ENTERPRISE_YEARLY`

Starter and Enterprise may remain without paid checkout while they are free or
custom plans. Professional and Business paid checkout require configured Stripe Price IDs before
go-live.

## Health And Readiness

Public operational endpoints:

- `GET /api/health`
- `GET /api/live`
- `GET /api/ready`
- `GET /api/version`

`/api/ready` must include at least:

- `database`
- `redis`
- `storage`
- `users`
- `credentials`
- `sessions`
- `membership`
- `companies`

Disconnected dependencies should be reported in the readiness payload instead of crashing the API during startup checks.

## Production Check

Run locally before opening a production deploy PR:

```bash
npm run build
npm run check:production-image
npm run security:rotation
npm run production:check
```

The check validates:

- required production env keys are present
- sensitive env values are not placeholders
- required package scripts exist
- Dockerfile is production-oriented
- provider secret rotation has an operator attestation, or is reported as a
  warning until `REQUIRE_SECRET_ROTATION_ATTESTATION=true` is enabled
- `npm run db:migration:validate`
- `npm run build`
- deploy documentation mentions `/api/health` and `/api/ready`
- readiness includes the required dependency sections

`npm run check:production-image` validates the compiled `dist`, package scripts, Dockerfile entrypoint, runtime user, `.dockerignore`, migrations, readiness and production internal-route safety.

The command never prints secret values. It reports only variable names, command names and safe error codes.

## Manual Coolify Sequence

1. Configure all production env values in Coolify.
2. Build and start the API service from the repository Dockerfile.
3. Run `npm run db:migration:validate` inside the deployment environment.
4. Run `npm run db:migration:run` only after reviewing the migration plan.
4a. Confirm the billing plans seed ran (`npm run billing:plans:seed`). The image CMD already runs `dist/scripts/billing-plans-seed.js` with the migrator credential right after the migrations on every start, so `plans.limits` always carries the D18 limits from `backend/shared/src/plan-matrix.ts` (users, companies, WhatsApp numbers, fiscal documents/month, Sofia messages/month, storage GB). Run it by hand only when the API was started without the image CMD.
4b. Before go-live, with Stripe configured: `npm run billing:stripe:price-proof -- --allow-live` (or a `sk_test_` key in staging) must pass — it compares every `STRIPE_PRICE_*` in Stripe with `PLAN_PRICES_CENTS` (amount, BRL, recurrence). `npm run production:check` runs it and blocks on divergence.
5. Run `npm run platform:owner:create` with platform owner env values configured in the runtime environment.
6. Run `npm run platform:owner:verify`.
7. Test `GET /api/health`.
8. Test `GET /api/ready`.
9. Run `npm run security:rotation`; before public go-live, set `REQUIRE_SECRET_ROTATION_ATTESTATION=true` and require `npm run production:check` to pass without rotation warnings.
10. Run `API_BASE_URL=https://api.dz23.com.br SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br npm run production:smoke`.
11. Test `POST /api/auth/login` through the authenticated smoke flow with credentials supplied only in the operator shell.

## Safety Rules

- Never print `JWT_SECRET`, MinIO keys, database passwords, internal service tokens, Stripe secrets, password hashes or refresh token hashes.
- The production container applies versioned migrations before starting Fastify.
  The runner holds a PostgreSQL advisory lock, validates checksums and exits
  non-zero when any migration fails or remains pending. Coolify therefore keeps
  the previous healthy container serving traffic instead of starting an API
  against an incompatible schema.
- Keep production migrations backward-compatible with the previous application
  version. Destructive migrations still require a reviewed release procedure,
  a verified backup and a separate expand/migrate/contract rollout.
- `npm run db:migration:run` remains available for recovery and diagnostics; it
  is not a routine post-deploy step after this guarded entrypoint is active.
- Do not install native Certbot/Nginx on the OCI host while Coolify/proxy owns public TLS on ports `80` and `443`.
- Keep `INTERNAL_ROUTES_ENABLED=false` in production unless the approved internal Sofia routes are being used.
- Never expose `/api/internal/*` publicly. Sofia internal production routes must be reachable only through the internal Docker/Coolify network with network allowlist and `X-Internal-Service-Token`.
- Qdrant and MinIO should be consumed through internal Docker endpoints unless a future reviewed exposure policy is approved.
- Rotate any secret that was shared outside the secret manager before production use.
