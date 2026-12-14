import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B2 — precisão do razão no Postgres real (lição FIX-O22: prova só em memória não basta): `numeric(15,3)` ↔ milésimos,
 * `bigint` ↔ centavos e o CHECK de inteiro seguro (2⁵³ − 1 = 9.007.199.254.740.991 é o maior valor aceito; um centavo a
 * mais é recusado pelo banco — e o razão recusa antes, sem chegar ao banco).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('F5-B2: precisão do razão (Postgres real, dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  let tenantId = '';
  let scope: EstoqueScope;
  let product = '';
  let big = '';
  let main = '';

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'b2-precisao', 1);
    tenantId = created.tenantId;
    scope = created.scopes[0]!;
    product = await createCatalogProduct(admin, scope, { name: 'Fio por metro' });
    big = await createCatalogProduct(admin, scope, { name: 'Lote gigante' });
    main = (await database.withTenantScope(scope, (tx) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste', null))).id;
  });

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scope.companyId]);
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('12,345 volta do numeric como 12345 milésimos e 9.007.199.254.740.991 centavos é recusado pelo CHECK de inteiro seguro (um centavo acima do limite)', async () => {
    const [posted] = await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId: product, locationId: main, lotId: null, qtyMilli: 12_345, valueCents: 12_333, origin: { kind: 'teste', id: 'precisao' },
      effectKey: `precisao:${randomUUID()}`, reason: 'Entrada SINTETICO',
    }]));
    expect(posted).toMatchObject({ qtyMilli: 12_345, valueCents: 12_333, resulting: { companyQtyMilli: 12_345, companyValueCents: 12_333 } });
    expect(await database.withTenantScope(scope, (tx) => ledger.position(tx, scope, product))).toEqual({ qtyMilli: 12_345, valueCents: 12_333, costUnknown: false });
    await adminCompanyScope(admin, scope);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3', [scope.tenantId, scope.companyId, product]);
    expect(rows[0]).toEqual({ stock: '12.345', value: '12333' });

    // O maior valor seguro entra inteiro (centavo por centavo) e o razão devolve exato.
    const max = Number.MAX_SAFE_INTEGER;
    const [huge] = await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId: big, locationId: main, lotId: null, qtyMilli: 1_000_000, valueCents: max, origin: { kind: 'teste', id: 'maximo' },
      effectKey: `maximo:${randomUUID()}`, reason: 'Entrada SINTETICO',
    }]));
    expect(huge).toMatchObject({ qtyMilli: 1_000_000, valueCents: 9_007_199_254_740_991, resulting: { companyValueCents: 9_007_199_254_740_991 } });
    // Um centavo a mais: o razão recusa antes (soma acima do inteiro seguro) …
    const over = await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'purchase_receipt', productId: big, locationId: main, lotId: null, qtyMilli: 1, valueCents: 1, origin: { kind: 'teste', id: 'acima' },
      effectKey: `acima:${randomUUID()}`, reason: 'Entrada SINTETICO',
    }])).then(() => null, (error: unknown) => error as { code?: string });
    expect(over).toMatchObject({ code: 'INVENTORY_VALUE_INVALID' });
    // … e o banco recusa pelo CHECK, mesmo se alguém tentar gravar direto (numa transação desfeita).
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      const refused = await admin.query('UPDATE public.inventory_item_stock SET stock_value_cents = 9007199254740992 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
        [scope.tenantId, scope.companyId, big]).then(() => null, (error: { code?: string; constraint?: string }) => error);
      expect(refused).toMatchObject({ code: '23514', constraint: 'inventory_item_stock_value_check' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('dois movimentos no mesmo instante saem sempre na mesma ordem (created_at DESC, id DESC)', async () => {
    const at = '2026-12-13T10:00:00.000000+00';
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    await adminCompanyScope(admin, scope);
    for (const id of ids) {
      // Movimento só de histórico (legado, sem mexer no saldo), todos no MESMO instante.
      await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, created_by, created_at)
        VALUES ($1, $2, $3, $4, 'adjustment', 0, 0, 0, 'Mesmo instante SINTETICO', 'teste', $5)`, [id, scope.tenantId, scope.companyId, product, at]);
    }
    const { InventoryStockService } = await import('../api/src/inventory/index.js');
    const service = new InventoryStockService(database);
    const read = async () => (await service.listMovements({ ...scope, productId: product, includeLegacy: true })).filter((row) => ids.includes(row.id)).map((row) => row.id);
    const first = await read();
    expect(first).toEqual([...ids].sort().reverse());
    expect(await read()).toEqual(first);
  });
});
