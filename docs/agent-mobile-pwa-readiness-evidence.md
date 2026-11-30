# Agent Mobile/PWA Readiness Evidence

Date: 2026-07-15.

Scope: audit and advance the mobile/PWA path without creating or claiming a
native Android/iOS app.

## Rules Observed

- No backend, Auth or Billing changes.
- No native app scaffold was created.
- No mocks or placeholder app-store claims.
- No changes to `docs/FINALIZATION-TRACKER.md`.
- Only PWA validation tooling and this evidence file were added.

## Current PWA State

- The web app is the current mobile-compatible surface.
- `index.html` declares viewport, manifest, theme color, Apple touch icon and
  mobile web app metadata.
- `public/manifest.webmanifest` is valid JSON with `display=standalone`,
  `start_url=/`, `scope=/`, `lang=pt-BR`, 512px+ icons and a maskable icon.
- `vite.config.ts` uses `vite-plugin-pwa` to generate `/sw.js`.
- The generated app service worker is scoped to static asset caching; API/Auth
  routes are not cached.
- `public/push-sw.js` is separate and handles only push and notification click
  events. It does not intercept `fetch`.
- `nginx.conf` sets `Cache-Control: no-store` for HTML and `/sw.js`, and long
  immutable cache for versioned static assets.

## Native Mobile State

A v1 é web responsiva/PWA (D12); não há app nativo.

Current conclusion: do not claim native App Store or Play Store readiness. The
safe path is to keep PWA/browser as the immediate mobile surface and build the
native app only after shared contracts/client packages are extracted.

## Change Made

Added `npm run pwa:readiness`, implemented by
`scripts/pwa-readiness-smoke.mjs`.

The smoke validates:

- manifest required fields and icon dimensions;
- `index.html` PWA/mobile metadata;
- Vite PWA config with no API/Auth runtime caching;
- push worker does not intercept fetch;
- generated `dist/sw.js` does not precache API/Auth routes when a build exists;
- public production manifest and service worker availability;
- public `/sw.js` uses `Cache-Control: no-store`.

## Validation Commands

```bash
npm run build
npm run pwa:readiness
npm run test -- src/pwa/registerSW.test.ts
npm run smoke:public
```

## Remaining Native-App Gaps

1. Extract shared API contracts/client package for web and future mobile.
2. Implement secure token storage using platform keychain/keystore.
3. Add mobile auth/session tests and device smoke runbook.
4. Add mobile license/billing/Sofia screens that consume the same backend APIs.
5. Define backend mobile push registration before enabling native push.
6. Add Android/iOS build evidence before any App Store or Play Store claim.

## Decision

PWA readiness is testable and production-oriented. Native mobile remains a
planned delivery stream, not a shipped artifact.
