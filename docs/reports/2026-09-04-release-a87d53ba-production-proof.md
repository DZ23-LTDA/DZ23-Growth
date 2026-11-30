# DZ23 release `a87d53ba` — production proof

Date: 2026-09-04 UTC

## Identity

- Checkout: `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`
- Repository: `https://github.com/lmpradodz23-design/dz23-ia.git`
- Release commit: `a87d53ba6b28cfbbc701a668370ea423e3921524`
- Production host: `150.230.85.211` (`dz23-prod`)
- Frontend resource: `lplf1bpjzgj7rb5ksyp6c1p3`
- API resource: `ilpq1qfz496ec30yng1eg14g`

## Defect and correction

The preceding CI exposed a real intermittent OTP failure. Two challenges could
be created in the same millisecond; the in-memory repository sorted only by
`createdAt`, so the older revoked challenge could remain first. The repository
now uses insertion order as a deterministic tie-breaker. A frozen-clock
regression test proves that the second challenge is selected.

Before publication, the affected account flow passed five consecutive runs,
the dedicated regression test passed, and backend typecheck and lint passed.

## CI gate

GitHub Actions run `33836567535` completed successfully for the exact release
commit. All 10 jobs passed:

- backend;
- frontend;
- PostgreSQL tenant integration;
- Playwright responsive onboarding contracts;
- CodeQL JavaScript/TypeScript;
- backend image scan;
- frontend image scan;
- rotation-verifier image scan;
- CycloneDX SBOM;
- public smoke.

## Deployment

- Frontend image: `lplf1bpjzgj7rb5ksyp6c1p3:a87d53ba...`, healthy.
- API deployment: `c303kwxgxv11ypk5cku2rqcm`, status `finished`.
- API image: `ilpq1qfz496ec30yng1eg14g:a87d53ba...`, healthy, zero
  restarts at validation time.
- `/api/health`, `/api/ready`, and `/api/version` returned HTTP 200 and the
  exact release commit.
- Database: 172 applied migrations, 0 pending.
- Production image/migration validation: PASS.

## Post-deployment functional proof

- Public production smoke: 25/25 PASS.
- Authenticated production E2E: 3/3 PASS.
  - platform owner dashboard, Admin Master, license, checkout and logout;
  - operator dashboard and Enterprise license, with Admin Master and checkout
    denial;
  - cross-tenant reads/writes and tenant-header manipulation denied.

Passwords were supplied only through protected local files. No credential was
printed, committed, or stored in this report.

## Public Lighthouse

Lighthouse 13.4.1 was executed against `https://www.dz23.com.br/` after the
release.

| Profile | Performance | Accessibility | Best Practices | SEO | FCP | LCP | TBT | CLS |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Desktop | 100 | 100 | 100 | 100 | 0.5 s | 0.5 s | 30 ms | 0 |
| Mobile retry | 91 | 100 | 100 | 100 | 1.5 s | 1.5 s | 370 ms | 0 |

The mobile run emitted Lighthouse's explicit warning that the test device CPU
was slower than expected, which can depress the simulated score. The measured
main-thread cost was 2.1 s. The dominant remaining script is the shared React /
ReactDOM bootstrap (`198,187` raw bytes); the release already moved Web Vitals
and service-worker registration out of the critical bootstrap and reduced the
marketing-root chunk to approximately 2.5 KiB raw. No authenticated application
route was found in the public initial bundle.

The first full Lighthouse runs occasionally produced a Windows Chrome cleanup
`EPERM` after writing valid JSON. The reports have no Lighthouse runtime error.
Best Practices was therefore also rerun alone and returned 100. Artifacts remain
under ignored `runtime-artifacts/lighthouse/2026-09-04-final/`.

## Honest remaining go-live gates

The release is operational, but `go-live-validate` intentionally remains
fail-closed:

- provider-side secret-rotation attestations are missing for 12 scopes; Qdrant
  is the only currently provider-verified scope;
- one encrypted off-host copy has since been created and restored successfully;
  unattended recurring off-host replication, retention and independent key
  escrow still require an approved remote storage destination.

No attestation, price, provider connection, or external lifecycle was
fabricated to make the gate green.
