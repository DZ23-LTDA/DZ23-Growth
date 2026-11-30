# React Router advisory assessment — 2026-07-25

## Advisory

`GHSA-qwww-vcr4-c8h2` marks `react-router >=7.12.0 <8.3.0` as affected by
an RSC-mode CSRF bypass. The upstream advisory explicitly states that the issue
only affects applications using the unstable React Server Components APIs.

## DZ23 exposure

DZ23 is a Vite browser SPA. It uses browser/data-router APIs and does not:

- enable React Server Components;
- import React Router unstable RSC APIs;
- execute React Router server actions;
- expose a React Router RSC request handler.

The vulnerable execution path is therefore absent from the frontend and from
the Node API. Version `7.18.1` remains pinned because downgrading to `7.11.0`
reintroduces multiple applicable open-redirect, XSS, deserialization and denial
of service advisories.

The package manager currently reports the RSC-only advisory because patched
version `8.3.0` is named upstream but is not published in the npm registry as of
this assessment. This is a documented non-applicable finding, not an ignored
runtime vulnerability.

## Verification

- `package.json` pins `react-router-dom` to `7.18.1`.
- The production dependency audit reports only `GHSA-qwww-vcr4-c8h2` through
  `react-router`/`react-router-dom`.
- Repository search must continue to return no imports containing
  `unstable_RSC`, `RSCRouter`, `createCallServer` or `routeRSCServerRequest`.
- Typecheck, frontend tests and production build remain mandatory after any
  router upgrade.

Upgrade to the first published patched release only after compatibility tests
pass; do not suppress the advisory or use a forced dependency rewrite.
