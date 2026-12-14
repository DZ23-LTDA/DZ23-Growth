import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';

import type { JwtClaimsPayload } from '../api/src/security/index.js';

const databaseUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
// This suite shares the CI database with the POS/fiscal RLS suite. F0-B7: ids, slugs and
// e-mails are new on every run, so phases cannot collide and a second run on the same database
// does not hit rows (business units, products, movements) left by the first one.
const run = randomUUID().slice(0, 8);
const tenantId = randomUUID();
const companyId = randomUUID();
const userA = randomUUID();
const userB = randomUUID();
const unitA = randomUUID();
const unitB = randomUUID();

describeWithDatabase('inventory Business Unit PostgreSQL isolation', () => {
  it('keeps one shared product and prevents cross-unit balance, movement and mutation inference', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    moduleAccess.enable({ tenantId, companyId }, 'inventory');
    const context = await buildTestApp(
      { DATABASE_URL: databaseUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '5000' },
      { moduleAccess },
    );
    const fixtures = new Pool({ connectionString: migrationDatabaseUrl, max: 1 });
    try {
      await cleanupFixtures(fixtures);
      await fixtures.query("INSERT INTO tenants (id, slug, name, status) VALUES ($1, $2, 'Inventory Unit Test', 'active')", [tenantId, `inventory-unit-test-${run}`]);
      for (const [userId, suffix] of [[userA, 'a'], [userB, 'b']] as const) {
        await fixtures.query("INSERT INTO users (id, email, name, status) VALUES ($1, $2, $3, 'active')", [userId, `inventory-${suffix}-${run}@dz23.test`, `Manager ${suffix}`]);
        await fixtures.query("INSERT INTO tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [randomUUID(), tenantId, userId]);
      }
      await fixtures.query("INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, 'inventory-company', 'Inventory Company', 'active')", [companyId, tenantId]);
      for (const userId of [userA, userB]) {
        await fixtures.query("INSERT INTO company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'manager', 'active')", [randomUUID(), tenantId, companyId, userId]);
      }
      await context.database.withTenantScope({ tenantId, companyId }, async (scoped) => {
        await scoped.execute(sql`
          INSERT INTO business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
          VALUES (${unitA}::uuid, ${tenantId}, ${companyId}, 'A', 'Unidade A', 'ACTIVE', ${userA}, now(), now()),
                 (${unitB}::uuid, ${tenantId}, ${companyId}, 'B', 'Unidade B', 'ACTIVE', ${userB}, now(), now())
        `);
        await scoped.execute(sql`
          INSERT INTO business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
          VALUES (${randomUUID()}::uuid, ${tenantId}, ${companyId}, ${unitA}::uuid, ${userA}, 'MEMBER', 'ACTIVE', ${userA}, now(), now()),
                 (${randomUUID()}::uuid, ${tenantId}, ${companyId}, ${unitB}::uuid, ${userB}, 'MEMBER', 'ACTIVE', ${userB}, now(), now())
        `);
      });

      const headersA = { authorization: `Bearer ${await token(userA, unitA)}` };
      const headersB = { authorization: `Bearer ${await token(userB, unitB)}` };
      // F2-I3: produto é do catálogo novo (/api/products responde 410); um item compartilhado pela empresa.
      const productId = randomUUID();
      await fixtures.query(
        `INSERT INTO catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id) VALUES ($1, $2, $3, 'produto', 'Produto compartilhado', $4, 10, $5)`,
        [productId, tenantId, companyId, `BU-${productId}`, userA],
      );

      const entryA = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'unit-a-entry-0001' }, payload: { productId, quantity: 7, type: 'entrada' } });
      const entryB = await context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersB, 'idempotency-key': 'unit-b-entry-0001' }, payload: { productId, quantity: 2, type: 'entrada' } });
      expect(entryA.statusCode, entryA.body).toBe(200);
      expect(entryB.statusCode, entryB.body).toBe(200);

      const [productA, productB, movementsA, movementsB, forgedRead, forgedWrite] = await Promise.all([
        // Saldo projetado por unidade (o mesmo cálculo que a lista antiga de produtos fazia).
        context.app.inventoryStock.productBalances({ tenantId, companyId, businessUnitIds: [unitA], productIds: [productId] }),
        context.app.inventoryStock.productBalances({ tenantId, companyId, businessUnitIds: [unitB], productIds: [productId] }),
        context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers: headersA }),
        context.app.inject({ method: 'GET', url: '/api/inventory/movements', headers: headersB }),
        context.app.inject({ method: 'GET', url: `/api/inventory/movements?businessUnitId=${unitB}`, headers: headersA }),
        context.app.inject({ method: 'POST', url: '/api/inventory/movements', headers: { ...headersA, 'idempotency-key': 'unit-cross-write-0001' }, payload: { productId, businessUnitId: unitB, quantity: 1, type: 'saida' } }),
      ]);

      expect(productA.get(productId)).toBe(7);
      expect(productB.get(productId)).toBe(2);
      expect(movementsA.json().data).toEqual([expect.objectContaining({ businessUnitId: unitA, previousStock: 0, resultingStock: 7 })]);
      expect(movementsB.json().data).toEqual([expect.objectContaining({ businessUnitId: unitB, previousStock: 0, resultingStock: 2 })]);
      expect(JSON.stringify(movementsA.json())).not.toContain(unitB);
      expect(JSON.stringify(movementsB.json())).not.toContain(unitA);
      expect(forgedRead.statusCode).toBe(403);
      expect(forgedWrite.statusCode).toBe(403);
      // FIX-F5-O3c (B3): a unidade existe só na própria empresa (outra empresa e inexistente dão o mesmo "não"), sem criar depósito.
      expect(await context.app.inventoryStock.businessUnitExists({ tenantId, companyId }, unitA)).toBe(true);
      expect(await context.app.inventoryStock.businessUnitExists({ tenantId, companyId }, randomUUID())).toBe(false);
      expect(await context.app.inventoryStock.businessUnitExists({ tenantId, companyId: randomUUID() }, unitA)).toBe(false);
      expect(await context.app.inventoryStock.businessUnitExists({ tenantId, companyId }, 'nao-e-uuid')).toBe(false);

      const ledger = await context.database.withTenantScope({ tenantId, companyId }, async (scoped) => scoped.execute(sql`
        SELECT business_unit_id::text, previous_stock::text, resulting_stock::text,
          previous_unit_stock::text, resulting_unit_stock::text
        FROM inventory_stock_movements WHERE product_id = ${productId}::uuid ORDER BY created_at
      `));
      const aggregate = await context.database.withTenantScope({ tenantId, companyId }, async (scoped) => scoped.execute(sql`
        SELECT stock::text AS stock FROM inventory_item_stock WHERE product_id = ${productId}::uuid
      `));
      expect(ledger.rows).toEqual([
        expect.objectContaining({ business_unit_id: unitA, previous_stock: '0.000', resulting_stock: '7.000', previous_unit_stock: '0.000', resulting_unit_stock: '7.000' }),
        expect.objectContaining({ business_unit_id: unitB, previous_stock: '7.000', resulting_stock: '9.000', previous_unit_stock: '0.000', resulting_unit_stock: '2.000' }),
      ]);
      expect(aggregate.rows).toEqual([{ stock: '9.000' }]);
    } finally {
      await context.close();
      await cleanupFixtures(fixtures);
      await fixtures.end();
    }
  }, 180_000);
});

async function cleanupFixtures(database: Pool): Promise<void> {
  // F5-B2: o estoque passa pelo razão (movimento com depósito, saldo da unidade e do depósito). O razão é só-inserção e tem
  // RLS por empresa para todo papel: a limpeza roda numa transação no escopo da empresa, com o gatilho de só-inserção
  // desligado só nela (mecanismo da F3/F5-B1). Nenhuma asserção mudou.
  const client = await database.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenantId, companyId]);
    await client.query('ALTER TABLE inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
    for (const table of ['inventory_stock_movements', 'inventory_location_balances', 'inventory_stock_balances', 'inventory_locations']) {
      await client.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [tenantId]);
    }
    await client.query('ALTER TABLE inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await database.query('DELETE FROM inventory_item_stock WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM catalog_items WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM business_unit_memberships WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM business_units WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM company_memberships WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM tenant_memberships WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM companies WHERE tenant_id = $1', [tenantId]);
  await database.query('DELETE FROM users WHERE id::text = ANY($1::text[])', [[userA, userB]]);
  await database.query('DELETE FROM tenants WHERE id::text = $1', [tenantId]);
}

async function token(userId: string, businessUnitId: string): Promise<string> {
  const now = Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tenantId, role: 'manager', allowedRoles: ['manager'], allowedBusinessUnitIds: [businessUnitId],
    allowedCompanyIds: [{ tenantId, companyId }],
  } satisfies JwtClaimsPayload)
    .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(userId).setIssuedAt(now).setExpirationTime(now + 3_600)
    .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}
