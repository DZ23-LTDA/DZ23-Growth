import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryAnalyticsService, postgresInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { InventoryStockService } from '../api/src/inventory/inventory-stock.service.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { blindScopeOf, postgresBlindCounts, postgresCompanyBlindCounts } from '../api/src/plugins/inventory-blind-count.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { AnalyticsContext, InventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O11A (REQ-F5-025) no Postgres real (banco descartável dz23_o11a, dz23_app com RLS): a contagem cega aberta corta a
 * quantidade também nas ANÁLISES (giro e reposição, lidas num retrato REPEATABLE READ READ ONLY) e na rota ANTIGA de
 * movimentos (saldo antes/depois), para quem não aprova inventário; quem aprova vê tudo; cancelada a contagem, nada some.
 * Lotes usam a mesma leitura das contagens por depósito (postgresBlindCounts, provada aqui) — o corte da linha está provado na
 * rota em memória (f5-o11a-contagem-cega-lotes-analises.test.ts). Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const KEY = (label: string) => `chave-o11a-cega-${label}-${randomUUID()}`;

describeWithDatabase('FIX-O11A REQ-F5-025: contagem cega também nas análises e na rota antiga (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  let counts: InventoryCountService<LedgerSqlClient>;
  let analytics: InventoryAnalyticsService<LedgerSqlClient>;
  let A: EstoqueScope;
  let main = '';
  let counted = '';
  let other = '';

  const inTx = <T>(work: (tx: LedgerSqlClient) => Promise<T>) => database.withTenantScope(A, work);
  const entry = (productId: string, qtyMilli: number): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return { kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' };
  };
  const ctx = (actorId: string): InventoryActorContext => ({ scope: A, actorId, audit: async () => undefined });
  const analyticsCtx = (hideBlindCounts: boolean): AnalyticsContext => ({ scope: A, canViewCost: true, hideBlindCounts, visible: () => true });
  // JUNCAO-O13: a data da EMPRESA (America/Sao_Paulo), não a UTC — entre 21h e meia-noite a data UTC já é amanhã e a análise recusa "fim do
  // período ainda não chegou" (falha só nesse horário).
  const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const backend: InventoryAnalyticsBackend<LedgerSqlClient> = { ...postgresInventoryAnalyticsBackend(database), blindCounts: postgresBlindCounts };
    analytics = new InventoryAnalyticsService<LedgerSqlClient>({ backend });
    [A] = (await createTenantWithCompanies(admin, 'o11a-contagem-cega', 1)).scopes as [EstoqueScope];
    await adminCompanyScope(admin, A);
    main = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, 'CEGA-O11A', 'Depósito SINTETICO O11A', 'teste:o11a') RETURNING id::text AS id",
      [A.tenantId, A.companyId])).rows[0]!.id;
    counted = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO em contagem cega' });
    other = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO fora da contagem' });
    await inTx((tx) => ledger.post(tx, A, 'semeio', [entry(counted, 10_000), entry(other, 4_000)]));
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('com a contagem cega aberta: giro e reposição sem o saldo do produto contado para quem não aprova; quem aprova vê; cancelada, nada some', async () => {
    const { count } = await counts.open(ctx('estoquista-o11a'), { locationId: main, blind: true, productIds: [counted] }, KEY('abre'), TODA_A_EMPRESA);
    const query = { from: today(), to: today(), page: 1, pageSize: 50 };

    expect(await inTx((tx) => postgresCompanyBlindCounts(tx, A))).toEqual([{ locationId: main, productIds: [counted] }]);

    const hidden = await analytics.turnover(analyticsCtx(true), query);
    expect(hidden.blindCountActive).toBe(true);
    const hiddenRow = hidden.items.find((item) => item.productId === counted)!;
    expect(hiddenRow).toMatchObject({ blindCount: true });
    expect(hiddenRow.closingQtyMilli).toBeUndefined();
    expect(hiddenRow.value).toBeUndefined();
    expect(hidden.totals).toBeNull();
    expect(hidden.items.find((item) => item.productId === other)).toMatchObject({ closingQtyMilli: 4_000 });
    const replenishment = await analytics.replenishment(analyticsCtx(true), query);
    const repRow = replenishment.items.find((item) => item.productId === counted)!;
    expect(repRow).toMatchObject({ blindCount: true });
    expect(repRow.onHandMilli).toBeUndefined();
    expect(repRow.availableMilli).toBeUndefined();
    expect(replenishment.items.find((item) => item.productId === other)).toMatchObject({ onHandMilli: 4_000 });

    const approver = await analytics.turnover(analyticsCtx(false), query);
    expect(approver.blindCountActive).toBeUndefined();
    expect(approver.items.find((item) => item.productId === counted)).toMatchObject({ closingQtyMilli: 10_000 });

    // Rota antiga: o saldo antes/depois do movimento do produto contado some pelo mesmo recorte da empresa.
    const legacy = await new InventoryStockService(database).listMovements({ tenantId: A.tenantId, companyId: A.companyId, allUnits: true });
    const blind = blindScopeOf(await inTx((tx) => postgresCompanyBlindCounts(tx, A)));
    expect(legacy.filter((movement) => blind.hidesCompany(movement.productId)).map((movement) => movement.productId)).toEqual([counted]);
    expect(legacy.find((movement) => movement.productId === counted)).toMatchObject({ resultingStock: 10 });

    await counts.cancel(ctx('gerente-o11a'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    expect(await inTx((tx) => postgresCompanyBlindCounts(tx, A))).toEqual([]);
    const after = await analytics.turnover(analyticsCtx(true), query);
    expect(after.blindCountActive).toBeUndefined();
    expect(after.items.find((item) => item.productId === counted)).toMatchObject({ closingQtyMilli: 10_000 });
  });

  it('triagem O10 I1-c: no Postgres, o filtro "abaixo do mínimo" não decide a presença do produto em contagem cega (isento)', async () => {
    await adminCompanyScope(admin, A);
    await admin.query('UPDATE public.inventory_item_stock SET min_stock = 5 WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3::uuid', [A.tenantId, A.companyId, counted]);
    const repository = new PostgresStockLedgerRepository();
    const list = (exempt?: 'all' | string[]) => inTx((tx) => repository.listBalances(tx, A, { locationIds: [main], belowMinimum: true, limit: 50, offset: 0,
      ...(exempt ? { belowMinimumExempt: exempt } : {}) }));
    expect((await list()).rows.map((row) => row.productId)).not.toContain(counted);
    expect((await list([counted])).rows.map((row) => row.productId)).toContain(counted);
    expect((await list('all')).rows.map((row) => row.productId).sort()).toEqual([counted, other].sort());
  });

  it('contagem cega do depósito inteiro (sem recorte de produtos) esconde todos os produtos dele nas análises', async () => {
    const { count } = await counts.open(ctx('estoquista-o11a'), { locationId: main, blind: true }, KEY('abre-inteiro'), TODA_A_EMPRESA);
    const replenishment = await analytics.replenishment(analyticsCtx(true), { from: today(), to: today(), page: 1, pageSize: 50 });
    expect(replenishment.items.length).toBeGreaterThanOrEqual(2);
    expect(replenishment.items.every((item) => 'blindCount' in item && item.onHandMilli === undefined)).toBe(true);
    await counts.cancel(ctx('gerente-o11a'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
  });
});
