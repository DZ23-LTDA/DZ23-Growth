# DZ23 browser matrix and authenticated E2E artifact hardening

Date: 2026-09-04 UTC

## Scope

The exact production release `a87d53ba6b28cfbbc701a668370ea423e3921524`
was exercised with Playwright's current bundled Chromium, Firefox and WebKit
engines. Every engine used the same public frontend/API and the same protected
QA roles.

## Harness defect found

`playwright.config.ts` already declared all three desktop engines, but
`scripts/e2e-authenticated-users.mjs` rejected Firefox and WebKit. That made the
browser-matrix requirement impossible to prove through the secure production
wrapper.

After enabling both engines, the first run exposed two portability issues in
the diagnostic collector:

- Firefox and WebKit use `NS_BINDING_ABORTED` and `Load request cancelled` for
  fetches cancelled by page navigation, while the collector recognized only
  Chromium's `net::ERR_ABORTED`;
- Google Identity Services emits engine-specific warnings from its own
  `accounts.google.com/gsi/` iframe. The exclusions are constrained to Firefox
  or WebKit and to the known Google messages; application CSP/page errors and
  HTTP 5xx responses remain fatal.

One Firefox operator attempt also timed out before emitting the login request.
It was not counted as a pass. A clean repetition passed 3/3 before the complete
matrix was run.

## Sensitive artifact incident and remediation

The timeout revealed that Playwright's failure snapshot recorded the QA
password field value under the repository's ignored `test-results/` and
`playwright-report/` directories.

Containment and correction:

- both local generated directories were checked and each contained one file
  with the QA secret;
- both directories were removed immediately;
- the operator QA password was rotated through the real Argon2 credential
  service to password version 30;
- the replacement remains only in the protected local password file;
- the authenticated wrapper now creates both result and HTML report directories
  under a unique operating-system temporary directory;
- the wrapper recursively removes that directory after success, failure or
  child-process startup error;
- no password, hash or replacement value was printed or committed.

## Final browser matrix

Command scope: authenticated owner journey, authenticated operator journey and
adversarial cross-tenant boundary for each engine.

| Engine | Owner journey | Operator/RBAC journey | Cross-tenant boundary |
|---|---:|---:|---:|
| Chromium | PASS | PASS | PASS |
| Firefox | PASS | PASS | PASS |
| WebKit | PASS | PASS | PASS |

Final result: 9/9 PASS in production.

The wrapper additionally reported:

- `E2E_EXIT=0`;
- repository `test-results` directory absent after completion;
- repository `playwright-report` directory absent after completion.

Frontend typecheck passed. ESLint passed with zero errors and one pre-existing
generated Expo warning outside this change.

## Boundaries

This proves password login, dashboard access, owner/admin authorization,
operator denial, license/checkout authorization, logout token removal and the
tested cross-tenant read/write boundaries in all three engines. It does not
claim a real Google OAuth popup lifecycle in Firefox or Safari; that provider
lifecycle requires its own external-provider evidence.
