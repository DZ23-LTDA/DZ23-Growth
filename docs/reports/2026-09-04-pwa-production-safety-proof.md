# DZ23 PWA production safety proof

Date: 2026-09-04 UTC

## Static/runtime readiness

`npm run pwa:readiness` passed 8/8 against the current source, generated
service worker and production assets:

- valid Portuguese manifest;
- required mobile metadata;
- square and maskable icons with verified PNG dimensions;
- Workbox build contract;
- push worker without a fetch handler;
- generated application worker without API/Auth precache;
- public manifest HTTP 200;
- public `sw.js` HTTP 200 with `Cache-Control: no-cache`;
- public push worker HTTP 200.

## Browser lifecycle

A new authenticated Chromium production test enables service workers and proves
the runtime behavior instead of relying only on source inspection:

1. operator signs in through the real UI and API;
2. the application service worker registers after the deferred production
   schedule;
3. `registration.update()` completes;
4. Workbox creates the expected caches;
5. a hashed static asset is available while the browser is offline;
6. `/api/auth/me` fails closed while offline and is not served from cache;
7. no cached request path starts with `/api` or `/auth`;
8. the operator logs out through the UI;
9. the authentication route unregisters the application service worker;
10. access and refresh tokens are absent from persisted frontend state.

Result: PWA production test PASS, as part of a 4/4 Chromium authenticated run.

## Artifact security

The test is invoked by the hardened authenticated wrapper. Results and HTML
reports are created only under a unique operating-system temporary directory
and removed after completion. The repository contained neither `test-results/`
nor `playwright-report/` after the run.

## Boundaries

This proves the install/update worker lifecycle, safe static offline behavior,
private API fail-closed behavior and logout cleanup. It does not claim that a
push notification was delivered by an external push service; push provider
delivery remains an external lifecycle requiring provider evidence.
