import { describe, expect, it } from 'vitest';

import { parseWorkspaceRecordResource, validateWorkspaceDomainRecord } from '../api/src/workspace-records/index.js';

describe('finance catalog workspace records', () => {
  it.each(['finance-categories', 'finance-cost-centers'] as const)('accepts a trimmed name for %s', (resource) => {
    expect(parseWorkspaceRecordResource(resource)).toBe(resource);
    expect(validateWorkspaceDomainRecord(resource, { name: '  Operação  ' }, 'create')).toEqual({ name: 'Operação' });
  });

  it.each(['finance-categories', 'finance-cost-centers'] as const)('rejects malformed %s records', (resource) => {
    expect(() => validateWorkspaceDomainRecord(resource, { name: '', tenantId: 'forbidden' }, 'create')).toThrow();
  });
});
