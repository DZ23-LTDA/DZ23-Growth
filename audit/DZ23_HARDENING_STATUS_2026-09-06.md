# DZ23 Hardening Status — 2026-09-06

This note records the current post-audit hardening state after the production
convergence on `ca514b5bf73ce1f0300f503a0bc63a1002745885` and the subsequent
documentation-only commits in this session.

## Verified evidence

- Production runtime remains healthy on build `ca514b5bf73ce1f0300f503a0bc63a1002745885`.
- `production:check` and the public health/version surfaces remain green.
- `npm run smoke:public:safe` passed 8/8 on the real network and reported
  `billing plans` as `paid provider=woovi; enterprise=manual-or-unconfigured`.
- `npm run smoke:version` confirmed the live API build `ca514b5bf73c` and
  accepted the local docs-only commit `f8a0241f` as non-API ahead-of-runtime
  files.
- `npm run smoke:tls` passed 3/3 for `www.dz23.com.br`, `dz23.com.br`, and
  `api.dz23.com.br`.
- `npm run smoke:public` passed 25/25.
- `verify:browser` passed: 4 public pages hydrated, zero console errors, no
  capture-origin residue, valid structured data, and a real 404 page.
- `verify:responsivo` passed: 9 widths × 4 pages, no horizontal overflow and no
  touch target below 24px.
- `pwa:readiness` passed 8/8.
- Lightweight public timing samples were measured on the live surface:
  `/`, `/app`, `/api/health`, `/api/version`, and `/checkout?plan=professional&cycle=monthly`
  all returned around 0.08s in the current network path.
- `npm run smoke:e2e:users -- --dry-run` and `npm run smoke:e2e:prod -- --dry-run`
  both confirmed the authenticated browser contracts without starting a browser
  session or using secrets.
- Live billing plans show Enterprise as present in the catalog but fail-closed
  for checkout (`provider=woovi`, `monthly=false`, `yearly=false`) until real
  approved prices exist.
- `ops/backup/dz23-backup-offsite-restic` now matches the live six-artifact
  backup bundle and the hardened shell security harness passes.
- The isolated restore drill against backup set `20260906T062302Z` remains
  approved and documented.

## Current external blockers

- The authenticated browser/API smoke remains blocked by missing secure
  password-file / env setup:
  - `E2E_ADMIN_PASSWORD`
  - `E2E_TEST_PASSWORD`
  - `AUTH_SMOKE_EMAIL`
  - `AUTH_SMOKE_PASSWORD or AUTH_SMOKE_PASSWORD_FILE`
  - `AUTH_SMOKE_CHECKOUT_CONFIRM=professional-monthly`
- Off-site backup activation remains blocked by missing external repository /
  credential provisioning. The contract is aligned, but the live destination is
  not yet provisioned in this session.
- Coolify management exposure was audited; `https://painel-coolify.exemplo.invalid/login`
  is reachable, while host bindings still expose `8000` and `8080`. No firewall
  change was applied because the stable operator allowlist/VPN path has not been
  proven here.

## Current posture

- No customer data was mutated in this pass.
- No real outbound message, payment, or critical Sofia action was executed.
- The remaining work is hardening, evidence consolidation, and final review
  artifacts, not product checkpoint completion.

## Next safe action

Continue the table-by-table RLS/grant classification and consolidate the final
review artifacts, while leaving the identified external blockers documented
instead of guessed.
