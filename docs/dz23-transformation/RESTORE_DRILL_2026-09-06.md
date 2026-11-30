# Isolated restore drill — 2026-09-06

## Scope

- Backup set: `/home/ubuntu/dz23-backups/20260906T062302Z`
- Backup manifest:
  - `build_sha=5a0034bf97799548e0ace9b59cdf906e53a05ef4`
  - `migration_count=179`
- Drill target: isolated temporary PostgreSQL container, network and volume with unique `restore-test`-style names, no published ports, no production mount reuse.

## Compatibility findings

- The backup dump uses custom format version `1.16`.
- A PostgreSQL 16 restore image rejected the dump header as unsupported.
- The drill was retried with the official PostgreSQL 18 image, which matches the dump format and container storage contract.

## Restore outcome

- The restore completed inside the isolated container and was validated before cleanup.
- The backup roles file was loaded into the temporary restore target.
- The custom dump was restored into a fresh `dz23_restore` database.

## Comparison counts from the isolated restore

- `schema_migrations`: `179`
- `public_tables`: `172`
- `policy_count`: `69`
- `rls_enabled_tables`: `61`
- `rls_forced_tables`: `61`
- `users`: `135`
- `companies`: `129`
- `business_units`: `0`
- `company_memberships`: `139`
- `tenant_memberships`: `138`
- `workspace_records`: `486`
- `inventory_stock_movements`: `14`
- `pos_sales`: `5`
- `fiscal_documents`: `2`
- `subscriptions`: `94`
- `integration_connections`: `3`

## Cleanup evidence

- The successful restore drill cleaned its temporary container, network and volume on exit.
- A stale first-attempt drill left `dz23-dr-pg-20260906T202352Z`, `dz23-dr-pgdata-20260906T202352Z` and `dz23-dr-net-20260906T202352Z`; those exact disposable resources were explicitly removed after verification.

## Interpretation

- Backup and restore are demonstrably operational for the current local backup set using an isolated container and no production mutation.
- Off-site backup capability is still separate evidence and remains to be proven or documented against already authorized infrastructure.
