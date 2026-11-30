import { describe, expect, it, vi } from 'vitest';

import { listAllWorkspaceRecordItems } from '../api/src/workspace-records/index.js';

describe('workspace record pagination', () => {
  it('collects every page without trusting a single oversized request', async () => {
    const source = Array.from({ length: 507 }, (_, index) => ({ id: `record-${index}` }));
    const list = vi.fn(async (input: { page: number; pageSize: number }) => {
      const start = (input.page - 1) * input.pageSize;
      return {
        items: source.slice(start, start + input.pageSize),
        total: source.length,
        page: input.page,
        pageSize: input.pageSize,
      };
    });

    const result = await listAllWorkspaceRecordItems(
      { list } as never,
      { tenantId: 'tenant-1', companyId: 'company-1', resource: 'products' },
    );

    expect(result).toHaveLength(507);
    expect(result.at(-1)).toEqual({ id: 'record-506' });
    expect(list).toHaveBeenCalledTimes(6);
    expect(list.mock.calls.every(([input]) => input.pageSize === 100)).toBe(true);
  });

  it('uses the repository single-read path when it is available', async () => {
    const list = vi.fn();
    const listAll = vi.fn(async () => [{ id: 'one' }, { id: 'two' }]);

    const result = await listAllWorkspaceRecordItems(
      { list, listAll } as never,
      { tenantId: 'tenant-1', companyId: 'company-1', resource: 'pos-returns' },
    );

    expect(result).toEqual([{ id: 'one' }, { id: 'two' }]);
    expect(listAll).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
  });
});
