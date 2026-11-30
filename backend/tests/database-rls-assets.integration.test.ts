import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { tenantAssets } from '../api/src/assets/index.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL']);
const scopeA = { tenantId: 'rls-tenant-a', companyId: 'rls-company-a' };
const scopeB = { tenantId: 'rls-tenant-b', companyId: 'rls-company-b' };

describeWithDatabase('PostgreSQL RLS for tenant assets', () => {
  it('fails closed without scope and prevents cross-tenant reads and writes', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const idA = randomUUID();
    const idB = randomUUID();

    try {
      await context.database.withTenantScope(scopeA, async (tx) => {
        await tx.insert(tenantAssets).values(asset(idA, scopeA));
      });
      await context.database.withTenantScope(scopeB, async (tx) => {
        await tx.insert(tenantAssets).values(asset(idB, scopeB));
      });

      const unscoped = await context.database.getClient().execute(sql`
        SELECT id FROM tenant_assets WHERE id IN (${idA}::uuid, ${idB}::uuid)
      `);
      expect(unscoped.rows).toEqual([]);

      const visibleA = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql`
        SELECT id, tenant_id, company_id
        FROM tenant_assets
        WHERE id IN (${idA}::uuid, ${idB}::uuid)
      `));
      expect(visibleA.rows).toEqual([
        expect.objectContaining({ id: idA, tenant_id: scopeA.tenantId, company_id: scopeA.companyId }),
      ]);

      const crossUpdate = await context.database.withTenantScope(scopeA, async (tx) => tx.execute(sql`
        UPDATE tenant_assets SET filename = 'cross-tenant.png'
        WHERE id = ${idB}::uuid
        RETURNING id
      `));
      expect(crossUpdate.rows).toEqual([]);

      await expect(context.database.withTenantScope(scopeA, async (tx) => {
        await tx.insert(tenantAssets).values(asset(randomUUID(), scopeB));
      })).rejects.toMatchObject({ cause: { code: '42501' } });

      const role = await context.database.getClient().execute(sql`
        SELECT r.rolsuper, r.rolbypassrls,
               c.relrowsecurity, c.relforcerowsecurity,
               pg_get_userbyid(c.relowner) = current_user AS app_is_owner
        FROM pg_class c
        JOIN pg_roles r ON r.rolname = current_user
        WHERE c.oid = 'tenant_assets'::regclass
      `);
      expect(role.rows).toEqual([
        expect.objectContaining({
          rolsuper: false,
          rolbypassrls: false,
          relrowsecurity: true,
          relforcerowsecurity: true,
          app_is_owner: false,
        }),
      ]);
    } finally {
      await context.database.withTenantScope(scopeA, async (tx) => {
        await tx.delete(tenantAssets).where(sql`${tenantAssets.id} = ${idA}::uuid`);
      }).catch(() => undefined);
      await context.database.withTenantScope(scopeB, async (tx) => {
        await tx.delete(tenantAssets).where(sql`${tenantAssets.id} = ${idB}::uuid`);
      }).catch(() => undefined);
      await context.close();
    }
  });
});

function asset(id: string, scope: typeof scopeA) {
  return {
    id,
    ...scope,
    purpose: 'logo',
    objectKey: `${scope.tenantId}/${scope.companyId}/${id}`,
    filename: `${id}.png`,
    mimeType: 'image/png',
    sizeBytes: 1,
    sha256: 'a'.repeat(64),
    status: 'pending',
    createdBy: 'rls-test',
    createdAt: new Date(),
  };
}
