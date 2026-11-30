# DZ23 Production Internal Validation - 2026-07-08

> Documento histórico; o produto atual não inclui n8n, Twilio, ElevenLabs, OpenAI nem voz na Sofia (STT/TTS) (ver `PLANO-MESTRE.md`).

This report records sanitized production evidence gathered from inside the Oracle/Coolify server.
No secret values, tokens, passwords, cookies, hashes, or connection strings are included.

## Runtime

- Server hostname: `coolify-server`
- API container image/build: `06e5420719311ea2e0d598af9352dd63f80effed`
- Frontend container image/build: `06e5420719311ea2e0d598af9352dd63f80effed`
- API public version endpoint: `version=1.0.0`, `build=06e542071931`
- API container: `ilpq1qfz496ec30yng1eg14g-204858614741`
- Frontend container: `lplf1bpjzgj7rb5ksyp6c1p3-205208754347`

## Internal Change Applied

- Removed temporary platform owner runtime envs from the persistent Coolify API env file:
  - `PLATFORM_OWNER_PASSWORD`
  - `PLATFORM_OWNER_CREATE_CONFIRM`
- Corrected the Coolify internal environment-variable source for the API app:
  - deleted persisted `PLATFORM_OWNER_PASSWORD` entries for the API app;
- Backup created before the env change:
  - `/data/coolify/applications/ilpq1qfz496ec30yng1eg14g/.env.bak.20260708T115513Z`
  - `/data/coolify/applications/ilpq1qfz496ec30yng1eg14g/.env.bak.remove-platform-owner-temp.20260708T132652Z`
- Recreated only the API container through the Coolify-managed Docker Compose project so the new env is loaded.
- Confirmed after recreate:
  - `PLATFORM_OWNER_PASSWORD=absent` in API runtime.
  - `PLATFORM_OWNER_CREATE_CONFIRM=absent` in API runtime.
- Confirmed after source correction:
  - `security:runtime-inventory` reports `requiredMissingEnvKeys=0`.
  - `production:check` passes with only `SECRET_ROTATION_ATTESTATION_MISSING`.
- Deployed API image `06e5420719311ea2e0d598af9352dd63f80effed` from commit `06e5420`.
- Added `npm run security:rotation-plan` to the production image so operators can inspect active rotation scope, env presence and validation targets without printing any secret values.
- Added a `production:check` fail-closed gate for forbidden temporary runtime secrets such as `PLATFORM_OWNER_PASSWORD`.
- Confirmed the negative gate in the production container by injecting a temporary process-only env:
  - command exit status: non-zero
  - finding code detected: `ENV_FORBIDDEN_RUNTIME_SECRET`
  - no temporary file left behind after cleanup
- Removed an orphan duplicate API container after the controlled recreate.
- Fixed migration status checksum validation to normalize SQL line endings before hashing. This preserved migration integrity while avoiding false mismatches between LF and CRLF builds.

## Production Checks

- `npm run production:check` inside API container: passed.
- `npm run security:runtime-inventory` inside API container:
  - `requiredScopes=10`
  - `requiredMissingEnvKeys=0`
  - `rotationGateOk=false`
- `npm run security:rotation-plan` inside API container:
  - active scope plan printed with env names and booleans only
  - `requiredMissingEnvKeys=0`
  - no secret values printed
- `npm run db:migration:status` inside API container:
  - `pending=0`
  - `applied=19`
- Public endpoints:
  - `GET /api/health`: 200
  - `GET /api/live`: 200
  - `GET /api/ready`: 200
  - `GET /api/version`: 200
- TLS smoke:
  - `dz23.com.br`: Let's Encrypt valid
  - `www.dz23.com.br`: Let's Encrypt valid
  - `api.dz23.com.br`: Let's Encrypt valid
- Public site smoke:
  - 21/21 checks passed.
- Production route audit:
  - marketing routes: 1
  - public app routes: 5
  - authenticated app routes: 43
  - admin routes: 19
  - findings: 0
  - blocking findings: 0
- E2E smoke:
  - admin user: 4/4 passed.
  - enterprise test user: 4/4 passed.
- Backend production smoke against `https://api.dz23.com.br`: passed.
  - `/api/health`, `/api/live`, `/api/ready`, `/api/version`: 200
  - `/api/billing/plans`: 200
  - `/api/auth/login`: 200
  - `/api/auth/me`: 200
  - `/api/auth/sessions`: 200
  - `/api/license/status`: 200
  - `/api/license/features`: 200
  - `/api/license/limits`: 200
  - `/api/license/check-feature`: 200
  - `/api/sofia/chat`: 200
  - `/api/auth/refresh`: 200
  - `/api/auth/logout`: 200
  - `/api/auth/me` after logout: 401
- License smoke inside API container: passed.
  - Temporary E2E user created and cleaned up.
  - Billing plans returned 4 plans with required limits.
  - Platform owner feature bypass allowed and audit count increased.
  - Stripe checkout session was created.
  - Refresh/logout/post-logout checks passed.
- Meta WhatsApp webhook smoke: passed.
  - Valid GET handshake returned the challenge.
  - Invalid verify token returned 403.
  - Valid signed POST returned 200.
  - Invalid signature returned 401.

## Runtime Inventory

The runtime inventory now shows:

- `core`: configured
- `stripe`: configured
- `meta-whatsapp`: configured
- `ai-providers`: configured with primary providers
- `oauth`: configured
- `email`: configured
- `observability`: configured
- `web-push`: configured
- `requiredMissingEnvKeys=0`

Remaining absent provider-specific env names observed before the inventory semantics fix:

- `GOOGLE_SPEECH_API_KEY`
- `GOOGLE_TTS_API_KEY`

Current production logic still passes because Sofia STT/TTS can use the configured OpenAI/ElevenLabs providers and Twilio has other configured credentials. These missing keys are provider-specific fallback/alternate credentials, not the active runtime blocker observed by `production:check`.

The runtime inventory was updated after this validation to distinguish configured scope rotation from provider-specific active runtime requirements. With OpenAI/ElevenLabs active for Sofia and Twilio API-key mode not active, these absent fallback keys are listed as `present=false` but no longer counted as required missing runtime keys.

## Remaining Go-Live Security Gate

`npm run security:rotation` still fails because formal rotation attestation has not been set for the active scopes:

- `ai-providers`
- `core`
- `email`
- `meta-whatsapp`
- `oauth`
- `observability`
- `stripe`
- `web-push`

Required attestation envs still missing:

- `SECRET_ROTATION_ATTESTED_AT`
- `SECRET_ROTATION_ATTESTED_SCOPES`

This should only be set after real provider-side rotation or explicit operator attestation. Setting it without real rotation would be a false security control.

## Additional Validation Pass

The following checks were re-run on `2026-07-08` after the API and frontend were observed in production. Use `npm run smoke:version` as the authoritative current build check, because documentation/tooling-only commits can redeploy without changing runtime behavior:

- Frontend `npm run typecheck`: passed.
- Frontend `npm run lint`: passed.
- Frontend `npm run build`: passed.
- Frontend `npm run test`: passed, 29 files and 84 tests.
- Frontend `npm run verify:production-bundle`: passed.
- Public `npm run smoke:public`: passed, 21/21.
- Public `npm run smoke:tls`: passed for `www.dz23.com.br`, `dz23.com.br` and `api.dz23.com.br`.
- Public `npm run smoke:version`: passed with normal mode with frontend and API deployed on the same image build.
- Backend `npm --prefix backend run typecheck`: passed.
- Backend `npm --prefix backend run lint`: passed.
- Backend `npm --prefix backend run build`: passed.
- Backend focused tests for production gates, rotation checks and scripts: passed, 3 files and 29 tests.
- Backend focused tests for Meta WhatsApp, Sofia native fallback and channel routing: passed, 1 file and 18 tests.
- Public route audit without authentication: passed with 0 findings across the marketing root and public app routes.
- Authenticated route audit with secure temporary credential file: passed with 0 findings across 1 marketing route, 5 public app routes, 43 authenticated app routes and 19 Admin Master routes.
- An intentionally aggressive authenticated audit pace triggered expected API rate-limit responses (`429`) on a small set of workspace/admin calls. The audit was repeated with human-paced delays and passed with 0 findings, confirming the rate limit did not block normal authenticated navigation.
- The temporary credential file used for the authenticated audit was removed after the run; no password, token or cookie was printed in the report.
- Hardened the production route audit so Playwright navigation timeouts are reported as sanitized `HIGH` findings instead of crashing the audit process.

The full backend suite was started locally but did not produce output within the interactive window and was stopped to avoid leaving a long-running process attached to the desktop session. The targeted backend tests above cover the code paths most directly related to the current go-live gates. Container-side `production:check`, migration status and public smokes remain the authoritative runtime evidence for the deployed API.

## Post-Redeploy Runtime Check

During the automatic Coolify rolling update to commit `6fbe755e83b54934d4a2eea0f59ede5ad52ff26d`, public API checks briefly returned `502` while the replacement container was starting. The new API container then reported `app_startup` with build `6fbe755e83b54934d4a2eea0f59ede5ad52ff26d`, and the following checks passed after stabilization:

- `npm run smoke:version`: passed with exact public API build match for `6fbe755e83b5`.
- `npm run smoke:public`: passed, 21/21.
- API container `npm run production:check`: passed with no issues and the expected `SECRET_ROTATION_ATTESTATION_MISSING` warning only.
- API container `npm run db:migration:status`: `pending=0`, `applied=19`, `total=19`.
- API container `npm run security:runtime-inventory`: `requiredMissingEnvKeys=0`, `rotationGateOk=false` until formal rotation attestation is recorded.

## Current Decision

- Functional production status: operating.
- Frontend/backend integration status: validated.
- Sofia native runtime status: validated by `POST /api/sofia/chat` smoke.
- Internal env correction applied: yes.
- Final public go-live security status: pending formal secret rotation attestation.

## Current Runtime Revalidation - 2026-07-08 21:33 UTC

The following checks were re-run from the production repo and Oracle/Coolify
runtime after the API and frontend were observed on deployed commit
`af641eb9c8bb00cfb5d4e10cdd5241fc10b34fe9`:

- API container image: `ilpq1qfz496ec30yng1eg14g:af641eb9c8bb00cfb5d4e10cdd5241fc10b34fe9`.
- Frontend container image: `lplf1bpjzgj7rb5ksyp6c1p3:af641eb9c8bb00cfb5d4e10cdd5241fc10b34fe9`.
- `npm run smoke:version`: passed with exact public API build match.
- `npm run smoke:public`: passed, 21/21.
- `npm run security:secrets`: passed; no versioned secrets detected.
- Root `npm audit --omit=dev`: passed with 0 vulnerabilities.
- API container `npm run production:check`: passed with no issues and the
  expected `SECRET_ROTATION_ATTESTATION_MISSING` warning only.
- API container `npm run db:migration:status`: `pending=0`, `applied=19`,
  `total=19`.
- API container `npm run security:runtime-inventory`:
  - `rotationGateOk=false`
  - `requiredMissingEnvKeys=0`
  - `requiredConfiguredEnvKeys=32`
  - required attestation scopes still missing: `ai-providers`, `core`,
    `email`, `meta-whatsapp`, `n8n`, `oauth`, `observability`, `stripe`,
    `twilio`, `web-push`.
- API container `npm run security:rotation`: failed closed as expected because
  `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` are not
  set after real provider-side rotation.

This confirms that the application is operational in the currently deployed
runtime, while the remaining public go-live blocker is formal secret rotation
attestation. The attestation must only be set after the corresponding provider
secrets are actually rotated and old values are revoked.

## Backend Go-Live Gate Runtime Fix - 2026-07-08 21:44 UTC

The documentation already referenced `npm run go-live:validate`, but the
production API image did not expose that script in `backend/package.json`.
The backend runtime now includes `go-live:validate` as a production-safe command
compiled to `dist/scripts/go-live-validate.js`.

Validation after deploying commit `021833c6974e5ff9d651eefb04be6e819f30f4e9`:

- `npm run smoke:version`: passed with exact public API build match.
- `npm run smoke:public`: passed, 21/21.
- API container `npm run go-live:validate`: executed successfully as a gate.
  - `production:check`: passed with only the expected rotation warning.
  - `db:migration:status`: `pending=0`, `applied=19`, `total=19`.
  - `security:rotation`: failed closed because formal provider-side rotation
    attestation is still missing.

This proves the remaining go-live failure is no longer a missing script or
runtime tooling gap. It is the intended security gate for unattested provider
secret rotation.
