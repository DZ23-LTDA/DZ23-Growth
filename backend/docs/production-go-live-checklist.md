# Production Go Live Checklist

Use `docs/dz23-final-go-live-checklist.md` as the final module-by-module cut
line. This file remains the deployment-phase checklist.

Status legend:

- `OK`: ready for controlled production deployment.
- `WARNING`: acceptable with operator awareness.
- `BLOCKER`: must be fixed before deploy.

## Before

- `OK` Dockerfile uses a production multi-stage build.
- `OK` Runtime uses `NODE_ENV=production`.
- `OK` Runtime user is non-root.
- `OK` `.dockerignore` excludes local env, dependencies, build output, coverage and git metadata.
- `OK` `npm run release:validate` passes from the repository root before deploy.
- `OK` `npm run production:check` passes with production env configured.
- `OK` `npm run production:check` validates Sofia Enterprise runtime readiness:
  LLM provider, STT/TTS/vision/document providers, WhatsApp outbound, Evolution
  outbound and AI memory/RAG status without printing secrets.
- `OK` `npm run check:production-image` passes after `npm run build`.
- `OK` `npm run security:secrets` passes.
- `OK` `npm run db:migration:validate` passes.
- `OK` Frontend `npm run smoke:public` passes against the public domains, required security headers and versioned asset cache policy.
- `OK` Frontend `npm run smoke:e2e:prod` passes with secure runtime credentials.
- `OK` SSL ownership reviewed using `backend/docs/ssl-oci-letsencrypt-runbook.md`; native Certbot is not installed over an active Coolify/proxy TLS listener.
- `OK` Coolify env/secrets are configured.
- `BLOCKER` `backend/docs/secret-rotation-go-live.md` has been reviewed, but final provider rotation and attestation are still pending. Do not mark this `OK` until real provider-side rotation, revocation and runtime attestation are complete.
- `OK` Internal routes are disabled in production, except approved Sofia internal routes behind Docker network allowlist and service auth.
- `WARNING` VAPID remains optional until push notifications are enabled.
- `BLOCKER` Billing is enabled with Stripe as the only checkout provider (D10), but unrestricted public go-live still requires real Stripe paid-webhook validation and rotation/attestation of exposed billing credentials.
- `BLOCKER` Any missing backup before `db:migration:run`.
- `BLOCKER` Any destructive migration without explicit approval.
- `BLOCKER` Any real secret in Git, docs or logs.
- `BLOCKER` Any real secret previously pasted into chat that has not been rotated and revoked before public go-live.

## During

- `OK` Deploy through Coolify using the Dockerfile.
- `OK` Confirm container starts on port `3333`.
- `OK` Confirm `/api/health`.
- `OK` Confirm `/api/live`.
- `OK` Confirm `/api/version`.
- `OK` Confirm `/api/ready`.
- `OK` Confirm `https://www.dz23.com.br`, `https://app.dz23.com.br`, `/checkout`, `/onboarding/first-login`, required security headers, service worker cache policy, immutable versioned assets and public API using `npm run smoke:public`.
- `OK` Confirm login, dashboard, Admin Master, Billing/License, checkout redirect, refresh and logout using `npm run smoke:e2e:prod`.
- `OK` Run migrations only after backup and approval.
- `OK` Run platform owner create/verify from the runtime environment.
- `WARNING` If Redis/Storage/Qdrant are intentionally disconnected during staging, document the expected readiness status.
- `BLOCKER` If `/api/health` fails.
- `BLOCKER` If `/api/ready` misses database/users/credentials/sessions/membership/companies sections.
- `BLOCKER` If non-Sofia internal routes are active in production.
- `BLOCKER` If Sofia internal routes are active in production without explicit network allowlist and service auth.

## After

- `OK` Run `npm run production:smoke`.
- `OK` Run `npm run smoke:public` from the frontend workspace.
- `OK` Run `npm run smoke:e2e:prod` from the frontend workspace with secure runtime credentials.
- `BLOCKER` Before unrestricted public launch, confirm a real Stripe paid webhook (checkout completed in a controlled window) and prove tenant/license provisioning without printing secrets.
- `BLOCKER` Before unrestricted public launch, run a real WhatsApp customer-message smoke through the paired provider and confirm inbound, Sofia response, outbound delivery and sanitized logs.
- `OK` After the real Stripe/WhatsApp events, run `npm run go-live:evidence` inside the API runtime or secure shell with `CHECKOUT_SESSION_ID` and/or `WHATSAPP_MESSAGE_ID` set only in that shell; confirm the output is sanitized.
- `BLOCKER` Before unrestricted public launch, record current backup execution and restore rehearsal evidence for Postgres and persistent service volumes.
- `OK` Validate platform owner login.
- `OK` Validate `GET /api/auth/me`.
- `OK` Validate `GET /api/auth/sessions`.
- `OK` Review logs for errors without copying secrets.
- `OK` Record deployed image/build SHA.
- `WARNING` Keep heightened monitoring during the first operating window.

## Rollback

- `OK` Roll back to the previous Coolify image/deployment.
- `OK` Preserve env unless the env change is confirmed as root cause.
- `OK` Preserve all volumes.
- `OK` Do not run additional migrations during rollback.
- `OK` Validate health/readiness after rollback.
- `BLOCKER` Do not delete Postgres, Redis, MinIO or Qdrant volumes as part of API rollback.
