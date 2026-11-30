import { describe, expect, it } from 'vitest';

import { WorkspaceRecordsRepository } from '../api/src/workspace-records/workspace-records.repository.js';
import { workspaceRecords } from '../api/src/workspace-records/workspace-records.schema.js';

type Row = {
  id: string;
  tenantId: string;
  companyId: string;
  resource: string;
  data: Record<string, unknown>;
  createdBy: string;
  updatedBy: string;
  createdAt: Date;
  updatedAt: Date;
  deletedAt: Date | null;
};

function databaseWith(initial?: Row) {
  let row = initial;
  const scopes: Array<{ tenantId: string; companyId: string }> = [];
  const tx = {
    insert: (_table: unknown) => ({
      values: (value: Record<string, unknown>) => {
        return {
          returning: async () => {
            row = { ...(value as Row), deletedAt: null };
            return [row];
          },
        };
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Partial<Row>) => ({
        where: () => ({
          returning: async () => {
            if (table !== workspaceRecords || !row || row.deletedAt) return [];
            row = { ...row, ...patch };
            return [row];
          },
        }),
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({ orderBy: () => ({
          execute: async () => row && !row.deletedAt ? [row] : [],
          for: () => ({ execute: async () => row && !row.deletedAt ? [row] : [] }),
        }) }),
      }),
    }),
  };
  const database = {
    getClient: () => tx,
    withTenantScope: async <T>(scope: { tenantId: string; companyId: string }, handler: (value: typeof tx) => Promise<T>) => {
      scopes.push({ tenantId: scope.tenantId, companyId: scope.companyId });
      return handler(tx);
    },
  };
  return { database, scopes, current: () => row };
}

function existingRow(): Row {
  return {
    id: '7c123da0-8552-4f2e-97fb-d7ed0d37c455', tenantId: 'tenant-a', companyId: 'company-a',
    resource: 'contacts', data: { name: 'Ana', status: 'active' }, createdBy: 'user-a', updatedBy: 'user-a',
    createdAt: new Date('2026-07-27T10:00:00Z'), updatedAt: new Date('2026-07-27T10:00:00Z'), deletedAt: null,
  };
}

describe('WorkspaceRecordsRepository tenant-scoped writes', () => {
  it('creates through the tenant-scoped transaction and leaves auditing to the database trigger', async () => {
    const state = databaseWith();
    const repository = new WorkspaceRecordsRepository(state.database as never);

    const created = await repository.create({
      tenantId: 'tenant-a', companyId: 'company-a', resource: 'contacts', actorId: 'user-a',
      data: { name: 'Ana', status: 'active' },
    });

    expect(created).toMatchObject({ tenantId: 'tenant-a', companyId: 'company-a', name: 'Ana' });
    expect(state.scopes).toEqual([{ tenantId: 'tenant-a', companyId: 'company-a' }]);
  });

  it('merges the current snapshot and updates inside one tenant-scoped transaction', async () => {
    const state = databaseWith(existingRow());
    const repository = new WorkspaceRecordsRepository(state.database as never);

    await repository.update({
      id: existingRow().id, tenantId: 'tenant-a', companyId: 'company-a', resource: 'contacts',
      actorId: 'user-b', data: { status: 'inactive' },
    });

    expect(state.current()?.data).toEqual({ name: 'Ana', status: 'inactive' });
    expect(state.scopes).toEqual([{ tenantId: 'tenant-a', companyId: 'company-a' }]);
  });

  it('soft-deletes inside one tenant-scoped transaction', async () => {
    const state = databaseWith(existingRow());
    const repository = new WorkspaceRecordsRepository(state.database as never);

    await expect(repository.delete({
      id: existingRow().id, tenantId: 'tenant-a', companyId: 'company-a', resource: 'contacts', actorId: 'user-c',
    })).resolves.toBe(true);

    expect(state.current()?.deletedAt).toBeInstanceOf(Date);
    expect(state.scopes).toEqual([{ tenantId: 'tenant-a', companyId: 'company-a' }]);
  });

  it('updates and deletes many records with one tenant-scoped statement per operation', async () => {
    const scopes: Array<{ tenantId: string; companyId: string }> = [];
    const patches: Array<Record<string, unknown>> = [];
    let updateCalls = 0;
    const tx = {
      update: () => {
        updateCalls += 1;
        return {
          set: (_patch: Record<string, unknown>) => ({
            where: () => ({ returning: async () => [{ id: 'a' }, { id: 'b' }] }),
          }),
        };
      },
    };
    const database = {
      withTenantScope: async <T>(scope: { tenantId: string; companyId: string }, handler: (value: typeof tx) => Promise<T>) => {
        scopes.push({ tenantId: scope.tenantId, companyId: scope.companyId });
        return handler({
          update: () => {
            const builder = tx.update();
            return {
              set: (patch: Record<string, unknown>) => {
                patches.push(patch);
                return builder.set(patch);
              },
            };
          },
        });
      },
    };
    const repository = new WorkspaceRecordsRepository(database as never);
    const ids = ['10000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000002'];

    await expect(repository.updateMany({ tenantId: 'tenant-a', companyId: 'company-a', resource: 'tasks', ids, actorId: 'user-a', data: { status: 'Concluída' } })).resolves.toBe(2);
    await expect(repository.deleteMany({ tenantId: 'tenant-a', companyId: 'company-a', resource: 'tasks', ids, actorId: 'user-a' })).resolves.toBe(2);

    expect(scopes).toEqual([
      { tenantId: 'tenant-a', companyId: 'company-a' },
      { tenantId: 'tenant-a', companyId: 'company-a' },
    ]);
    expect(updateCalls).toBe(2);
    expect(patches[0]).toMatchObject({ updatedBy: 'user-a' });
    expect(patches[1]).toMatchObject({ updatedBy: 'user-a', deletedAt: expect.any(Date) });
  });
});
