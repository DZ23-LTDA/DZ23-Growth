# DZ23 Backend Architecture

## Objective

This backend foundation prepares the official DZ23 API without replacing any existing service.
It does not alter Evolution API, MinIO, Qdrant, Coolify, or any production database.

## Runtime Stack

- Fastify for the HTTP API.
- TypeScript in strict mode.
- Zod for runtime configuration validation.
- Drizzle ORM as the prepared database layer.
- Pino for structured logging with secret redaction.
- JWT support through Fastify JWT.
- Swagger/OpenAPI exposed at `/docs`.

## ORM Decision

Drizzle is the preferred ORM for this foundation because the project does not yet have a
definitive backend database. Drizzle keeps the database layer lightweight, SQL-first, typed,
and does not require client generation before the schema is formally designed. Prisma remains
an option if the final product needs Prisma Studio workflows or a schema-first developer
experience later.

## Directory Layout

```text
backend/
  apps/
  packages/
  api/
  workers/
  shared/
  docker/
  docs/
```

## API Surface

The foundation exposes only system endpoints:

- `GET /api/health`
- `GET /api/version`
- `GET /api/ready`
- `GET /api/live`

No business rules are implemented in this block.

## Planned Modules

- Auth
- Users
- Companies
- Tenants
- Storage
- Notifications
- Audit

Each module exists as a structural placeholder only. Domain rules, database tables, queues,
and external integrations must be introduced in future blocks with explicit migrations and tests.

## Security Baseline

- Helmet is enabled.
- CORS is explicit through `CORS_ORIGIN`; use a comma-separated allowlist for multiple production origins.
- JWT plugin is registered but no auth flow is implemented yet.
- Pino redacts common secret-bearing fields.
- `.env.example` contains placeholders only.

## Readiness Definition

Current `/api/ready` validates process readiness only. After a definitive database is selected,
readiness must include database connectivity, migration state, and required dependency checks.

## Deployment Notes

The included Dockerfile builds the TypeScript API and runs the compiled server on port `3333`.
`docker-compose.dev.yml` is for local development validation only and is not a production
Coolify service definition.
