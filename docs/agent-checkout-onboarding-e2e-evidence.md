# CHECKOUT-ONBOARDING-E2E Evidence

Date: 2026-07-15

Scope: public landing, pricing redirect, checkout, Starter signup/onboarding entry, paid checkout entry, billing plan metadata and license guard evidence. No Auth core, billing provider configuration, runtime env, provider secret, real payment, webhook, database migration or production business data was changed.

## Audit Summary

- Public routes audited in source/tests: `/`, `/pricing`, `/checkout`, `/pricing/checkout`, `/checkout/success`, `/checkout/cancel`, `/auth/register`, `/auth/login`, `/onboarding`, `/planos`.
- Backend billing/license endpoints audited in source/tests: `/api/billing/plans`, `/api/billing/starter/signup`, `/api/billing/checkout/public-session`, `/api/billing/checkout/session`, `/api/billing/portal/session`, `/api/license/status`, `/api/license/features`, `/api/license/limits`.
- Starter is modeled as automatic self-service and does not require payment provider metadata.
- Professional and Business are paid checkout plans and are only actionable when `/api/billing/plans` reports real checkout provider metadata for the selected cycle.

## Change Made

- Strengthened `e2e/smoke.spec.ts` public self-service smoke to also prove:
  - Business monthly renders the paid checkout path with `Ir para pagamento`.
  - Enterprise monthly renders `Plano indisponível` and does not expose the paid checkout button when the backend has no active Enterprise checkout price.

## Validation

```bash
npm run test -- src/pages/CheckoutPage.test.tsx src/pages/auth/RegisterPage.test.tsx src/features/billing/checkoutEligibility.test.ts src/services/billing/billing-api-client.test.ts
```

Result: OK, 4 files and 19 tests passed.

```bash
npm run e2e -- --grep "public self-service entry points expose safe Starter and paid checkout paths"
```

Result: OK, 1 Playwright test passed. The smoke covered landing, `/pricing`, Starter checkout, Professional checkout, Business checkout, Enterprise controlled state and `/auth/register`.

```bash
npm run security:secrets
```

Result: OK, no versioned secrets detected.

## Current Status

| Area | Status | Evidence |
| --- | --- | --- |
| Starter public signup path | OK | Unit and E2E coverage confirm free Starter form, no sales handoff copy and no redirect to paid checkout. |
| Professional paid checkout entry | OK | E2E confirms public paid checkout UI; authenticated paid redirect is covered by existing gated real-credential smoke. |
| Business paid checkout entry | OK | E2E now confirms public paid checkout UI for Business monthly. |
| Enterprise without price env | OK controlled | E2E now confirms no payment CTA and controlled unavailable state when Enterprise price is absent. |
| Billing plans/license contracts | OK local/source | Existing unit/backend coverage validates billing plans, checkout metadata, Starter signup and license status/features/limits. |
