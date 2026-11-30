# DZ23 production proof — release c75408c0

Date: 2026-09-04 UTC

## Identity

- Checkout: `C:\Users\zodyp\OneDrive\Documentos\DZ23_OFFICIAL\dz23-ia`
- Repository: `https://github.com/lmpradodz23-design/dz23-ia.git`
- Release commit: `c75408c0844d23256a8e2f5d85df18d5e2206509`
- Production host: `150.230.85.211` (`dz23-prod`)
- Frontend resource: `lplf1bpjzgj7rb5ksyp6c1p3`
- API resource: `ilpq1qfz496ec30yng1eg14g`

## Release changes

- Enabled the authenticated production matrix for Chromium, Firefox and WebKit.
- Kept Playwright results and HTML reports in an isolated OS temporary directory
  and removed them after completion, preventing QA credentials from remaining in
  workspace artifacts.
- Rotated the QA operator password after a generated failure artifact was found
  to contain it. The replacement remains only in a protected local file.
- Added a production PWA safety test that proves static offline availability,
  absence of API/auth cache entries, private API fail-closed behavior offline,
  token removal and service-worker unregister on logout.
- Replaced an ambiguous URL regular expression in the checkout test with parsed
  hostname validation and an explicit provider allowlist.
- Replaced a second ambiguous URL warning matcher so the CodeQL gate passes
  without accepting or baselining the finding.

## CI gate

GitHub Actions run `33841603465` completed successfully for the exact release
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

- Frontend deployment: `lq1nuop35ltn2mx4xtapip95`, `finished`.
- API deployment: `xzjccq5xb80a8a5x8xpzxzma`, `finished`.
- Frontend and API images use the exact commit `c75408c0...` and were healthy
  after replacement.
- `/api/health`, `/api/ready` and `/api/version` returned HTTP 200 and the exact
  release commit.
- Database migration status: 172 applied, 0 pending.

## Post-deployment proof

- Public site smoke: 25/25 PASS.
- Authenticated production matrix: 10 PASS, 2 expected skips.
  - Chromium: owner, operator, PWA and adversarial cross-tenant tests passed.
  - Firefox: owner, operator and adversarial cross-tenant tests passed; PWA
    service-worker inspection skipped because the test is Chromium-only.
  - WebKit: owner, operator and adversarial cross-tenant tests passed; PWA
    service-worker inspection skipped because the test is Chromium-only.
- Production journey smoke: 5 PASS and 2 controlled skips. The skipped cases
  create a real trial checkout or privacy erasure request and were not executed
  merely to demonstrate the release.

Credentials were supplied only through protected local files. No credential is
stored in this report or in versioned test artifacts.

## Rollback

The immediately preceding proven image is
`a87d53ba6b28cfbbc701a668370ea423e3921524`. Coolify retains deployment history
for both resources. A rollback must target both frontend and API, followed by
health, ready, version, migration and smoke verification.

## Remaining external gates

- Provider-side rotation/revocation evidence is still absent for 12 configured
  secret scopes; Qdrant is the only provider-verified scope.
- The encrypted off-host backup and isolated restore are proven, but recurring
  off-host replication, remote retention and independent key escrow are not yet
  configured.

The release is operational and verified at its implemented scope. These open
external gates prevent a claim that the complete 150-requirement mission is
finished.
