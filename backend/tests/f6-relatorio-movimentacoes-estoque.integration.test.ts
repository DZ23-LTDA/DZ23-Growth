import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { STOCK_MOVEMENTS_METRICS } from '../api/src/reports/catalog/metrics/movimentacoes-estoque.metrics.js';
import { metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresInventoryPositionReader } from '../api/src/reports/library/inventory-position.reader.js';
import { stockMovementsReport } from '../api/src/reports/library/stock-movements.report.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { StockMovementRow } from '../api/src/reports/library/stock-movements.report.js';
import type { ReportResult } from '../api/src/reports/types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-C7 (R-F6-22) no Postgres REAL (banco descartável dz23_f6_c7; leituras como dz23_app com RLS forçado), PELO MOTOR
 * (`postgresReportReadExecutor`: uma transação READ ONLY REPEATABLE READ) e pela rota HTTP da biblioteca. O razão é gravado
 * pelo serviço de verdade (`StockLedgerService`) e a contagem cega é aberta pelo `InventoryCountService`.
 *
 * Mesmo cenário do teste de unidade (`report-stock-movements.test.ts`): entrou 21,000; saiu 6,500; variação 14,500; valor
 * 16350; 7 movimentos; mais um movimento antigo sem depósito e, na empresa B, uma entrada que nunca aparece na A.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIOD = { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21' };
const START = new Date('2026-12-01T03:00:00.000Z');
const END = new Date('2026-12-22T03:00:00.000Z');
const CATALOG = [...METRIC_CATALOG.filter((metric) => !STOCK_MOVEMENTS_METRICS.some((own) => own.key === metric.key)), ...STOCK_MOVEMENTS_METRICS];
const lookup = metricLookupOf(CATALOG);

const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
const VIEWER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }]);
const APPROVER = access([{ resource: 'inventory', actions: ['view', 'approve'], ownOnly: false }]);
const NO_INVENTORY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);

describeWithDatabase('F6-C7: movimentações de estoque no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let counts: InventoryCountService<LedgerSqlClient>;

  async function asAdmin(scope: EstoqueScope, work: () => Promise<unknown>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scope, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await work();
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  /** Grava pelo razão e data o movimento (o razão grava o relógio; o cenário precisa de dezembro). */
  async function post(scope: EstoqueScope, at: string, reason: string, request: Omit<StockMovementRequest, 'effectKey' | 'reason' | 'origin' | 'lotId'>): Promise<string> {
    const effectKey = `c7i:${randomUUID()}`;
    const [row] = await database.withTenantScope(scope, (tx) => ledger.post(tx, scope, 'semeio-c7', [{ lotId: null, origin: { kind: 'teste', id: randomUUID() }, reason, effectKey, ...request }]));
    await asAdmin(scope, () => admin.query('UPDATE public.inventory_stock_movements SET created_at = $2::timestamptz WHERE id = $1::uuid', [row!.id, at]));
    return row!.id;
  }

  function run(options: { scope?: EstoqueScope; access?: EffectiveAccess; units?: string[]; query?: Record<string, unknown> } = {}) {
    const reportScope = reportScopeOf({ ...(options.scope ?? A), actorId: 'u-teste', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [], timeZone: TIME_ZONE, now: NOW });
    return runReport(stockMovementsReport, reportScope, { ...PERIOD, ...(options.query ?? {}) }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });
  }

  const countCtx = (actorId: string): InventoryActorContext => ({ scope: A, actorId, audit: async () => undefined });
  async function duringBlindCount<T>(input: { locationId: string; productIds?: string[] }, work: () => Promise<T>): Promise<T> {
    const { count } = await counts.open(countCtx('estoquista-c7'), { blind: true, ...input }, `chave-c7-cega-${randomUUID()}`, TODA_A_EMPRESA);
    try {
      return await work();
    } finally {
      await counts.cancel(countCtx('gerente-c7'), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    }
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    [A, B] = (await createTenantWithCompanies(admin, 'f6c7', 2)).scopes as [EstoqueScope, EstoqueScope];
    ids.u1 = await createBusinessUnit(admin, A, `C7U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.P = await createCatalogProduct(admin, A, { name: 'Farinha' });
    ids.Q = await createCatalogProduct(admin, A, { name: 'Açúcar' });
    ids.B = await createCatalogProduct(admin, B, { name: 'Item B' });
    ids.main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id.toLowerCase();
    ids.store = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', ids.u1!))).id.toLowerCase();
    ids.mainB = (await database.withTenantScope(B, (tx) => ledger.resolveDefaultSalesLocation(tx, B, 'semeio', null))).id.toLowerCase();
    const P = { productId: ids.P!, locationId: ids.main! };
    const Q = { productId: ids.Q!, locationId: ids.store! };
    await post(A, '2026-11-28T12:00:00Z', 'Compra anterior SINTETICO', { kind: 'purchase_receipt', ...P, qtyMilli: 10_000, valueCents: 10_000 });
    await post(A, '2026-12-02T12:00:00Z', 'Compra SINTETICO', { kind: 'purchase_receipt', ...P, qtyMilli: 10_000, valueCents: 12_000 });
    await post(A, '2026-12-03T12:00:00Z', 'Compra loja SINTETICO', { kind: 'purchase_receipt', ...Q, qtyMilli: 5_000, valueCents: 5_000 });
    const sale = await post(A, '2026-12-05T15:00:00Z', 'Venda SINTETICO', { kind: 'sale_output', ...P, qtyMilli: 5_000 });
    await post(A, '2026-12-06T15:00:00Z', 'Caixa SINTETICO', { kind: 'pos_sale', ...P, qtyMilli: 1_000 });
    await post(A, '2026-12-07T15:00:00Z', 'Estorno SINTETICO', { kind: 'sale_reversal', ...P, qtyMilli: 5_000, reversesMovementId: sale });
    await post(A, '2026-12-08T15:00:00Z', 'Quebra SINTETICO', { kind: 'adjustment', direction: 'out', ...P, qtyMilli: 500 });
    // 21/12 às 23h30 em Brasília (22/12 em UTC) entra; 22/12 à meia-noite fica fora.
    await post(A, '2026-12-22T02:30:00Z', 'Compra da noite SINTETICO', { kind: 'purchase_receipt', ...Q, qtyMilli: 1_000, valueCents: 1_000 });
    await post(A, '2026-12-22T03:00:00Z', 'Fora do período SINTETICO', { kind: 'purchase_receipt', ...Q, qtyMilli: 9_000, valueCents: 9_000 });
    await post(B, '2026-12-05T12:00:00Z', 'Compra B SINTETICO', { kind: 'purchase_receipt', productId: ids.B!, locationId: ids.mainB!, qtyMilli: 77_000, valueCents: 77_777 });
    // Movimento antigo (antes da F5): sem depósito e sem valor.
    ids.legacy = randomUUID();
    await asAdmin(A, () => admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, created_by, created_at)
      VALUES ($1, $2, $3, $4, 'entry', 3.000, 0, 3.000, 'Legado SINTETICO', 'teste:f6c7', '2026-12-01T12:00:00Z')`, [ids.legacy, A.tenantId, A.companyId, ids.P]));
  }, 120_000);

  afterAll(async () => {
    // O banco é descartável (a contagem de inventário não se apaga pelo gatilho): sem limpeza linha a linha.
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 60_000);

  it('lista e totais do período no fuso da empresa; o antigo sem depósito aparece e não soma; nada da empresa B', async () => {
    const result = await run();
    expect(result.rows.map((row) => [row.data, row.produto, row.tipo, row.quantidade, row.motivo])).toEqual([
      ['2026-12-21', 'Açúcar SINTETICO', 'Entrada', 1_000, 'Compra da noite SINTETICO'],
      ['2026-12-08', 'Farinha SINTETICO', 'Ajuste', -500, 'Quebra SINTETICO'],
      ['2026-12-07', 'Farinha SINTETICO', 'Entrada', 5_000, 'Estorno SINTETICO'],
      ['2026-12-06', 'Farinha SINTETICO', 'Saída', 1_000, 'Caixa SINTETICO'],
      ['2026-12-05', 'Farinha SINTETICO', 'Saída', 5_000, 'Venda SINTETICO'],
      ['2026-12-03', 'Açúcar SINTETICO', 'Entrada', 5_000, 'Compra loja SINTETICO'],
      ['2026-12-02', 'Farinha SINTETICO', 'Entrada', 10_000, 'Compra SINTETICO'],
      ['2026-12-01', 'Farinha SINTETICO', 'Entrada', 3_000, 'Legado SINTETICO'],
    ]);
    expect(result.totals).toEqual({
      movimentacoes_estoque_total: 8, movimentacoes_estoque_entradas: 5, movimentacoes_estoque_saidas: 2, movimentacoes_estoque_ajustes: 1,
      movimentacoes_estoque_quantidade_entrou: 21_000, movimentacoes_estoque_quantidade_saiu: 6_500, movimentacoes_estoque_quantidade_variacao: 14_500,
      estoque_valor_movimentado: 16_350,
    });
    const other = await run({ scope: B });
    expect(other.rows.map((row) => row.produtoId)).toEqual([ids.B]);
    expect((await run({ query: { produtoIds: ids.B, depositoIds: ids.mainB } })).rows).toEqual([]);
  });

  it('entradas − saídas do período = diferença do saldo do razão (quantidade e valor), geral e por depósito', async () => {
    const qtyAt = (locationIds: string[], endExclusive: Date) => database.withTenantScope(A, async (tx) => (await postgresInventoryPositionReader
      .positions(tx, { ...A, locationIds, productIds: [], endExclusive })).reduce((sum, row) => ({ qty: sum.qty + row.qtyMilli, value: sum.value + row.valueCents }), { qty: 0, value: 0 }));
    for (const locationIds of [[ids.main!, ids.store!], [ids.main!], [ids.store!]]) {
      const result = await run({ query: locationIds.length === 2 ? {} : { depositoIds: locationIds[0]! } });
      const before = await qtyAt(locationIds, START);
      const after = await qtyAt(locationIds, END);
      const { movimentacoes_estoque_quantidade_entrou: entrou, movimentacoes_estoque_quantidade_saiu: saiu } = result.totals;
      expect(entrou! - saiu!).toBe(after.qty - before.qty);
      expect(result.totals.estoque_valor_movimentado).toBe(after.value - before.value);
      expect(result.reconciliation).toHaveLength(1);
      expect(result.reconciliation[0]).toMatchObject({ sourceCents: after.value - before.value, differenceCents: 0 });
    }
    // Contra o saldo GUARDADO por depósito (não o razão): hoje − o que entrou depois (9,000) − o que havia antes (10,000).
    const stored = await database.withTenantScope(A, async (tx) => (await tx.execute(
      sql`SELECT (SUM(on_hand) * 1000)::bigint::text AS q FROM public.inventory_location_balances WHERE tenant_id = ${A.tenantId} AND company_id = ${A.companyId}`)).rows[0]);
    expect(Number((stored as { q: string }).q) - 9_000 - 10_000).toBe(14_500);
  });

  it('página no SQL com ordem estável: movimentos do mesmo instante, sem repetir nem pular, em qualquer tamanho de página', async () => {
    const tied = ['2026-10-10T12:00:00Z', '2026-10-10T12:00:00Z', '2026-10-10T12:00:00Z', '2026-10-10T12:00:00Z', '2026-10-10T12:00:00Z'];
    for (const at of tied) await post(A, at, 'Mesmo instante SINTETICO', { kind: 'purchase_receipt', productId: ids.P!, locationId: ids.main!, qtyMilli: 1, valueCents: 0 });
    const query = { from: '2026-10-01', to: '2026-10-31' };
    const all = (await run({ query })).rows.map((row) => row.id);
    expect(all).toEqual([...all].sort());
    for (const pageSize of [1, 2, 3]) {
      const seen: string[] = [];
      for (let page = 1; page <= Math.ceil(tied.length / pageSize); page += 1) {
        const result = await run({ query: { ...query, page: String(page), pageSize: String(pageSize) } });
        expect(result.page).toMatchObject({ page, pageSize, total: tied.length });
        seen.push(...result.rows.map((row) => row.id));
      }
      expect(seen).toEqual(all);
    }
  });

  it('F6-FECHO-REQ: cursor por chave: mesmo instante e microssegundos vizinhos, movimento que entra no meio do caminho e recusa fora da consulta', async () => {
    const buy = (at: string) => post(A, at, 'Cursor SINTETICO', { kind: 'purchase_receipt', productId: ids.P!, locationId: ids.main!, qtyMilli: 1, valueCents: 0 });
    for (const micro of ['000001', '000001', '000002', '000001', '000003']) await buy(`2026-09-10T12:00:00.${micro}Z`);
    const query = { from: '2026-09-01', to: '2026-09-30' };
    const all = (await run({ query })).rows.map((row) => row.id);
    expect(all).toHaveLength(5);
    for (const pageSize of ['1', '2', '3']) {
      const seen: string[] = [];
      let cursor: string | null | undefined;
      do {
        const result = await run({ query: { ...query, pageSize, ...(cursor ? { cursor } : {}) } });
        seen.push(...result.rows.map((row) => row.id));
        cursor = result.page!.nextCursor;
      } while (cursor);
      expect(cursor).toBeNull();
      expect(seen).toEqual(all);
    }
    const cursor = (await run({ query: { ...query, pageSize: '2' } })).page!.nextCursor!;
    await buy('2026-09-11T12:00:00Z');
    expect((await run({ query: { ...query, pageSize: '2', page: '2', cursor } })).rows.map((row) => row.id)).toEqual(all.slice(2, 4));
    for (const options of [{ scope: B, query: { ...query, cursor } }, { query: { ...query, cursor, to: '2026-09-29' } }, { query: { ...query, cursor, produtoIds: ids.Q } }]) {
      await expect(run(options)).rejects.toMatchObject({ code: 'REPORT_CURSOR_INVALID', statusCode: 400 });
    }
  });

  it('unidade: membro sem unidade só vê o depósito sem unidade; com a U1, os dois; ninguém sem custo recebe valor', async () => {
    const none = await run({ access: VIEWER, units: [] });
    expect(new Set(none.rows.map((row) => row.produtoId))).toEqual(new Set([ids.P]));
    expect(none.partial).toBe(true);
    expect((await run({ access: VIEWER, units: [], query: { depositoIds: ids.store } })).rows).toEqual([]);
    const unit = await run({ access: VIEWER, units: [ids.u1!] });
    expect(unit.rows).toHaveLength(8);
    expect(unit.rows.every((row) => row.valorCents === null)).toBe(true);
    expect(unit.totals.estoque_valor_movimentado).toBeNull();
    expect(unit.reconciliation).toEqual([]);
  });

  it('contagem cega aberta de verdade: a linha some sem número e os totais ficam vazios; quem aprova vê; cancelada, tudo volta', async () => {
    await duringBlindCount({ locationId: ids.main!, productIds: [ids.P!] }, async () => {
      const hidden = await run({ access: VIEWER, units: [ids.u1!] });
      for (const row of hidden.rows) {
        expect([row.quantidade === null, row.contagemCega], row.motivo ?? '').toEqual(row.produtoId === ids.P ? [true, true] : [false, false]);
      }
      expect(hidden.totals).toMatchObject({
        movimentacoes_estoque_total: 8, movimentacoes_estoque_quantidade_entrou: null, movimentacoes_estoque_quantidade_saiu: null, movimentacoes_estoque_quantidade_variacao: null,
      });
      const firstPage = await run({ access: VIEWER, units: [ids.u1!], query: { pageSize: '1' } });
      expect(firstPage.rows[0]).toMatchObject({ quantidade: 1_000, contagemCega: false });
      expect(firstPage.totals.movimentacoes_estoque_quantidade_variacao).toBeNull();
      expect((await run({ access: APPROVER, units: [ids.u1!] })).totals.movimentacoes_estoque_quantidade_variacao).toBe(14_500);
    });
    // A contagem no depósito da U1 esconde o produto também de quem não vê esse depósito.
    await duringBlindCount({ locationId: ids.store! }, async () => {
      const result = await run({ access: VIEWER, units: [] });
      expect(result.rows.length).toBeGreaterThan(0);
      expect(result.rows.every((row) => row.quantidade === null && row.contagemCega)).toBe(true);
    });
    expect((await run({ access: VIEWER, units: [ids.u1!] })).totals.movimentacoes_estoque_quantidade_variacao).toBe(14_500);
  });

  it('rota HTTP: 200 com o relatório; perfil sem estoque recebe 403 com a consulta inválida, antes de abrir a transação', async () => {
    const userId = `u-c7-${randomUUID().slice(0, 8)}`;
    const stamp = '2026-12-01T00:00:00.000Z';
    const real = postgresReportReadExecutor(database);
    const opened = vi.fn();
    const context = await buildTestApp({}, {
      moduleAccess: new InMemoryWorkspaceModuleAccessService(),
      usersFallbackData: { users: [{ id: userId, email: 'estoquista-f6c7@exemplo.test', status: 'active', profile: { displayName: 'Estoquista SINTETICO' }, createdAt: stamp, updatedAt: stamp }] },
      companiesFallbackData: { companies: [{ id: A.companyId, tenantId: A.tenantId, slug: `f6c7-${A.companyId.slice(0, 8)}`, name: 'Empresa A SINTETICO', status: 'active',
        type: 'services_and_commerce', createdAt: stamp, updatedAt: stamp }] },
      membershipFallbackData: {
        tenantMemberships: [{ actorId: userId, tenantId: A.tenantId, role: 'operator', status: 'active' }],
        companyMemberships: [{ actorId: userId, tenantId: A.tenantId, companyId: A.companyId, role: 'manager', status: 'active' }],
      },
      reportsLibrary: {
        reports: [stockMovementsReport as unknown as AnyLibraryReport], metricCatalog: CATALOG, timeZoneOf: postgresCompanyTimeZone(database), now: () => NOW,
        executor: { run: (input, work) => { opened(); return real.run(input, work); } },
      },
    });
    try {
      await context.app.ready();
      const forRequest = vi.spyOn(context.app.access, 'forRequest').mockResolvedValue(VIEWER);
      const issued = Math.floor(Date.now() / 1_000);
      const token = await new SignJWT({ tenantId: A.tenantId, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ tenantId: A.tenantId, companyId: A.companyId }] } satisfies Partial<JwtClaimsPayload>)
        .setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test').setSubject(userId).setIssuedAt(issued).setExpirationTime(issued + 3_600)
        .sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
      const get = (url: string) => context.app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });
      const url = '/api/reports/library/movimentacoes_estoque';

      const response = await get(`${url}?preset=personalizado&from=2026-12-01&to=2026-12-21&pageSize=2`);
      expect(response.statusCode, response.body).toBe(200);
      const report = response.json().data.report as ReportResult<StockMovementRow>;
      // Membro sem unidade: os 5 da Farinha e o antigo.
      expect(report.page).toEqual({ page: 1, pageSize: 2, total: 6, nextCursor: expect.stringMatching(/^[\w-]+$/u) });
      expect(report.rows).toHaveLength(2);
      expect(opened).toHaveBeenCalledTimes(1);

      forRequest.mockResolvedValue(NO_INVENTORY);
      const denied = await get(`${url}?from=lixo`);
      expect(denied.statusCode, denied.body).toBe(403);
      expect(opened).toHaveBeenCalledTimes(1);
    } finally {
      vi.restoreAllMocks();
      await context.close();
    }
  });
});
