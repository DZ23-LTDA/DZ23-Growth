import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { WorkspaceRecordsRepository } from '../api/src/workspace-records/workspace-records.repository.js';

const row = {
  id: '7c123da0-8552-4f2e-97fb-d7ed0d37c455',
  tenantId: 'tenant-a',
  companyId: 'company-a',
  resource: 'contacts',
  data: { name: 'Ana Silva' },
  createdBy: 'user-a',
  updatedBy: 'user-a',
  createdAt: new Date('2026-07-30T10:00:00Z'),
  updatedAt: new Date('2026-07-30T11:00:00Z'),
  deletedAt: null,
};

function paginationDatabase() {
  const whereConditions: unknown[] = [];
  const limit = vi.fn((_: number) => ({
    offset: vi.fn((__: number) => ({ execute: async () => [row] })),
  }));
  const orderBy = vi.fn(() => ({ limit, for: vi.fn() }));
  const select = vi.fn((selection?: Record<string, unknown>) => ({
    from: () => ({
      where: (condition: unknown) => {
        whereConditions.push(condition);
        return selection
          ? { execute: async () => [{ total: 37 }] }
          : { orderBy };
      },
    }),
  }));

  return {
    database: {
      getClient: () => ({ select }),
      withTenantScope: async (_scope: unknown, handler: (transaction: { select: typeof select }) => Promise<unknown>) => handler({ select }),
    },
    select,
    whereConditions,
    orderBy,
    limit,
  };
}

describe('WorkspaceRecordsRepository SQL pagination', () => {
  it('applies page and pageSize in SQL and obtains total with the identical tenant-safe predicate', async () => {
    const state = paginationDatabase();
    const repository = new WorkspaceRecordsRepository(state.database as never);

    const result = await repository.list({
      tenantId: 'tenant-a', companyId: 'company-a', resource: 'contacts', page: 3, pageSize: 10,
    });

    expect(result).toMatchObject({ total: 37, page: 3, pageSize: 10 });
    expect(result.items).toHaveLength(1);
    expect(state.limit).toHaveBeenCalledWith(10);
    const offset = state.limit.mock.results[0]?.value.offset as ReturnType<typeof vi.fn>;
    expect(offset).toHaveBeenCalledWith(20);
    expect(state.whereConditions).toHaveLength(2);
    expect(state.whereConditions[1]).toBe(state.whereConditions[0]);

    const query = new PgDialect().sqlToQuery(state.whereConditions[0] as never);
    expect(query.sql).toContain('"workspace_records"."tenant_id" = $1');
    expect(query.sql).toContain('"workspace_records"."company_id" = $2');
    expect(query.sql).toContain('"workspace_records"."resource" = $3');
    expect(query.sql).toContain('"workspace_records"."deleted_at" is null');
    // J2-D3: os atalhos pessoais ficam fora de toda lista e de todo total (IS DISTINCT FROM não perde registro sem recordType).
    expect(query.sql).toContain(`"workspace_records"."data"->>'recordType' IS DISTINCT FROM $4`);
    expect(query.params).toEqual(['tenant-a', 'company-a', 'contacts', 'workspace_layout_pessoa']);
  });

  it('pushes trimmed case-insensitive q search and optional filters into both SQL queries', async () => {
    const state = paginationDatabase();
    const repository = new WorkspaceRecordsRepository(state.database as never);

    await repository.list({
      tenantId: 'tenant-a', companyId: 'company-a', resource: 'documents', q: '  Ana  ',
      recordTypes: ['notice'],
      page: 1, pageSize: 25,
    });

    const query = new PgDialect().sqlToQuery(state.whereConditions[0] as never);
    expect(query.sql).toContain('"workspace_records"."data"::text ILIKE');
    expect(query.sql).not.toContain("->>'memberId'");
    expect(query.sql).toContain("->>'recordType'");
    expect(query.params).toContain('notice'); // o filtro pedido, e não só o que esconde os atalhos pessoais
    expect(query.params).toContain('%Ana%');
    expect(state.whereConditions[1]).toBe(state.whereConditions[0]);
  });

  it('treats LIKE metacharacters in q as literal substring characters', async () => {
    const state = paginationDatabase();
    const repository = new WorkspaceRecordsRepository(state.database as never);

    await repository.list({
      tenantId: 'tenant-a', companyId: 'company-a', resource: 'contacts',
      q: String.raw`  100%_ready\path  `, page: 1, pageSize: 10,
    });

    const query = new PgDialect().sqlToQuery(state.whereConditions[0] as never);
    expect(query.sql).toContain('ILIKE');
    expect(query.sql).toContain("ESCAPE '\\'");
    expect(query.params).toContain(String.raw`%100\%\_ready\\path%`);
  });
});
