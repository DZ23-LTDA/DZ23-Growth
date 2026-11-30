import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const scopedRuntimeFiles = [
  'api/src/agent-executions/drizzle-agent-execution.repository.ts',
  'api/src/fiscal-focus/drizzle-fiscal-product-import.repository.ts',
  'api/src/operational-intelligence/operational-intelligence.service.ts',
  'api/src/operational-onboarding/operational-onboarding.repository.ts',
  'api/src/inventory/inventory-stock.service.ts',
  'api/src/pos/pos.repository.ts',
  'api/src/workspace-records/workspace-records.repository.ts',
];

describe('workspace records RLS readiness', () => {
  it('routes every scoped direct-access component through DatabaseService.withTenantScope', () => {
    for (const file of scopedRuntimeFiles) {
      const source = readFileSync(resolve(process.cwd(), file), 'utf8');
      expect(source, file).toContain('withTenantScope(');
      expect(source, file).not.toContain('getClient().transaction(');
    }
  });

  it('uses data-minimizing database functions for the only cross-tenant scheduler enumerations', () => {
    const repository = readFileSync(resolve(process.cwd(), 'api/src/workspace-records/workspace-records.repository.ts'), 'utf8');
    expect(repository).toContain('getSchedulerClient()');
    expect(repository).toContain('dz23_private.list_active_automation_scopes()');
  });
});
