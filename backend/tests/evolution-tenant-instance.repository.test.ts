import { describe, expect, it } from 'vitest';

import { DrizzleEvolutionTenantInstanceRepository } from '../api/src/whatsapp/evolution-tenant-instance.repository.js';

import type { DatabaseService } from '../api/src/database/index.js';
import type { EvolutionTenantInstance } from '../api/src/whatsapp/evolution-tenant-instance.types.js';

describe('Evolution tenant instance repository', () => {
  it('opens the tenant database scope before acquiring the advisory lock', async () => {
    const calls: Array<Record<string, string>> = [];
    const transaction = {
      execute: () => Promise.resolve(),
    };
    const database = {
      withTenantScope: async (
        scope: Record<string, string>,
        handler: (client: unknown) => Promise<unknown>,
      ) => {
        calls.push(scope);
        return handler(transaction);
      },
    } as unknown as DatabaseService;
    const repository = new DrizzleEvolutionTenantInstanceRepository(database);

    await repository.withScopeLock(instance(), async () => true);

    expect(calls).toEqual([{
      tenantId: instance().tenantId,
      companyId: instance().companyId,
    }]);
  });

  it('uses the active-row predicate when upserting a channel route, inside the tenant scope', async () => {
    let conflict: Record<string, unknown> | undefined;
    const scopes: Array<Record<string, string>> = [];
    let released = 0;
    const client = {
      // PONTOS-W2: desativar a rota libera o número na mesma transação.
      execute: async () => { released += 1; return { rows: [] }; },
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: (value: Record<string, unknown>) => {
            conflict = value;
            return Promise.resolve();
          },
        }),
      }),
    };
    const database = {
      getClient: () => { throw new Error('UNSCOPED_DATABASE_ACCESS'); },
      withTenantScope: async (scope: Record<string, string>, handler: (transaction: unknown) => Promise<unknown>) => {
        scopes.push(scope);
        return handler(client);
      },
    } as unknown as DatabaseService;
    const repository = new DrizzleEvolutionTenantInstanceRepository(database);

    await repository.ensureRoute(instance(), false);

    expect(conflict).toMatchObject({ target: expect.any(Array), targetWhere: expect.anything() });
    expect(released).toBe(1);
    expect(scopes).toEqual([{ tenantId: instance().tenantId, companyId: instance().companyId }]);
  });

  it('lists the Admin Master inventory only through the narrow SECURITY DEFINER function, in platform scope (F0-C4/C4b)', async () => {
    const queries: string[] = [];
    const platformActors: string[] = [];
    const fixture = instance();
    const database = {
      getClient: () => { throw new Error('inventário fora do escopo de plataforma'); },
      withPlatformScope: async <T>(actorId: string, handler: (tx: unknown) => Promise<T>) => { platformActors.push(actorId); return handler({
        execute: async (query: unknown) => {
          queries.push(JSON.stringify(query));
          return { rows: [{
            id: fixture.id, tenant_id: fixture.tenantId, company_id: fixture.companyId,
            instance_name: fixture.instanceName, lifecycle_status: 'ready', connection_state: 'open', created_by: null,
            webhook_configured_at: null, ownership_confirmed_at: null, created_at: new Date(fixture.createdAt),
            updated_at: new Date(fixture.updatedAt), deleted_at: null,
          }] };
        },
      }); },
    } as unknown as DatabaseService;
    const repository = new DrizzleEvolutionTenantInstanceRepository(database);

    await expect(repository.listActive('platform-owner-1')).resolves.toEqual([fixture]);
    expect(platformActors).toEqual(['platform-owner-1']);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain('dz23_api.list_platform_evolution_instances()');
  });
});

function instance(): EvolutionTenantInstance {
  const now = new Date().toISOString();
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenantId: '00000000-0000-4000-8000-000000000002',
    companyId: '00000000-0000-4000-8000-000000000003',
    instanceName: 'dz23-regression-test',
    lifecycleStatus: 'ready',
    connectionState: 'open',
    createdAt: now,
    updatedAt: now,
  };
}
