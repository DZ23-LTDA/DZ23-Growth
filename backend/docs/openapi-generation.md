# OpenAPI Generation

The DZ23 API exposes OpenAPI through Fastify Swagger.

## Runtime URLs

- Swagger UI: `https://api.dz23.com.br/docs`
- OpenAPI JSON: `https://api.dz23.com.br/docs/json`
- Release artifact: `backend/docs/openapi/dz23-api-1.0.openapi.json`

If the Coolify routing layer changes the Swagger JSON path, open `/docs` and use
the "Download" action from Swagger UI.

## Required API Areas

The OpenAPI document must include at least:

- `system`: `/api/health`, `/api/live`, `/api/ready`, `/api/version`
- `auth`: login, refresh, logout, me, sessions
- `billing` (Stripe only, D10): plans, checkout session, portal session,
  reconcile, subscription cancel/reactivate
- `license`: status, features, limits, check-feature
- `sofia`: authenticated web chat (`/api/sofia/chat`) and public API channel
  (`/api/sofia/message`)
- `webhooks`: Stripe (`/api/webhooks/stripe`), Stripe Connect
  (`/api/webhooks/stripe/connect`), Meta WhatsApp and Evolution WhatsApp
  callbacks
- `internal`: internal routes must not be public in production

## Validation

Before every release, generate or validate the committed artifact from the
compiled backend:

```bash
npm run build
npm run openapi:generate
npm run openapi:validate
```

`npm run openapi:validate` is part of the root `backend:validate` gate. It
fails when the committed artifact is stale, misses critical Auth/Billing/License
Sofia/Webhook paths, lacks shared envelope schemas, uses a localhost server URL
or contains sensitive-looking values.

After every deployment:

```bash
curl -fsS https://api.dz23.com.br/docs/json >/tmp/dz23-openapi.json
curl -fsS https://api.dz23.com.br/api/health
curl -fsS https://api.dz23.com.br/api/ready
```

Do not commit generated OpenAPI files containing server-specific internal URLs
or any sensitive examples.

The committed `dz23-api-1.0.openapi.json` is generated with safe placeholder
runtime values and currently covers the production API surface captured by the
Fastify route registry. Refresh it with `npm run openapi:generate` whenever
route metadata changes.

The current committed artifact includes the required public paths for
`/api/webhooks/stripe`, `/api/webhooks/stripe/connect`,
`/api/webhooks/evolution/whatsapp`, `/api/webhooks/meta/whatsapp`, `/api/billing/plans`, `/api/license/status` and
`/api/sofia/chat`.
