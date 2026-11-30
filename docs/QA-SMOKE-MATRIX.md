# DZ23 QA Smoke Matrix

Last updated: 2026-07-15.

This matrix maps final user-facing paths to the safest current automated
evidence. It intentionally avoids secrets, payment URLs, provider payloads,
tokens, cookies and raw credential values.

| Path | User expectation | Automated check | Current status | Blocker / gap |
| --- | --- | --- | --- | --- |
| Public landing `/` | Page loads, Starter is self-service, no old sales-handoff CTA for Starter. | `e2e/smoke.spec.ts` public self-service check; `npm run smoke:public` HTML/cache/security smoke. | Covered by non-mutating E2E/static smoke. | Browser-rendered production run still depends on public availability at test time. |
| Public pricing aliases `/pricing`, `/precos` | Legacy/public pricing URLs resolve to the public pricing section instead of falling through to an app route or sales handoff. | `e2e/smoke.spec.ts` public self-service check. | Covered for `/pricing`; `/precos` uses the same router alias. | Static production route audit script still lists the canonical checkout paths only. |
| Registration `/auth/register` | User sees Starter free and paid checkout options without mandatory seller contact. | `e2e/smoke.spec.ts` public self-service check; `src/pages/auth/RegisterPage.test.tsx`. | Covered for copy and route intent. | Enterprise button availability depends on `/api/billing/plans` checkout configuration. |
| Login `/auth/login` | Login page renders without auto-auth and can use real credentials when provided securely. | `e2e/smoke.spec.ts` login render; `e2e/authenticated-users.spec.ts`; `npm run smoke:e2e:users`. | Covered structurally; real login requires operator password files. | `E2E_ADMIN_PASSWORD_FILE` and `E2E_TEST_PASSWORD_FILE` are required for real auth execution. |
| Auth API session flow | Operator can log in, read `/me`, list sessions, refresh, logout and receive `401` from `/me` after logout without exposing tokens/cookies. | `node scripts/authenticated-production-smoke.mjs`. | Covered by fail-closed API smoke when operator envs are supplied. | Requires `AUTH_SMOKE_EMAIL`, `AUTH_SMOKE_PASSWORD_FILE` or `AUTH_SMOKE_PASSWORD`, and explicit checkout confirmation. |
| Starter checkout `/checkout?plan=starter&cycle=monthly` | Free signup form, no payment/card, no sales handoff, submits only when user intentionally creates workspace. | `e2e/smoke.spec.ts` public self-service check; optional gated signup test with `E2E_RUN_PUBLIC_SIGNUP=true`; `src/pages/CheckoutPage.test.tsx`. | Non-mutating copy/form check covered. | Full Starter creation mutates production data and must stay opt-in. |
| Professional checkout `/checkout?plan=professional&cycle=monthly` | Public user can start paid checkout when provider price is configured. | `e2e/smoke.spec.ts` public self-service check; `e2e/authenticated-users.spec.ts` admin/operator checkout authorization; `npm run smoke:public:safe`; `node scripts/authenticated-production-smoke.mjs`. | Covered without payment submission in browser/public checks; API smoke creates only a controlled checkout session when explicitly confirmed. | Real provider payment/webhook proof remains outside frontend E2E and this smoke. |
| Business checkout `/checkout?plan=business&cycle=monthly` | Same automatic checkout model as Professional when configured. | `src/features/billing/checkoutEligibility.test.ts`; billing plans API in `npm run smoke:public:safe`. | Covered at eligibility/API level. | Add browser smoke if Business becomes launch-critical. |
| Enterprise checkout `/checkout?plan=enterprise&cycle=monthly` | Automatic only if real Enterprise price/env is configured; otherwise fail closed honestly. | `src/features/billing/checkoutEligibility.test.ts`; billing plans API in `npm run smoke:public:safe`. | Covered at eligibility/API level. | Product/runtime decision still required if Enterprise must be self-service at launch. |
| Dashboard `/dashboard` | Authenticated admin and common user reach dashboard. | `e2e/authenticated-users.spec.ts`; `npm run smoke:e2e:users`. | Covered when secure password files are provided. | Real run skipped when local password files are absent. |
| Admin Master `/admin-master/overview` | Admin can access; common test user is blocked and not platform owner. | `e2e/authenticated-users.spec.ts`. | Covered when secure password files are provided. | Backend role/data mismatch would surface only in real authenticated run. |
| Billing/license `/planos` | Users see current license/plan context and Enterprise assignment for the common test user. | `e2e/authenticated-users.spec.ts`; billing plans API in `npm run smoke:public:safe`; focused unit tests for billing features. | Covered when secure password files are provided. | Real license state still depends on production data alignment. |
| CORS/PWA/cache | App/API use exact allowed origins, no wildcard CORS, no stale app shell for HTML/SW. | `npm run smoke:public`; `scripts/public-site-smoke.mjs`. | Covered by public smoke. | CDN/service-worker cache should be rechecked after each deploy. |

## Recommended Final Commands

Run non-secret, non-mutating checks first:

```bash
npm run smoke:public
npm run smoke:public:safe
npm run smoke:e2e:prod -- --dry-run
npm run smoke:e2e:users -- --dry-run
npx playwright test e2e/smoke.spec.ts --project=chromium --reporter=list --grep "login page renders|public self-service"
npm run typecheck
```

Run real authenticated browser checks only with operator-local password files
outside Git. Configure the admin/test password-file environment variables in
the private shell, pointing each one to a local file outside the repository,
then run `npm run smoke:e2e:users`.

Run the authenticated API production smoke only from a private operator shell.
It fails closed before network calls unless these envs are set:

Required environment names:

- `AUTH_SMOKE_API_BASE_URL`: public API base URL.
- `AUTH_SMOKE_APP_BASE_URL`: public app base URL.
- `AUTH_SMOKE_EMAIL`: operator E2E account email.
- `AUTH_SMOKE_PASSWORD_FILE`: absolute path outside the repository.
- `AUTH_SMOKE_TENANT_SLUG`: expected tenant slug.
- `AUTH_SMOKE_COMPANY_SLUG`: expected company slug.
- `AUTH_SMOKE_CHECKOUT_CONFIRM`: expected checkout plan code.

Run `node scripts/authenticated-production-smoke.mjs` only after setting those
values in the private shell environment.

The script prints only sanitized status evidence: token presence booleans,
masked e-mail, plan/checkout availability, redirect host and HTTP statuses. It
does not print passwords, tokens, cookies, checkout ids or payment URLs.

Do not paste credential, token, cookie, payment or provider values into chat,
logs, docs or commits.
