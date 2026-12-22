import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { withAuditTriggersDisabled } from './helpers/audit-fixture-cleanup.js';
import { buildTestApp } from './helpers/app.js';
import {
  posCashMovements,
  posCashRegisters,
  posFinalizeIdempotency,
  posSaleIntegrationOutbox,
  posSaleItems,
  posSalePayments,
  posSales,
} from '../api/src/pos/index.js';
import { fiscalReceivedProductImports as fiscalReceivedProductImportRows } from '../api/src/fiscal-focus/index.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

const legacyScope = {
  tenantId: 'pos-rls-tenant-legacy',
  companyId: 'pos-rls-company-legacy',
};

const unitAScope = {
  tenantId: 'pos-rls-tenant-a',
  companyId: '72000000-0000-4000-8000-000000000001',
};

const unitBScope = {
  tenantId: 'pos-rls-tenant-b',
  companyId: '72000000-0000-4000-8000-000000000002',
};

describeWithDatabase('PostgreSQL RLS for POS and fiscal imports', () => {
  it('fails closed, preserves legacy rows, and isolates POS/fiscal data by business unit', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const migrationPool = new Pool({ connectionString: migrationDatabaseUrl });

    const legacyIds = fixtureIds();
    const unitAIds = fixtureIds();
    const unitBIds = fixtureIds();
    const unitABusinessUnitId = randomUUID();
    const unitBBusinessUnitId = randomUUID();

    try {
      await resetFixtureDatabase(migrationPool);
      await seedCompany(migrationPool, unitAScope, 'company-a');
      await seedCompany(migrationPool, unitBScope, 'company-b');
      await seedBusinessUnit(context, unitAScope, unitABusinessUnitId, 'UNIT_A');
      await seedBusinessUnit(context, unitBScope, unitBBusinessUnitId, 'UNIT_B');

      await seedFixture(context, legacyScope, legacyIds);
      await seedFixture(context, { ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, unitAIds, unitABusinessUnitId);
      await seedFixture(context, { ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds, unitBBusinessUnitId);

      const legacyScopeConfig = await context.database.withTenantScope(legacyScope, async (tx) => tx.execute(sql`
        SELECT current_setting('dz23.business_unit_ids', true) AS business_unit_ids
      `));
      expect(legacyScopeConfig.rows[0]?.business_unit_ids ?? '').toBe('');

      const unitAScopeConfig = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT current_setting('dz23.business_unit_ids', true) AS business_unit_ids
      `));
      expect(unitAScopeConfig.rows[0]?.business_unit_ids).toBe(unitABusinessUnitId);

      const unscopedRegisters = await context.database.getClient().execute(sql`
        SELECT id
        FROM pos_cash_registers
        WHERE id IN (${legacyIds.register}::uuid, ${unitAIds.register}::uuid, ${unitBIds.register}::uuid)
      `);
      expect(unscopedRegisters.rows).toEqual([]);

      const legacyRegisters = await context.database.withTenantScope(legacyScope, async (tx) => tx.execute(sql`
        SELECT id
        FROM pos_cash_registers
        WHERE id IN (${legacyIds.register}::uuid, ${unitAIds.register}::uuid, ${unitBIds.register}::uuid)
      `));
      expect(sortedIds(legacyRegisters.rows)).toEqual(sortedIds([{ id: legacyIds.register }]));

      const unitARegisters = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id
        FROM pos_cash_registers
        WHERE id IN (${legacyIds.register}::uuid, ${unitAIds.register}::uuid, ${unitBIds.register}::uuid)
      `));
      expect(sortedIds(unitARegisters.rows)).toEqual(sortedIds([{ id: unitAIds.register }]));

      const unitASales = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id
        FROM pos_sales
        WHERE id IN (${legacyIds.sale}::uuid, ${unitAIds.sale}::uuid, ${unitBIds.sale}::uuid)
      `));
      expect(sortedIds(unitASales.rows)).toEqual(sortedIds([{ id: unitAIds.sale }]));

      const unitAItems = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id
        FROM pos_sale_items
        WHERE id IN (${legacyIds.item}::uuid, ${unitAIds.item}::uuid, ${unitBIds.item}::uuid)
      `));
      expect(sortedIds(unitAItems.rows)).toEqual(sortedIds([{ id: unitAIds.item }]));

      const unitAPayments = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id
        FROM pos_sale_payments
        WHERE id IN (${legacyIds.payment}::uuid, ${unitAIds.payment}::uuid, ${unitBIds.payment}::uuid)
      `));
      expect(sortedIds(unitAPayments.rows)).toEqual(sortedIds([{ id: unitAIds.payment }]));

      const crossRead = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id FROM pos_sales WHERE id = ${unitBIds.sale}::uuid
      `));
      expect(crossRead.rows).toEqual([]);

      const crossItemRead = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id FROM pos_sale_items WHERE id = ${unitBIds.item}::uuid
      `));
      expect(crossItemRead.rows).toEqual([]);

      const crossPaymentRead = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        SELECT id FROM pos_sale_payments WHERE id = ${unitBIds.payment}::uuid
      `));
      expect(crossPaymentRead.rows).toEqual([]);

      const crossUpdate = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        UPDATE pos_sales SET status = 'cancelada'
        WHERE id = ${unitBIds.sale}::uuid
        RETURNING id
      `));
      expect(crossUpdate.rows).toEqual([]);

      const crossDelete = await context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.execute(sql`
        DELETE FROM pos_cash_movements
        WHERE id = ${unitBIds.movement}::uuid
        RETURNING id
      `));
      expect(crossDelete.rows).toEqual([]);

      // Junção O9 (F5-L1): o terminal (qualquer) não é visível na sessão da A; a recusa continua 42501 (RLS ou terminal fora do acesso).
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posCashRegisters).values(seedRegister({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, randomUUID(), randomUUID(), new Date('2026-09-06T00:00:00.000Z'), unitBBusinessUnitId)))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posSales).values(seedSale({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds.register, randomUUID(), new Date('2026-09-06T00:00:00.000Z'), unitBBusinessUnitId)))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posSaleItems).values(seedSaleItem({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds.sale, randomUUID(), new Date('2026-09-06T00:00:00.000Z'))))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posSalePayments).values(seedSalePayment({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds.sale, randomUUID(), new Date('2026-09-06T00:00:00.000Z'))))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posCashMovements).values(seedMovement({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds.register, unitBIds.sale, randomUUID(), new Date('2026-09-06T00:00:00.000Z'), unitBBusinessUnitId)))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posFinalizeIdempotency).values(seedIdempotency({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, randomUUID(), unitBIds.sale)))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(posSaleIntegrationOutbox).values(seedOutbox({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, unitBIds.sale, randomUUID(), new Date('2026-09-06T00:00:00.000Z'), unitBBusinessUnitId)))).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withTenantScope({ ...unitAScope, businessUnitIds: [unitABusinessUnitId] }, async (tx) => tx.insert(fiscalReceivedProductImportRows).values(seedFiscalImport({ ...unitBScope, businessUnitIds: [unitBBusinessUnitId] }, randomUUID(), new Date('2026-09-06T00:00:00.000Z'), unitBBusinessUnitId)))).rejects.toMatchObject({ cause: { code: '42501' } });

      const roleRows = await context.database.getClient().execute(sql`
        SELECT c.relname, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity, r.rolsuper, r.rolbypassrls, r.rolinherit, pg_get_userbyid(c.relowner) = current_user AS app_is_owner
        FROM pg_class c
        JOIN pg_roles r ON r.rolname = current_user
        WHERE c.relname IN ('pos_cash_registers','pos_sales','pos_sale_items','pos_sale_payments','pos_cash_movements','pos_finalize_idempotency','pos_sale_integration_outbox','fiscal_received_product_imports')
        ORDER BY c.relname
      `);
      expect(roleRows.rows).toHaveLength(8);
      for (const row of roleRows.rows) {
        expect(row).toMatchObject({
          relrowsecurity: true,
          relforcerowsecurity: true,
          rolsuper: false,
          rolbypassrls: false,
          rolinherit: false,
          app_is_owner: false,
        });
      }
    } finally {
      await context.close();
      await migrationPool.end();
    }
  });

  it('ships forced row security for every POS and fiscal-import table in the baseline', async () => {
    // F0-C2: a cadeia antiga virou a linha de base única; o contrato é conferido nela.
    const baseline = await readFile(new URL('../api/src/database/migration/scripts/20261128100000_baseline_dz23_v1.sql', import.meta.url), 'utf8');
    for (const table of [
      'pos_cash_registers',
      'pos_sales',
      'pos_sale_items',
      'pos_sale_payments',
      'pos_cash_movements',
      'pos_finalize_idempotency',
      'pos_sale_integration_outbox',
      'fiscal_received_product_imports',
    ]) {
      expect(baseline).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(baseline).toContain(`ALTER TABLE ONLY public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(baseline).toMatch(new RegExp(`^CREATE POLICY \\w+ ON public\\.${table}[ \\n]`, 'mu'));
      expect(baseline).toContain(`GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.${table} TO dz23_app;`);
      // F0-C4b item 18: conferência por tabela (as políticas desta tabela), não no arquivo inteiro.
      const tablePolicies = [...baseline.matchAll(new RegExp(`^CREATE POLICY \\w+ ON public\\.${table} [^;]*;`, 'gmu'))].map((match) => match[0]);
      expect(tablePolicies.some((policy) => policy.includes("current_setting('dz23.tenant_id'::text, true)")), table).toBe(true);
      // F0-B7 (auditoria Qwen da C4b): toda tabela do PDV filtra por unidade de negócio. Itens e
      // pagamentos não têm business_unit_id próprio: herdam a unidade da venda-mãe, então a política
      // deles precisa do EXISTS em pos_sales (que é onde o filtro de unidade aparece).
      expect(tablePolicies.some((policy) => policy.includes("current_setting('dz23.business_unit_ids'::text, true)")), table).toBe(true);
      if (['pos_sale_items', 'pos_sale_payments'].includes(table)) {
        expect(tablePolicies.every((policy) => policy.includes('FROM public.pos_sales parent')), table).toBe(true);
      }
    }
  });
});

type Scope = {
  tenantId: string;
  companyId: string;
  businessUnitIds?: string[];
};

function fixtureIds() {
  return {
    register: randomUUID(),
    sale: randomUUID(),
    item: randomUUID(),
    payment: randomUUID(),
    movement: randomUUID(),
    idempotency: randomUUID(),
    outbox: randomUUID(),
    fiscalImport: randomUUID(),
  };
}

async function seedFixture(
  context: Awaited<ReturnType<typeof buildTestApp>>,
  scope: Scope,
  ids: ReturnType<typeof fixtureIds>,
  businessUnitId?: string,
) {
  const now = new Date('2026-09-06T00:00:00.000Z');
  await context.database.withTenantScope(scope, async (tx) => {
    // Junção O9 (F5-L1): terminal da empresa e da mesma unidade do turno (terminal_id é obrigatório desde o corte).
    const terminalId = randomUUID();
    await tx.execute(sql`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES (${terminalId}::uuid, ${scope.tenantId}, ${scope.companyId}, ${businessUnitId ?? null}::uuid, 'Caixa SINTETICO', ${`RLS-${terminalId.slice(0, 8).toUpperCase()}`}, 'rls-test', 'rls-test')`);
    await tx.insert(posCashRegisters).values(seedRegister(scope, ids.register, terminalId, now, businessUnitId));
    await tx.insert(posSales).values(seedSale(scope, ids.register, ids.sale, now, businessUnitId));
    await tx.insert(posSaleItems).values(seedSaleItem(scope, ids.sale, ids.item, now));
    await tx.insert(posSalePayments).values(seedSalePayment(scope, ids.sale, ids.payment, now));
    await tx.insert(posCashMovements).values(seedMovement(scope, ids.register, ids.sale, ids.movement, now, businessUnitId));
    await tx.insert(posFinalizeIdempotency).values(seedIdempotency(scope, ids.idempotency, ids.sale, now, businessUnitId));
    await tx.insert(posSaleIntegrationOutbox).values(seedOutbox(scope, ids.sale, ids.outbox, now, businessUnitId));
    await tx.insert(fiscalReceivedProductImportRows).values(seedFiscalImport(scope, ids.fiscalImport, now, businessUnitId));
  });
}

async function seedBusinessUnit(
  context: Awaited<ReturnType<typeof buildTestApp>>,
  scope: Scope,
  id: string,
  code: string,
) {
  const now = new Date('2026-09-06T00:00:00.000Z');
  await context.database.withTenantScope(scope, async (tx) => {
    await tx.execute(sql`
      INSERT INTO business_units (id, tenant_id, company_id, code, name, status, created_by, created_at, updated_at)
      VALUES (${id}::uuid, ${scope.tenantId}, ${scope.companyId}, ${code}, ${`${code} Unit`}, 'ACTIVE', 'rls-test', ${now}, ${now})
      ON CONFLICT (tenant_id, company_id, code) DO NOTHING
    `);
  });
}

async function seedCompany(
  migrationPool: Pool,
  scope: Scope,
  slug: string,
) {
  await migrationPool.query(
    'INSERT INTO companies (id, tenant_id, slug, name, status) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING',
    [scope.companyId, scope.tenantId, slug, `${slug} Company`, 'active'],
  );
}

async function resetFixtureDatabase(migrationPool: Pool) {
  // O CASCADE a partir de companies alcança tabelas de auditoria append-only (F0-C4).
  const client = await migrationPool.connect();
  try {
    await client.query('BEGIN');
    await withAuditTriggersDisabled(client, () => client.query(`
    TRUNCATE TABLE
      pos_sale_integration_outbox,
      pos_cash_movements,
      pos_sale_payments,
      pos_sale_items,
      pos_finalize_idempotency,
      pos_sales,
      pos_cash_registers,
      fiscal_received_product_imports,
      business_unit_memberships,
      business_units,
      companies
    RESTART IDENTITY CASCADE
  `));
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

function seedRegister(scope: Scope, id: string, terminalId: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    // Junção O9 (F5-L1): o turno exige terminal e o dinheiro vai em centavos (a coluna antiga em reais só lê; o gatilho a preenche).
    terminalId,
    operator: 'caixa',
    status: 'aberto',
    initialAmountCents: 0,
    openedAt: now,
    createdBy: 'rls-test',
    updatedBy: 'rls-test',
    createdAt: now,
    updatedAt: now,
  };
}

function seedSale(scope: Scope, registerId: string, id: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    registerId,
    discountCents: 0,
    subtotalCents: 1000,
    totalCents: 1000,
    status: 'concluida',
    synced: true,
    createdBy: 'rls-test',
    updatedBy: 'rls-test',
    createdAt: now,
    updatedAt: now,
  };
}

function seedSaleItem(scope: Scope, saleId: string, id: string, now = new Date('2026-09-06T00:00:00.000Z')) {
  return {
    id,
    ...scope,
    saleId,
    productId: 'product-a',
    name: 'Produto A',
    unitPriceCents: 1000,
    quantity: '1.000',
    discountCents: 0,
    createdAt: now,
  };
}

function seedSalePayment(scope: Scope, saleId: string, id: string, now = new Date('2026-09-06T00:00:00.000Z')) {
  return {
    id,
    ...scope,
    saleId,
    method: 'pix',
    amountCents: 1000,
    createdAt: now,
  };
}

function seedMovement(scope: Scope, registerId: string, saleId: string, id: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    registerId,
    saleId,
    type: 'venda',
    amountCents: 1000,
    operator: 'caixa',
    createdBy: 'rls-test',
    createdAt: now,
  };
}

function seedIdempotency(scope: Scope, id: string, saleId?: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    idempotencyKey: `rls-${id}`,
    ...(saleId ? { saleId } : {}),
    createdBy: 'rls-test',
    createdAt: now,
  };
}

function seedOutbox(scope: Scope, saleId: string, id: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    saleId,
    integration: 'inventory',
    status: 'processed',
    payload: { items: [{ productId: 'product-a', name: 'Produto A', unitPrice: 10, quantity: 1 }] },
    createdAt: now,
    processedAt: now,
  };
}

function seedFiscalImport(scope: Scope, id: string, now = new Date('2026-09-06T00:00:00.000Z'), businessUnitId?: string) {
  return {
    id,
    ...scope,
    ...(businessUnitId ? { businessUnitId } : {}),
    accessKey: '12345678901234567890123456789012345678901234',
    providerId: 'focus_nfe' as const,
    result: { created: 1, updated: 0, businessUnitId, products: [] },
    createdBy: 'rls-test',
    createdAt: now,
  };
}

function sortedIds(rows: Array<{ id: string }>) {
  return rows.map((row) => row.id).sort();
}
