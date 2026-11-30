# Security / POS checkpoint evidence — 2026-09-06

## Scope

- `/api/pos` cash registers
- `/api/pos` sales and cancellation
- `/api/pos` cash movements
- POS advanced namespace policies
- route-policy inventory baseline update

## What changed

- `businessUnitId` now propagates through the POS route contract and the POS
  repository paths that back it.
- Legacy no-unit records remain visible through the compatibility path.
- Cross-unit requests are denied before persistence when a caller forges a
  unit outside its active membership.
- All POS and POS-advanced methods now have explicit Route Policy entries.

## Validation

- `npm --prefix backend test -- pos-business-unit-authorization.test.ts pos-core.test.ts pos-database-repository.test.ts route-policy-inventory.test.ts`
- Result: `4 passed`, `17 passed` tests in the focused subset.
- Route-policy inventory baseline measured at `1.122 / 79 / 1.043`.

## Security review status

- The formal Security Diff Scan preflight remains blocked in this host because
  the available Python runtime is 3.10 and does not provide `tomllib`, while
  `tomli` is not installed in the host environment.
- No production dependency was added to work around that host limitation.
- The security-sensitive parts of this checkpoint were still reviewed against
  the local diff and exercised through targeted tests.

## Notes

- The POS route test uses mocked POS services for the HTTP contract because the
  current harness does not expose a usable integration database for product
  persistence.
- Repository-level POS persistence is still covered by the existing passing
  repository tests.
