# Secret Rotation Go-Live Runbook

This runbook tracks secrets that must be rotated before public go-live because
setup values were shared outside the secret manager during implementation.

Never paste secret values into this document, Git, tickets, screenshots or chat.
Record only logical names, locations and validation evidence.

## Rotation Rules

- Rotate secrets in the provider dashboard first.
- Update only the Coolify/runtime secret store after rotation.
- Restart or redeploy only the services that consume the changed secret.
- Revoke the previous secret after the new one is validated.
- Run the validation command or endpoint listed below.
- Keep a private operator note outside Git with rotation timestamp and operator.

## Required Rotation Checklist

| Logical secret | Rotate in | Runtime variable names | Services to restart/redeploy | Validation after rotation | Status |
| --- | --- | --- | --- | --- | --- |
| Stripe API secret | Stripe Dashboard | `STRIPE_SECRET_KEY` | API | `GET /api/billing/plans`, authenticated checkout smoke, `POST /api/webhooks/stripe` signed fixture | pending |
| Stripe webhook secret | Stripe Dashboard webhook endpoint | `STRIPE_WEBHOOK_SECRET` | API | signed webhook accepted, invalid signature rejected, duplicate event idempotent | pending |
| Meta app secret | Meta Developers app settings | `META_APP_SECRET`, `WHATSAPP_APP_SECRET` | API | Meta webhook signed POST accepted, invalid signature rejected | pending |
| Meta WhatsApp permanent access token | Meta Business / WhatsApp system user token | `WHATSAPP_ACCESS_TOKEN` | API | outbound WhatsApp text smoke, media fetch smoke if enabled | pending |
| Meta WhatsApp verify token | Operator-generated runtime value | `WHATSAPP_VERIFY_TOKEN`, optionally `META_VERIFY_TOKEN` | API | webhook GET challenge with correct token succeeds, wrong token returns 403 | pending |
| Evolution API key | Evolution API admin | `EVOLUTION_API_KEY` | API | Evolution status/test-message smoke through backend | pending |
| Evolution webhook secret | Operator-generated runtime value | `EVOLUTION_WEBHOOK_SECRET` | API and Evolution webhook config | Evolution webhook with correct header accepted, missing/invalid rejected | pending |
| DeepSeek key | DeepSeek Console | `DEEPSEEK_API_KEY` | API | Sofia text smoke with the primary provider | pending |
| Ollama Cloud key | Ollama Cloud account | `OLLAMA_API_KEY` | API | Sofia text smoke with the fallback provider | pending |
| Google OAuth client secret | Google Cloud Console | `GOOGLE_CLIENT_SECRET` | API | OAuth callback smoke with Google login in staging | pending |
| Resend API key | Resend Dashboard | `RESEND_API_KEY`, `SMTP_PASSWORD` when using SMTP bridge | API | first-access e-mail smoke, password-reset request generic response | pending |
| SMTP credential | SMTP provider dashboard | `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | API | e-mail smoke to controlled recipient; sender domain verified | pending |
| MinIO access key | MinIO console | `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` | API | `/api/ready` storage connected, put/get/delete internal object smoke | pending |
| Qdrant API key | Qdrant dashboard, if auth enabled | `QDRANT_API_KEY` | API | `/api/ready` aiMemory connected, Sofia memory smoke | pending |
| Internal service token | Operator-generated runtime value | `INTERNAL_SERVICE_TOKEN` | API and any internal clients | internal route smoke from allowed network; public route blocked | pending |
| JWT signing secret | Operator-generated runtime value | `JWT_SECRET`, `JWT_SECRET_PREVIOUS` (fiscal worker only, during the change) | API and workers; forces old sessions invalid if changed; **also encrypts every key saved in Integrações** | login, refresh, logout smoke; old tokens rejected; issuer keys reopened (see "Changing JWT_SECRET") | pending |
| VAPID keys | Web Push key generation | `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | API/frontend if push enabled | push subscription smoke if module is enabled | pending |
| Grafana API token | Grafana Cloud | `GRAFANA_API_TOKEN` | API/observability jobs if used | observability status read succeeds; dashboards do not expose secrets | pending |
| PostHog token | PostHog project settings | `POSTHOG_KEY`, server-side key if used | Frontend/API depending on key type | event ingestion smoke; public key only in frontend | pending |

## Validation Commands

Run after the relevant services have been restarted or redeployed:

```bash
npm run security:rotation-plan
npm run production:check
npm run security:rotation
npm run db:migration:status
API_BASE_URL=https://api.dz23.com.br npm run production:smoke
```

Run the inventory and rotation commands inside the deployed API runtime when
making a production go-live decision. A local developer shell with no production
env loaded can legitimately report `requiredScopes: 0` and
`rotationGateOk: true`; that only proves the empty shell has no configured
secrets, not that production has been rotated.

`npm run security:rotation-plan` prints a sanitized operator plan for the
current runtime. It lists active scopes, env names, rotation location, restart
target and validation command, but never prints secret values. Use it before
starting provider-side rotation to avoid rotating the wrong integrations.

`npm run security:rotation` never reads or prints secret values. It only checks
whether the runtime has configured provider scopes that require rotation
attestation after the known implementation-time exposures.

`npm run security:runtime-inventory` separates two concerns:

- `attestation.missingScopes`: configured scopes that still require real
  rotation attestation.
- `requiredMissingEnvKeys`: env names that are required for the active runtime
  mode but absent.

Inactive alternatives are not blockers merely because their env names exist in
the catalog. For example, Resend does not require SMTP, and a configured Sentry DSN does not require Grafana/PostHog.
If any of those absent alternatives become enabled or configured later, their
secrets enter the rotation scope for that runtime.

## Security Blocker Classification

Use this classification for go-live communication. Do not reduce security by
calling a configured production secret optional just because the integration is
not on the happy-path demo.

| Classification | Scope | Rule |
| --- | --- | --- |
| Obligatory before unrestricted public go-live | Every configured production runtime secret scope reported by `security:rotation` | Rotate in the owner provider/service, update Coolify/runtime, validate, revoke old values, then attest exact scopes. |
| Obligatory before paid go-live | `core`, `stripe` and any active e-mail/customer onboarding secret | Paid users must not depend on unrotated payment, identity, provisioning or notification secrets. |
| Obligatory when launch channel | `meta-whatsapp`, `evolution` and `ai-providers` when configured for the launch flow | Rotate and validate the exact provider/channel used by Sofia/WhatsApp. |
| Deferrable with documented product decision | Enterprise price envs | Deferrable only if Enterprise stays manual/custom and automatic checkout remains unavailable. |
| Optional until enabled/configured | Inactive provider alternatives and future integrations with no runtime secret present | Do not count absent fallback keys as blockers, but rotate immediately if the key is later configured. |

Correct attestation requires private evidence outside Git: provider rotation
time, operator, scopes, validation performed, old-value revocation and affected
service restart/redeploy. The attestation envs are not secrets, but they must
not be invented to make the gate pass.

After rotating and revoking old provider secrets, set these non-secret runtime
attestation variables in Coolify:

```bash
SECRET_ROTATION_ATTESTED_AT=placeholder-rotation-iso-timestamp
SECRET_ROTATION_ATTESTED_SCOPES=placeholder-comma-separated-rotated-scopes
```

Use only the scopes that were actually rotated, or `all` when the private
operator checklist confirms every enabled provider secret has been rotated and
old values have been revoked. For the final go-live gate, set:

```bash
REQUIRE_SECRET_ROTATION_ATTESTATION=placeholder-true-after-rotation
```

With that flag enabled, `npm run production:check` fails if required rotation
attestation is missing. Without it, the same condition is reported as a warning
so staging can keep running while rotation is being completed.

When validating the public site and final domains:

```bash
API_BASE_URL=https://api.dz23.com.br \
SMOKE_PUBLIC_SITE_URLS=https://app.dz23.com.br,https://www.dz23.com.br,https://dz23.com.br \
npm run production:smoke
```

Authenticated smoke must receive credentials only through the local execution
environment. Do not paste passwords, access tokens, refresh tokens or cookies in
the terminal transcript.

For the final public release attempt, prefer the root go-live gate. It refuses
to start without `AUTH_EMAIL`, `AUTH_PASSWORD`, `SECRET_ROTATION_ATTESTED_AT`
and `SECRET_ROTATION_ATTESTED_SCOPES`, forces
`REQUIRE_SECRET_ROTATION_ATTESTATION=true`, runs `release:validate`, checks
production readiness, checks migration status and executes the public plus
authenticated production smoke:

```bash
npm run go-live:validate
```

By default, `go-live:validate` delegates required scope detection to
`security:rotation`, which derives active scopes from the runtime envs that are
actually configured. Optional integrations such as Evolution or Qdrant become
required only when their secret envs are present. If the operator wants a fixed
release scope set, define `GO_LIVE_REQUIRED_ROTATION_SCOPES` explicitly in the
secure operator shell.

The rotation scopes that apply to the current product are:

- `ai-providers`
- `core`
- `email`
- `evolution` (when configured)
- `meta-whatsapp`
- `oauth`
- `observability`
- `stripe`
- `web-push`

Prefer explicit scopes in `SECRET_ROTATION_ATTESTED_SCOPES`, for example:
`ai-providers,core,email,meta-whatsapp,oauth,observability,stripe,web-push`.
Use the special value `all` only for a controlled operator run where the private
checklist confirms every enabled provider secret has been rotated and all old
values have been revoked.

## Go-Live Gate

Do not declare DZ23 public go-live ready until:

- every `pending` item required by enabled modules is marked rotated in the
  private operator checklist;
- old provider secrets have been revoked;
- `SECRET_ROTATION_ATTESTED_AT` and `SECRET_ROTATION_ATTESTED_SCOPES` are set
  for all enabled scopes;
- `REQUIRE_SECRET_ROTATION_ATTESTATION=true` is enabled and
  `npm run production:check` still passes;
- `npm run security:secrets` reports no versioned secrets;
- `npm audit --omit=dev` reports no vulnerabilities;
- public smoke is green for API, app, `www` and apex domains;
- authenticated smoke validates login, `/me`, `/sessions`, checkout, Sofia,
  refresh and logout.

## Changing JWT_SECRET

`JWT_SECRET` also encrypts the credentials saved in Integrações. After a change, a key saved with the old value no longer opens.

1. Set the new `JWT_SECRET` in the API and in every worker. In the fiscal worker (`worker:fiscal`) also set `JWT_SECRET_PREVIOUS` to the old value.
2. Run `npm run worker:fiscal -- --once --force --job=preparar-emissor` (production compose:
   `run --rm dz23-worker-fiscal node dist/api/src/scheduler/fiscal.main.js --once --force --job=preparar-emissor`). The key of each issuer account created by DZ23 is encrypted again with the
   new secret (same key, nothing is replaced in the issuer) and its notice address is configured again.
3. The run must end without `EMISSOR_CHAVE_ILEGIVEL`. A company that still shows it connected the issuer with its own key: it informs the key again.
4. Remove `JWT_SECRET_PREVIOUS` from the environment.
5. Every other key saved in Integrações (Focus NFe, Meta, Asaas and so on) must be informed again by the company: only the issuer accounts are
   encrypted again here.

The running fiscal worker does the same by itself within minutes of step 1 (500 companies a minute); step 2 only makes it immediate and configures every
notice address at once. Until the key is encrypted again, the screen says that the issuer needs attention and nothing is replaced. Setting the old secret back also restores everything.
