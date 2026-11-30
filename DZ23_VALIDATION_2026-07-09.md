# DZ23 Validation Evidence - 2026-07-09

Sanitized operational validation for the current production/staging runtime.

## Current Closeout - Commit `cf1ede3`

The latest deployed production/staging runtime was revalidated after commit `cf1ede3cf4a1337dc6ce14c450a0cc747895eaf9`.

- API container image: `ilpq1qfz496ec30yng1eg14g:cf1ede3cf4a1337dc6ce14c450a0cc747895eaf9`
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:cf1ede3cf4a1337dc6ce14c450a0cc747895eaf9`
- Public API checks returned `200`:
  - `GET /api/health`
  - `GET /api/live`
  - `GET /api/ready`
  - `GET /api/version`
  - `GET /api/billing/plans`
- Public frontend checks returned `200`:
  - `https://dz23.com.br`
  - `https://app.dz23.com.br`
- Container `npm run production:check`: passed with no issues and the existing `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Container `npm run db:migration:status`: pending `0`, applied `20`, total `20`.
- `npm run smoke:public`: passed `21/21`.
- `npm run smoke:e2e:prod`: passed `4/4`, including real login, API sessions/core routes, billing/license dashboard, Stripe checkout redirect path, controlled portal state, marketplace activation persistence, refresh and logout.
- `npm run audit:routes`: passed with `0` findings and `0` blocking findings across `1` marketing route, `5` public app routes, `43` authenticated routes, and `19` Admin Master routes.
- `npm run smoke:tls`: passed for `www.dz23.com.br`, `dz23.com.br`, and `api.dz23.com.br`; all certificates are Let's Encrypt certificates expiring in October 2026.
- `npm run smoke:version`: passed with API build `cf1ede3cf4a1`.
- `npm run verify:production-bundle`: passed.
- `API_BASE_URL=https://api.dz23.com.br npm run smoke:go-live:sales`: passed public API and billing-plan checks; checkout/login subchecks were intentionally skipped unless explicit smoke envs are supplied.
- Legacy duplicated frontend billing catalog removed:
  - deleted `src/core/billing/index.ts`
  - deleted `src/services/billing/index.ts`
  - deleted `src/types/billing.ts`
  - authoritative plan/pricing rules now remain in `src/features/billing/catalog.ts` and backend billing/license contracts.
- Post-cleanup validation:
  - `npm run typecheck`: passed.
  - `npm run build`: passed.
  - `npm run lint`: passed.
  - `npm run test`: passed (`29` files, `86` tests).
  - `npm run security:secrets`: passed.

Local validation for the latest checkout:

- `npm run frontend:validate`: passed.
- `npm run backend:validate`: passed.
- Frontend tests: `29` files, `86` tests passed.
- Backend tests: `97` files, `856` tests passed.
- Backend OpenAPI validation: passed, `pathCount=114`.
- Backend migration validation: passed, `20` migrations valid.
- Frontend and backend audits with `--omit=dev`: `0` vulnerabilities.
- `npm run security:secrets`: passed with no versioned secrets detected.

The runtime is operational and internally validated. The remaining formal go-live security gate is external secret rotation attestation:

- `SECRET_ROTATION_ATTESTED_AT` is not set in the production runtime.
- `SECRET_ROTATION_ATTESTED_SCOPES` is not set in the production runtime.
- `npm run security:rotation` inside the API container still fails closed for active scopes: `ai-providers`, `core`, `email`, `meta-whatsapp`, `n8n`, `oauth`, `observability`, `stripe`, `twilio`, and `web-push`.

This attestation must only be set after real provider-side rotation/revocation has been completed. It must not be faked locally.

## Runtime

- API container image: `ilpq1qfz496ec30yng1eg14g:e22b6a4ba18c97df7b4eec0250d3a0b82c2ccd87`
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:e22b6a4ba18c97df7b4eec0250d3a0b82c2ccd87`
- API public URL: `https://api.dz23.com.br`
- Frontend public URLs validated:
  - `https://dz23.com.br`
  - `https://www.dz23.com.br`
  - `https://app.dz23.com.br`

## Public Smoke

`npm run smoke:public` passed `21/21`.

Validated:

- Marketing root: `200`
- App root: `200`
- Checkout routes: `200`
- First login route: `200`
- Service worker: `200`
- API health/live/ready/version: `200`
- Billing plans: `200`
- License status requires auth: `401`
- CORS preflight allowed origins:
  - `https://dz23.com.br`
  - `https://www.dz23.com.br`
  - `https://app.dz23.com.br`
  - Lovable preview origin
  - `http://localhost:8080`
  - `http://localhost:5173`
- Invalid login CORS path: `401`
- Unauthorized origin does not receive an allow-origin match.

## Auth Smoke

Validated with operational users without printing passwords, tokens, cookies, hashes or headers.

- Admin user:
  - login: `200`
  - `/api/auth/me`: `200`
  - effective role: `platform_owner`
  - `/api/auth/sessions`: `200`
  - refresh: `200`
  - logout: `200`
  - `/api/auth/me` after logout: `401`
- Test Enterprise user:
  - login: `200`
  - `/api/auth/me`: `200`
  - effective role: `tenant_owner`
  - `/api/auth/sessions`: `200`
  - refresh: `200`
  - logout: `200`
  - `/api/auth/me` after logout: `401`

## Frontend Login Smoke

Rendered login flow validated against `https://dz23.com.br/auth/login`.

- Browser plugin path was attempted first; it failed due an internal Browser runtime snapshot method error.
- Playwright fallback was used for the rendered page validation.
- Login submitted through the visible form.
- Final URL: `https://dz23.com.br/dashboard`
- API calls observed:
  - `/api/auth/login`: `200`
  - `/api/auth/me`: `200`
- The page did not show `Sem conexão com o servidor`.
- Dashboard rendered after login.
- No token, cookie, password or auth header was printed.

## Users

- `adm@dz23.com.br` confirmed active as platform owner.
- `teste@teste.com.br` confirmed active with Enterprise billing status.
- The originally requested weak test password was rejected by the password policy. The test user was provisioned with the stronger operational password already authorized by the operator.

## Database

`npm run db:migration:status` inside the API container:

- pending: `0`
- applied: `19`
- total: `19`

## Production Check

`npm run production:check` inside the API container:

- ok: `true`
- `db:migration:validate`: `ok`
- `check:production-image`: `ok`
- issues: none
- warning: `SECRET_ROTATION_ATTESTATION_MISSING`

Local `npm run production:check` outside the container is not authoritative because the local shell does not contain production runtime envs. The authoritative check is the container check above.

## Local Validation

Commands executed on the current checkout:

- `npm run typecheck`: passed
- `npm run lint`: passed
- `npm run build`: passed
- `npm run test`: passed (`29` files, `84` tests)
- `npm --prefix backend run typecheck`: passed
- `npm --prefix backend run build`: passed
- Backend focused critical tests: passed (`13` files, `153` tests)
- `npm run verify:production-bundle`: passed
- Static frontend mock fixture imports were removed from production stores.
- Legacy `MockProvider` dead code was removed; the DataProvider now documents and exposes only the official REST API provider.
- `npm run smoke:version`: passed, expected build `cd99c3a11f2f`
- `npm run smoke:public`: passed (`21/21`)
- `npm run audit:routes`: passed (`68` routes, `0` findings)
- `npm run security:secrets`: passed
- `npm run db:migration:validate`: passed (`19` migrations valid)
- `npm audit --omit=dev`: passed, `0` vulnerabilities
- `npm --prefix backend audit --omit=dev`: passed, `0` vulnerabilities

## Runtime Secret Inventory

`npm run security:runtime-inventory` inside the API container:

- `rotationGateOk`: `false`
- `requiredConfiguredEnvKeys`: `32`
- `requiredMissingEnvKeys`: `0`
- `optionalConfiguredEnvKeys`: `0`
- `optionalMissingEnvKeys`: `3`
- `N8N_WEBHOOK_SECRET`: present
- active scopes requiring rotation attestation:
  - `ai-providers`
  - `core`
  - `email`
  - `meta-whatsapp`
  - `n8n`
  - `oauth`
  - `observability`
  - `stripe`
  - `twilio`
  - `web-push`

Provider-specific fallback/alternate envs still absent in the runtime inventory:

- `GOOGLE_SPEECH_API_KEY`
- `GOOGLE_TTS_API_KEY`
- `TWILIO_API_KEY_SID`
- `TWILIO_API_KEY_SECRET`

These are not counted as required missing runtime keys. Current configured providers cover the active runtime path; the formal blocker remains rotation attestation for the enabled scopes, not missing mandatory envs.

## Route Audit Follow-Up

Authenticated route audit was rerun against production with an operational credential held only in process memory.

- The audit script validates final dashboard navigation, local auth state, and an observed `200` login response.
- The script now blocks service workers during the audit to avoid stale-cache artifacts and ignores the expected Playwright service-worker warning.
- Authenticated and Admin Master routes now navigate through browser history after login, matching real SPA navigation instead of forcing a full application reload on every route.
- This avoids turning route coverage into an unintended backend load test while still detecting route errors, console errors, broken UI states, secret-like text, auth redirects, and failed network responses.
- Final route audit result: passed with `0` findings and `0` blocking findings.
- Routes covered: `1` marketing route, `5` public app routes, `43` authenticated routes, and `19` Admin Master routes.
- Bad routes: `0`.

Focused checks after the fix:

- `node --check scripts/production-route-audit.mjs`: passed
- `npm --prefix backend run test -- --run tests/app.test.ts tests/scripts.test.ts`: passed (`2` files, `26` tests)
- `npm --prefix backend run typecheck`: passed
- `npm --prefix backend run build`: passed
- `npm run typecheck`: passed
- `npm run build`: passed
- `npm run lint`: passed
- `npm run security:secrets`: passed

Deployment follow-up:

- Commit `d07b773` is deployed to the API and frontend containers.
- Public API checks after deploy: `/api/health`, `/api/live`, `/api/ready`, and `/api/version` returned `200`.
- Container `npm run production:check`: passed with only the existing `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Container `npm run db:migration:status`: pending `0`, applied `19`.
- A public authenticated-error check against `/api/auth/me` from `https://app.dz23.com.br` returned `401` with `Access-Control-Allow-Origin` and credentials headers present.
- `npm run smoke:public` after deploy: passed (`21/21`).

## Dead Code And Mock Cleanup Follow-Up

Commits `c205f71`, `d93a204`, and `e22b6a4` are deployed. The active API and frontend containers both use image tag `e22b6a4ba18c97df7b4eec0250d3a0b82c2ccd87`.

Removed from the production frontend code path:

- legacy `src/services/providers/MockProvider.ts`
- static `@/mocks/sofia-data` imports from `src/stores/inboxStore.ts`
- static `@/mocks/sofia-data` imports from `src/stores/pipelineStore.ts`
- stale hook documentation that still described the MockProvider as an active architecture path

Additional stale mock/debug references removed after the cleanup:

- legacy mock-mode comments in `src/components/platform-admin/PlatformGate.tsx`
- stale auth bridge comments in `src/contexts/AuthContext.tsx`
- stale API config comments in `src/lib/api.ts`
- stale hook comments in `src/services/hooks/useContacts.ts`
- stale module/report service comments that described local mock adapters as active runtime behavior

Post-deploy checks:

- Public API checks after deploy: `/api/health`, `/api/live`, `/api/ready`, and `/api/version` returned `200`.
- `/api/version` returned `200` after the `e22b6a4` redeploy.
- Container `npm run production:check`: passed with only the existing `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Container `npm run db:migration:status`: pending `0`, applied `19`.
- `npm run smoke:public`: passed (`21/21`).
- `npm run audit:routes`: passed after deploy (`68` routes, `0` findings).

Transient note:

- A route audit executed during the rolling deployment briefly reported CORS failures on `/api/whatsapp`.
- Direct preflight checks after the deployment returned `204` with `Access-Control-Allow-Origin` for `/api/whatsapp`, and the rerun route audit passed with `0` findings.

## Go-Live Gate

`npm run go-live:validate` is intentionally still failing closed at the secret rotation attestation step.

Missing attestation scopes:

- `ai-providers`
- `core`
- `email`
- `meta-whatsapp`
- `n8n`
- `oauth`
- `observability`
- `stripe`
- `twilio`
- `web-push`

Required attestation envs are not set:

- `SECRET_ROTATION_ATTESTED_AT`
- `SECRET_ROTATION_ATTESTED_SCOPES`

Do not set these variables until provider-side rotation has actually been completed.

## Current Decision

The platform is operational in the validated runtime. It is not yet formally cleared as "100% public go-live secure" because the secret rotation attestation gate is still open. This is a governance/security blocker, not an application runtime blocker.

## 2026-07-09 Final Validation Follow-Up

Latest code validation was executed after wiring the remaining workspace modules to the official REST API, regenerating OpenAPI, and removing migration-count hardcoding from backend tests.

Code changes validated:

- OpenAPI artifact regenerated with `114` documented paths.
- Migration status tests now derive expected migration count from the SQL migration directory instead of a stale hardcoded number.
- CLI script tests now derive expected migration count from the same source.

Frontend validation:

- `npm run frontend:validate`: passed.
- Frontend check summary: lint passed, typecheck passed, production build passed, production bundle verification passed.
- Frontend coverage run: `29` test files passed, `86` tests passed.
- Frontend `npm audit --omit=dev`: `0` vulnerabilities.

Backend validation:

- `npm run backend:validate`: passed.
- Backend typecheck: passed.
- Backend lint: passed.
- Backend build: passed.
- `npm --prefix backend run openapi:validate`: passed, `pathCount = 114`.
- Backend coverage run: `97` test files passed, `856` tests passed.
- Backend coverage summary: statements `70.44%`, branches `62.89%`, functions `71.88%`, lines `70.67%`.
- Backend `security:secrets`: passed, no versioned secrets detected.
- Backend `env:validate:examples`: passed, `4` example files validated.
- Backend `db:migration:validate`: passed, `20` migrations valid.
- Backend `npm audit --omit=dev`: `0` vulnerabilities.

Additional focused validation:

- Backend migration/script focused tests passed after the migration-count fix.
- Full backend suite was also split into controlled groups before the full coverage run; all `97` backend test files passed in grouped execution.
- `npm run security:rotation` on the local checkout passed with no missing scopes. The authoritative production runtime still must be checked after deploy because local shell envs are not equivalent to Coolify runtime envs.

Current source changes pending publication:

- `backend/docs/openapi/dz23-api-1.0.openapi.json`
- `backend/tests/database.test.ts`
- `backend/tests/scripts.test.ts`

Publication and production validation:

- Commit `96589ee` published to `main`.
- API container image deployed: `ilpq1qfz496ec30yng1eg14g:96589eee57aa502133f5a330f0284365db9707fc`.
- Frontend container image deployed: `lplf1bpjzgj7rb5ksyp6c1p3:96589eee57aa502133f5a330f0284365db9707fc`.
- Public checks after deploy:
  - `https://api.dz23.com.br/api/health`: `200`
  - `https://api.dz23.com.br/api/live`: `200`
  - `https://api.dz23.com.br/api/ready`: `200`
  - `https://api.dz23.com.br/api/version`: `200`
  - `https://api.dz23.com.br/api/billing/plans`: `200`
  - `https://dz23.com.br`: `200`
  - `https://app.dz23.com.br`: `200`
- Container `npm run production:check`: passed with no issues and the existing formal `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Container `npm run db:migration:status`: pending `0`, applied `20`, total `20`.
- `npm run smoke:public`: passed `21/21`.
- `npm run smoke:e2e:prod`: passed `4/4` using operational credentials through a temporary local password file removed immediately after execution.
- E2E covered login, `/api/auth/me`, `/api/auth/sessions`, core routes, billing/license dashboard, checkout redirect, controlled portal state, marketplace persistence, and logout.

## 2026-07-09 Self-Service Checkout Correction

Code changes validated:

- Public paid checkout contract now accepts `enterprise` in the same Stripe-backed provisioning path as other paid self-service plans when the Enterprise Stripe product/price ids are configured.
- Stripe `checkout.session.completed` provisioning no longer rejects Enterprise checkout metadata; only `starter` remains excluded from Stripe webhook provisioning because Starter uses the free signup path.
- The stale REST-mode auth context message saying public signup was disabled was replaced with guidance to the official checkout flow.
- Starter remains free and non-Stripe through `/api/billing/starter/signup`.

Validation:

- Frontend typecheck: passed.
- Backend typecheck: passed.
- Frontend lint: passed.
- Frontend production build: passed.
- Frontend full test suite: `29` files passed, `88` tests passed.
- Frontend focused billing tests: `17` tests passed.
- Backend lint: passed.
- Backend build: passed.
- Backend focused billing test suite: `35` tests passed.
- Backend critical suites passed: `billing-services`, `stripe-node-gateway`, `production-smoke-test`, `account-flows-backend`, `meta-whatsapp-cloud-api`, `sofia-enterprise` (`82` tests).
- Backend `db:migration:validate`: passed, `20` migrations valid.
- `npm run security:secrets`: passed, no versioned secrets detected.
- Root `npm audit --omit=dev`: `0` vulnerabilities.
- Backend `npm audit --omit=dev`: `0` vulnerabilities.

Notes:

- Local `npm --prefix backend run production:check` was executed without Coolify production env and failed for missing runtime variables. The authoritative `production:check` must be rerun inside the deployed API container after this commit is deployed.
- Enterprise public checkout will only be operational if `STRIPE_PRODUCT_ENTERPRISE`, `STRIPE_PRICE_ENTERPRISE_MONTHLY`, and `STRIPE_PRICE_ENTERPRISE_YEARLY` are present in the runtime and seeded into billing plans.

## Self-Service Plan Flow Follow-Up - Commit pending

Frontend plan CTAs were aligned with the self-service SaaS rule:

- Starter remains routed to `/checkout?plan=starter&cycle=monthly` for free workspace activation.
- Enterprise no longer routes to a sales/contact anchor from Landing or Plans.
- Enterprise CTA is now `Ativar Enterprise` and uses the checkout path like other automatic plans.
- Checkout unavailable messaging no longer instructs the user to talk to sales as the main path.
- The remaining contact links are support/help fallbacks, not required activation steps.

Validation after the change:

- `npm run typecheck`: passed.
- `npm run lint`: passed.
- `npm run build`: passed.
- `npm run test -- billing-api-client checkout-page.helpers`: passed (`2` files, `17` tests).
- Static scan for `Falar com vendas`, `Contato Enterprise`, `comercializado sob consulta`, and `Ativar com vendas` in frontend plan/checkout surfaces: no matches.

Runtime caveat:

- API and frontend were confirmed deployed on commit `59eaac4396d669650ba7b8e1964a43ec23d728bb` before this UI follow-up.
- API readiness is connected for database, Redis, storage, Qdrant/AI Memory, membership, companies, account flows and billing.
- Container migration status: pending `0`, applied `20`, total `20`.
- Container `npm run production:check`: passed with only `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Enterprise checkout is code-enabled, but public billing plan data still needs valid Enterprise Stripe product/price envs and a billing plan seed before Enterprise paid checkout can create a real Stripe session in production.

## Self-Service Plan Flow Deployment - Commit `ea9f86a`

Commit `ea9f86a8bb7a35c73bfce5959efc31c11669d883` was pushed and deployed to API and frontend containers.

Runtime evidence after deploy:

- API container image: `ilpq1qfz496ec30yng1eg14g:ea9f86a8bb7a35c73bfce5959efc31c11669d883`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:ea9f86a8bb7a35c73bfce5959efc31c11669d883`.
- Public API checks returned `200`: `/api/health`, `/api/live`, `/api/ready`, `/api/version`.
- `/api/ready` confirmed connected database, Redis, storage, Qdrant/AI Memory, account flows, users, sessions, membership, companies and billing.
- Container `npm run production:check`: passed with no issues and only the existing `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- Container `npm run db:migration:status`: pending `0`, applied `20`, total `20`.
- `npm run smoke:public`: passed `21/21`.

Code validation before deploy:

- `npm run typecheck`: passed.
- `npm run lint`: passed.
- `npm run build`: passed.
- `npm run test`: passed (`29` files, `88` tests).
- `npm run security:secrets`: passed.

Self-service behavior now deployed:

- Starter activates through the free checkout/signup path.
- Professional, Business and Enterprise use checkout paths instead of a mandatory sales-contact path.
- Checkout fallback copy points to retry/support, not sales dependency.

Remaining configuration caveat:

- Enterprise checkout remains fail-closed until valid Enterprise Stripe product/price envs are configured and `npm run billing:plans:seed` is rerun in the API container. The UI no longer blocks Enterprise by design, but Stripe cannot create a paid session for a plan without persisted price IDs.

## 2026-07-09 Sofia/Meta WhatsApp Closeout - Commit `08fc0b1`

Runtime correction applied directly in Coolify-managed API env, with an env backup created before modification:

- API container image: `ilpq1qfz496ec30yng1eg14g:08fc0b1a1d38d75966ed63a6f7bea2752b3363db`.
- Public API checks returned `200`: `/api/health`, `/api/ready`, `/api/version`.
- Container `npm run production:check`: passed with no issues and the existing `SECRET_ROTATION_ATTESTATION_MISSING` warning.
- The API runtime had a stale Meta app id paired with a valid current WhatsApp system-user token.
- `META_APP_ID`, `META_APP_SECRET`, and `WHATSAPP_APP_SECRET` were aligned to the current Meta app used by the active token.
- Token debug now validates against the current Meta app and includes the required WhatsApp scopes.
- WhatsApp Business Account subscription was created for the current app; `subscribed_apps` is no longer empty.
- WhatsApp phone number is connected to Cloud API and code verification is `VERIFIED`.

Sofia/WhatsApp validation:

- Direct WhatsApp Cloud API text send to the operational test recipient returned `200`.
- Signed Meta webhook smoke against `POST /api/webhooks/meta/whatsapp` returned `200`.
- Webhook response reported `dispatch.queued = 1`, `dispatch.failed = 0`, and `received = true`.
- Sofia conversation audit recorded inbound `received` and outbound `answered`.
- Invalid Meta webhook signature still returns `401`.
- Webhook verification with the correct verify token returns the challenge; wrong token returns `403`.

Frontend/API validation after the Meta correction:

- `npm run smoke:public`: passed `21/21`.
- Production E2E with operational credentials: passed `4/4`.
- E2E covered login, API session checks, core routes, billing/license dashboard, Stripe checkout redirect path, controlled portal state, marketplace activation persistence, refresh, and logout.
- Playwright artifacts were removed after the authenticated E2E run.
- `npm run frontend:validate`: passed after the Meta runtime correction.
- Frontend coverage run: `29` files passed, `88` tests passed.
- Frontend `npm audit --omit=dev`: `0` vulnerabilities.
- `npm run backend:validate`: passed after the Meta runtime correction.
- Backend coverage run: `97` files passed, `859` tests passed.
- Backend coverage summary: statements `70.51%`, branches `62.97%`, functions `71.94%`, lines `70.74%`.
- Backend OpenAPI validation: passed, `pathCount = 114`.
- Backend `security:secrets`: passed, no versioned secrets detected.
- Backend `env:validate:examples`: passed, `4` example files validated.
- Backend `db:migration:validate`: passed, `20` migrations valid.
- Backend `npm audit --omit=dev`: `0` vulnerabilities.

Remaining formal go-live security caveat:

- `SECRET_ROTATION_ATTESTATION_MISSING` remains the only production-check warning.
- Do not set `SECRET_ROTATION_ATTESTED_AT` or `SECRET_ROTATION_ATTESTED_SCOPES` until real provider-side rotation/revocation has been completed.
