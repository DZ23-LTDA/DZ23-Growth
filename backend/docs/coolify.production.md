# Coolify Production Configuration

This is the production configuration contract for deploying the DZ23 API through the existing Coolify instance.
It is documentation only and must not contain secret values.

## Build

- Build pack: Dockerfile
- Dockerfile: `Dockerfile`
- Build command: managed by Dockerfile, runs `npm ci` and `npm run build`
- Start command: leave it empty. The image `CMD` runs the migrations, the billing plans and the tax rules before the API; a command here skips them.
- Working directory: `/app`
- Runtime image: `node:22-alpine`
- Runtime user: `node`
- Runtime env: `NODE_ENV=production`

## Network And Port

- Container port: `3333`
- Public domain: `https://api.dz23.com.br`
- Coolify/Traefik route: `Host(api.dz23.com.br)`
- Docker network: use the internal application network that can reach Postgres, Redis, MinIO and Qdrant.

## Health And Readiness

- Health check: `GET /api/health`
- Liveness: `GET /api/live`
- Readiness: `GET /api/ready`
- Version: `GET /api/version`

Recommended Coolify health path:

```text
/api/health
```

Readiness should be checked manually after deploy because it includes dependency status:

```bash
curl -fsS https://api.dz23.com.br/api/ready
```

## Volumes

The API container is stateless. Do not mount application volumes for runtime state.

One exception, read-only and never written by the application: the private folder with the tax authority replies that open production
invoicing (`FISCAL_RETORNOS_HOMOLOGACAO_DIR`). Follow `docs/operacao/roteiro-producao-fiscal.md`.

Stateful data belongs to managed services:

- Postgres volume in the database service.
- Redis data, if persistence is enabled.
- MinIO data volume.
- Qdrant storage volume.

Do not delete or recreate stateful volumes as part of API rollback.

## Restart Policy

Use:

```text
unless-stopped
```

Coolify may represent this through its UI. The API should recover from process restarts and report dependency problems through `/api/ready`.

## Required Environment Variables

Configure values in Coolify only:

- `NODE_ENV=production`
- `HOST=0.0.0.0`
- `PORT=3333`
- `SERVICE_VERSION=1.0.0`
- `BUILD_SHA=$SOURCE_COMMIT`
- `API_PUBLIC_URL=https://api.dz23.com.br`
- `APP_PUBLIC_URL=https://app.dz23.com.br`
- `AUTH_PUBLIC_URL=https://auth.dz23.com.br`
- `API_INTERNAL_URL`
- `WEBAUTHN_ORIGIN=https://app.dz23.com.br`: endereço exato do site em que a chave de acesso funciona.
- `WEBAUTHN_ADMIN_ORIGIN=https://adm.dz23.com.br`: endereço exato da Administração Master. Lista fechada: sem curinga, sem `localhost`; o pedido feito num endereço só se conclui nele.
- `WEBAUTHN_RP_ID=dz23.com.br`: domínio comum aos dois. Trocar depois invalida todas as chaves cadastradas.
- `CORS_ORIGIN=https://app.dz23.com.br,https://adm.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br,http://localhost:8080,http://localhost:5173`
- `DATABASE_URL`
- `REDIS_URL`
- `JWT_SECRET`
- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `JWT_ALLOWED_ALGORITHMS=HS256`
- `MINIO_ENDPOINT`
- `MINIO_INTERNAL_ENDPOINT`
- `MINIO_ACCESS_KEY`
- `MINIO_SECRET_KEY`
- `MINIO_BUCKET_DZ23_STORAGE=dz23-storage`
- `QDRANT_URL`
- `QDRANT_INTERNAL_URL`
- `QDRANT_API_KEY` only if enabled
- `INTERNAL_SERVICE_TOKEN`
- `INTERNAL_SERVICE_NAME`
- `INTERNAL_SERVICE_ALLOWED_NAMES`
- `INTERNAL_ROUTES_ENABLED=false`
- `FISCAL_RETORNOS_HOMOLOGACAO_DIR`: pasta privada com os retornos da homologação, montada só para leitura na API, no `worker:fiscal` e no
  `worker:contratos`. Vazia, a emissão em produção fica fechada e o log diz o que falta.

`BUILD_SHA` must be configured as a runtime variable with Coolify's predefined
`SOURCE_COMMIT` value. Do not mark it as literal, and do not keep manual labels
such as `coolify-staging-dry-run`, `local` or `test-build`. If the Dockerfile
build needs the commit hash, also enable Coolify's "Include Source Commit in
Build"; runtime `/api/version` still requires the `BUILD_SHA=$SOURCE_COMMIT`
environment variable.

## Production Safety

- Approved Sofia internal endpoints must be reachable only through the Docker/Coolify network with explicit network allowlist and `X-Internal-Service-Token`.
- `NODE_ENV=production` must be set in Coolify and in the runtime image.
- Secrets must never be printed in Coolify logs.
- Do not enable general test/development route flags in production.
- Do not use in-memory fallback repositories in production.

## Rollback

1. Stop traffic or pause deployment if health/readiness fails.
2. Read the two limits below. If none applies, roll back to the previous Coolify deployment/image.
3. Keep existing env values unless the root cause is confirmed to be an env issue.
4. Do not delete volumes.
5. Do not run new migrations during rollback, and do not fill in the start command to skip them.
6. Validate `GET /api/health`.
7. Validate `GET /api/ready`.
8. Validate platform owner login if auth was affected.

Limits:

- Before 2027-03-01, never go back to a version older than the one that charges CBS and IBS from that date. The price
  the customer pays would change. Fix forward; if the owner orders the rollback, follow
  `docs/operacao/roteiro-regras-fiscais.md`, section "Volta (programa anterior)", step by step.
- An image does not start against a database that has migrations it does not know (`MIGRATION_LEDGER_ORPHANS` in the log).
  Nothing is written, and the running version stays up. Bring back the newer image; the same runbook explains the way back.
