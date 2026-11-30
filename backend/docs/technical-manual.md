# DZ23 Technical Manual

## Architecture

DZ23 is a multi-tenant SaaS with:

- React/Vite frontend.
- Fastify backend.
- PostgreSQL persistence with migration ledger.
- Redis runtime adapter.
- MinIO/S3-compatible storage.
- Qdrant AI Memory.
- Stripe billing as the only checkout provider (D10), including Stripe Connect.
- Meta WhatsApp and Evolution channel foundations.
- Sofia Native pipeline (DeepSeek and Ollama Cloud).

## Runtime Boundaries

Frontend public envs:

- `VITE_API_URL`
- `VITE_API_MODE=api`
- public analytics DSNs/keys only when safe for browsers

Backend private envs:

- database, Redis, JWT, Stripe, Meta, Evolution, DeepSeek/Ollama, SMTP/Resend,
  MinIO, Qdrant and internal service secrets.

Never move private backend secrets into frontend envs.

## Core Backend Commands

```bash
npm run lint
npm run typecheck
npm run build
npm run test
npm run test:coverage
npm run security:secrets
npm run db:migration:validate
npm run production:check
npm run smoke:public
npm run smoke:e2e:prod
npm run production:smoke
```

## Migrations

Migrations are stored in:

```text
backend/api/src/database/migration/scripts
```

The production engine uses `schema_migrations` and checksum validation. Never
edit an already-applied migration without a deliberate migration-repair plan.

## Auth

Auth uses:

- access token;
- opaque refresh token;
- refresh rotation;
- reuse detection;
- session revocation;
- auth/session audit.

Tokens and hashes must never be printed or stored in logs.

## Billing and License

Billing uses a provider gateway abstraction and a persistent repository. Stripe
is the only checkout provider (D10). License and Feature Flags are derived from
plan, subscription and license state.

Key endpoints:

- `GET /api/billing/plans`
- `POST /api/billing/checkout/session`
- `POST /api/billing/portal/session`
- `POST /api/webhooks/stripe`
- `GET /api/license/status`
- `GET /api/license/features`
- `GET /api/license/limits`
- `POST /api/license/check-feature`

## Production Frontend Smoke

Public checks that do not require credentials:

```bash
npm run smoke:public
```

This validates public domains, SPA routes, required security headers,
`Cache-Control: no-store` for HTML/service-worker/API responses, immutable cache
for versioned assets, API readiness and Billing plan listing.

Authenticated browser checks must receive credentials only through the runtime
environment. The command prints only whether credential envs are present, never
their values:

```bash
E2E_AUTH_EMAIL=<secure-runtime-value> E2E_AUTH_PASSWORD=<secure-runtime-value> npm run smoke:e2e:prod
```

Use `npm run smoke:e2e:prod -- --dry-run` to validate command wiring without
running the browser flow.

## Sofia

Sofia is backend-native (DeepSeek and Ollama Cloud).

Supported channel foundation:

- Meta WhatsApp
- Evolution
- Web Chat
- App
- Public API

All channels normalize into one Sofia brain contract with tenant/company route
resolution and audit.

For go-live evidence, use `docs/dz23-final-go-live-checklist.md` and the
sanitized `npm run go-live:evidence` helper after real provider-origin events.

## Observability

Use `/api/ready` as the dependency health contract. External tools should watch:

- API availability;
- database;
- Redis;
- storage;
- AI Memory/Qdrant;
- Billing;
- auth sessions;
- Sofia pipeline.

## Security Rules

- No raw secrets in code, docs or logs.
- No public internal routes in production.
- No wildcard CORS in production.
- No public registration unless explicitly enabled.
- Rotate any secret that appears in chat, screenshots or tickets.
- Keep frontend mock/dev data out of production runtime mode.
