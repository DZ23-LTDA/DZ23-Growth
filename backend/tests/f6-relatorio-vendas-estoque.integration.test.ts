import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { InventoryAnalyticsService, postgresInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { PosSalesReportService, PostgresPosSalesReportReader } from '../api/src/pos/reports/index.js';
import { DrizzlePricingRepository } from '../api/src/pricing/index.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { INVENTORY_METRICS } from '../api/src/reports/catalog/metrics/estoque.metrics.js';
import { SALES_METRICS } from '../api/src/reports/catalog/metrics/vendas.metrics.js';
import { metricLookupOf, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { inventoryReport } from '../api/src/reports/library/inventory.report.js';
import { postgresSalesChannelReader } from '../api/src/reports/library/sales-channel.reader.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { SalesReportService } from '../api/src/sales-reports/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { SalesDocumentDraft } from '../api/src/sales/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F6-C5 no Postgres REAL (banco descartável dz23_f6_c5, todas as migrações; leituras como dz23_app com RLS forçado). Os
 * relatórios rodam PELO MOTOR da B2 (`runReport` + `postgresReportReadExecutor`: UMA transação READ ONLY REPEATABLE READ com
 * tempo-limite) e são comparados com os serviços ANTIGOS lendo pelos seus próprios leitores de produção
 * (`DrizzleSalesRepository` da F2-C8, `PostgresPosSalesReportReader` da F5-R1, `postgresInventoryAnalyticsBackend` da F5-B7).
 *
 * Vendas (empresa A, fuso America/Sao_Paulo, "agora" 21/12/2026 12h):
 *   - V1 (Vendas, dona "u-ana") confirmada em 05/12: P1 2 × R$ 150,00 + P2 1 × R$ 200,00 = 50000;
 *   - venda do PDV em 06/12 12h (turno aberto por "u-bruno"): P1 1 × R$ 120,00 = 12000, ESPELHADA em Vendas (origem pdv,
 *     dono "sistema:pdv", como `pos/pos-sales.bridge.ts` grava);
 *   - V2 20000 cancelada (07/12); V0 40000 em 15/11 (período anterior).
 *   Empresa B (mesmo inquilino): venda de 77777 em 05/12 — nunca aparece na A.
 * Estoque (empresa A): o cenário da C2/ADR-0007 no razão REAL (`StockLedgerService` + `PostgresStockLedgerRepository`), datado
 * em dezembro; produto Q no depósito da unidade U1; uma entrada DEPOIS de 21/12 (hoje real) que não pode entrar na posição.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const TIME_ZONE = 'America/Sao_Paulo';
const NOW = new Date('2026-12-21T15:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-21' } as const;
const lookup = metricLookupOf([...METRIC_CATALOG, ...SALES_METRICS, ...INVENTORY_METRICS]);

const access = (grants: EffectiveAccess['grants'], isOwner = false): EffectiveAccess => ({
  profileId: 'teste', profileName: 'Perfil SINTETICO', isOwner, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
});
const OWNER = access([], true);
const ANA = access([{ resource: 'sales', actions: ['view'], ownOnly: true }, { resource: 'pos', actions: ['view'], ownOnly: true }, { resource: 'inventory', actions: ['view'], ownOnly: false }]);
const SALES_ONLY = access([{ resource: 'sales', actions: ['view'], ownOnly: false }]);
const SELLER = access([{ resource: 'inventory', actions: ['view'], ownOnly: false }]);

describeWithDatabase('F6-C5: vendas por canal e posição de estoque no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  const ids: Record<string, string> = {};
  let number = 9000;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-21' });
  let keyCount = 0;

  async function seeUnits(scope: EstoqueScope): Promise<void> {
    await adminCompanyScope(admin, scope);
    await admin.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [scope.companyId === A.companyId ? ids.u1 : '']);
  }

  async function sale(scope: EstoqueScope, draft: Partial<SalesDocumentDraft> & Pick<SalesDocumentDraft, 'issueDate' | 'items'>, cancel = false): Promise<string> {
    number += 1;
    const repository = new DrizzleSalesRepository(database);
    return database.withTenantScope(scope, async (tx) => {
      const created = await repository.create(tx, scope, {
        kind: 'venda', number, status: 'confirmada', partyId: scope.companyId === A.companyId ? ids.clienteA! : ids.clienteB!, ownerId: 'u-ana', ...draft,
      } as SalesDocumentDraft, 'teste:f6c5');
      if (cancel) await repository.transition(tx, scope, created.id, 'cancelada', 'teste:f6c5', 'Cancelada no cenário SINTETICO');
      return created.id;
    });
  }

  async function posSale(input: { at: string; productId: string; totalCents: number }): Promise<string> {
    const id = randomUUID();
    await seeUnits(A);
    await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, business_unit_id, register_id, terminal_id, vendor, discount, subtotal, total, status,
        discount_cents, subtotal_cents, total_cents, change_cents, created_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, $5, NULL, 0, $6, $6, 'concluida', 0, $7, $7, 0, $8, 'teste:f6c5')`,
    [id, A.tenantId, A.companyId, ids.shift, ids.terminal, (input.totalCents / 100).toFixed(2), input.totalCents, input.at]);
    await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
      VALUES ($1, $2, $3, $4, $5, 'Parafuso SINTETICO', '1.000', $6, $7, 0, 0)`,
    [randomUUID(), A.tenantId, A.companyId, id, input.productId, (input.totalCents / 100).toFixed(2), input.totalCents]);
    await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'dinheiro', $5, $6)`,
      [randomUUID(), A.tenantId, A.companyId, id, (input.totalCents / 100).toFixed(2), input.totalCents]);
    return id;
  }

  const post = (phase: string, requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'>>) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'semeio-c5',
    requests.map((request) => ({ ...request, effectKey: `c5i:${phase}:${keyCount += 1}`, reason: 'SINTETICO F6-C5' }))));

  /** Data os movimentos de uma fase (o razão grava o instante do relógio; o cenário precisa de dezembro). */
  async function datePhase(phase: string, instant: string): Promise<void> {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $3::timestamptz WHERE tenant_id = $1 AND company_id = $2 AND effect_key LIKE $4',
        [A.tenantId, A.companyId, instant, `c5i:${phase}:%`]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  function runSales(scope: EstoqueScope, options: { access?: EffectiveAccess; actorId?: string; units?: string[]; query?: Record<string, unknown> } = {}) {
    const reportScope = reportScopeOf({ ...scope, actorId: options.actorId ?? 'u-dono', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [], timeZone: TIME_ZONE, now: NOW });
    return runReport(salesReport, reportScope, options.query ?? {}, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });
  }

  function runInventory(options: { access?: EffectiveAccess; units?: string[]; query?: Record<string, unknown> } = {}) {
    const reportScope = reportScopeOf({ ...A, actorId: 'u-teste', access: options.access ?? OWNER, memberBusinessUnitIds: options.units ?? [], timeZone: TIME_ZONE, now: NOW });
    return runReport(inventoryReport, reportScope, { data: '2026-12-21', ...(options.query ?? {}) }, { executor: postgresReportReadExecutor(database), now: () => NOW, metricLookup: lookup });
  }

  const f2Service = () => new SalesReportService({
    sales: new DrizzleSalesRepository(database), receivables: createLedgerReceivablesAdapter(database), parties: new DrizzlePartiesRepository(database),
    salespeople: new DrizzlePricingRepository(database), now: () => NOW,
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const created = await createTenantWithCompanies(admin, 'f6c5', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    ids.u1 = await createBusinessUnit(admin, A, `C5U1${randomUUID().slice(0, 4).toUpperCase()}`);
    ids.p1 = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.p2 = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.pB = await createCatalogProduct(admin, B, { name: 'Item B' });
    ids.P = await createCatalogProduct(admin, A, { name: 'Produto P' });
    ids.Q = await createCatalogProduct(admin, A, { name: 'Produto Q' });
    for (const [scope, key] of [[A, 'clienteA'], [B, 'clienteB']] as const) {
      ids[key] = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer']::text[], 'Cliente SINTETICO', 'dono', 'teste:f6c5', 'teste:f6c5')`, [ids[key], scope.tenantId, scope.companyId]);
    }

    // Vendas (F2) — inclusive o espelho da venda do PDV (origem pdv), como a ponte do PDV grava.
    ids.v1 = await sale(A, { issueDate: '2026-12-05', items: [
      { itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '2', unitPriceCents: 15000 },
      { itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] });
    ids.mirror = await sale(A, { issueDate: '2026-12-06', origin: 'pdv', ownerId: 'sistema:pdv', internalNotes: '{"pdvSaleId":"SINTETICO"}',
      items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 12000 }] });
    ids.v2 = await sale(A, { issueDate: '2026-12-07', items: [{ itemId: ids.p2!, description: 'Porca SINTETICO', quantity: '1', unitPriceCents: 20000 }] }, true);
    ids.v0 = await sale(A, { issueDate: '2026-11-15', items: [{ itemId: ids.p1!, description: 'Parafuso SINTETICO', quantity: '1', unitPriceCents: 40000 }] });
    ids.vB = await sale(B, { issueDate: '2026-12-05', items: [{ itemId: ids.pB!, description: 'Item B SINTETICO', quantity: '1', unitPriceCents: 77777 }] });

    // Caixa (F5-R1): terminal, turno aberto por u-bruno e a venda de 06/12 12h em Brasília.
    ids.terminal = randomUUID();
    ids.shift = randomUUID();
    await seeUnits(A);
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Caixa SINTETICO', $4, 'teste:f6c5', 'teste:f6c5')`, [ids.terminal, A.tenantId, A.companyId, `C5-${ids.terminal.slice(0, 6).toUpperCase()}`]);
    await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
      VALUES ($1, $2, $3, NULL, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-06T11:00:00Z', 'u-bruno')`, [ids.shift, A.tenantId, A.companyId, ids.terminal]);
    ids.pos1 = await posSale({ at: '2026-12-06T15:00:00Z', productId: ids.p1!, totalCents: 12000 });

    // Estoque: depósito principal (sem unidade) e o da unidade U1; cenário da C2 no razão real, datado em dezembro.
    ids.main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    ids.store = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', ids.u1!))).id;
    const P = ids.P!;
    const main = ids.main!;
    await post('r1', [{ kind: 'purchase_receipt', productId: P, locationId: main, lotId: null, qtyMilli: 10_000, valueCents: 10_000, origin: { kind: 'teste', id: randomUUID() } }]);
    await post('r2', [{ kind: 'purchase_receipt', productId: P, locationId: main, lotId: null, qtyMilli: 10_000, valueCents: 12_000, origin: { kind: 'teste', id: randomUUID() } }]);
    await post('r3', [{ kind: 'purchase_receipt', productId: ids.Q!, locationId: ids.store!, lotId: null, qtyMilli: 5_000, valueCents: 5_000, origin: { kind: 'teste', id: randomUUID() } }]);
    const [saleOut] = await post('v1', [{ kind: 'sale_output', productId: P, locationId: main, lotId: null, qtyMilli: 5_000, origin: { kind: 'venda', id: randomUUID() } }]);
    await post('p1', [{ kind: 'pos_sale', productId: P, locationId: main, lotId: null, qtyMilli: 1_000, origin: { kind: 'venda', id: randomUUID() } }]);
    await post('e1', [{ kind: 'sale_reversal', productId: P, locationId: main, lotId: null, qtyMilli: 5_000, reversesMovementId: saleOut!.id, origin: { kind: 'venda_cancelada', id: randomUUID() } }]);
    await post('o1', [{ kind: 'service_order_consume', productId: P, locationId: main, lotId: null, qtyMilli: 2_000, origin: { kind: 'venda', id: randomUUID() } }]);
    for (const [phase, instant] of [['r1', '2026-12-02T12:00:00Z'], ['r2', '2026-12-03T12:00:00Z'], ['r3', '2026-12-03T13:00:00Z'], ['v1', '2026-12-05T15:00:00Z'],
      ['p1', '2026-12-06T15:00:00Z'], ['e1', '2026-12-07T15:00:00Z'], ['o1', '2026-12-08T15:00:00Z']] as const) await datePhase(phase, instant);
    // Depois da data da posição (fica com o instante real de hoje, 22/12 ou depois): não entra na posição de 21/12.
    await post('depois', [{ kind: 'purchase_receipt', productId: P, locationId: main, lotId: null, qtyMilli: 1_000, valueCents: 999, origin: { kind: 'teste', id: randomUUID() } }]);
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]).catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('faturamento consolidado: a venda do PDV espelhada em Vendas conta UMA vez (62000, não 74000); 2 vendas; ticket médio 31000', async () => {
    const result = await runSales(A);
    expect(result.period).toEqual(PERIOD);
    expect(result.totals).toMatchObject({ faturamentoCents: 62000, vendas: 2, ticketMedioCents: 31000, faturamentoVendasCents: 50000, faturamentoPdvCents: 12000 });
    expect(result.totals.faturamentoCents).not.toBe(74000);
    expect(result.timeZone).toBe(TIME_ZONE);
  });

  it('por canal: Vendas 50000 (1) e PDV 12000 (1); comparação dez × nov: deltaCents 22000, percentBp 5500', async () => {
    const result = await runSales(A, { query: { comparison: 'periodo_anterior' } });
    expect(result.rows).toEqual([
      { chave: 'vendas', rotulo: 'Vendas', canal: 'vendas', vendas: 1, faturamentoCents: 50000, devolucoesCents: 0, faturamentoLiquidoCents: 50000 },
      { chave: 'pdv', rotulo: 'PDV (caixa)', canal: 'pdv', vendas: 1, faturamentoCents: 12000, devolucoesCents: 0, faturamentoLiquidoCents: 12000 },
    ]);
    expect(result.totalsComparison?.faturamentoCents).toMatchObject({ currentCents: 62000, previousCents: 40000, deltaCents: 22000, percentBp: 5500 });
  });

  it('igual ao relatório de vendas da F2 (netCents 62000, com o espelho) e o canal PDV igual ao relatório do caixa (12000); conferência com diferença 0', async () => {
    const f2 = await f2Service().summary(A, { ...PERIOD, groupBy: 'dia', kind: 'venda' }, { canSeeReceivables: false });
    const caixa = await new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database), now: () => NOW })
      .report({ ...A, businessUnitIds: [ids.u1!] }, PERIOD, { actorId: 'u-dono', ownOnly: false });
    expect(f2.totals.netCents).toBe(62000);
    expect(caixa.totals.totalCents).toBe(12000);
    const result = await runSales(A);
    expect(result.totals.faturamentoCents).toBe(f2.totals.netCents);
    expect(result.totals.faturamentoPdvCents).toBe(caixa.totals.totalCents);
    expect(result.reconciliation.map((line) => [line.reportCents, line.sourceCents, line.differenceCents])).toEqual([[62000, 62000, 0], [12000, 12000, 0], [50000, 50000, 0], [0, 0, 0]]);
  });

  it('os leitores sobre o tx do relatório dão EXATAMENTE os relatórios das rotas antigas (F2 por item e cliente; caixa)', async () => {
    for (const groupBy of ['item', 'cliente', 'dia'] as const) {
      const query = { ...PERIOD, groupBy, kind: 'venda' as const };
      const viaTx = await database.withTenantScope(A, (tx) => new SalesReportService({ ...postgresSalesChannelReader.salesReaders(tx, 'todas'), now: () => NOW })
        .summary(A, query, { canSeeReceivables: false }));
      expect(viaTx, groupBy).toEqual(await f2Service().summary(A, query, { canSeeReceivables: false }));
    }
    const posScope = { ...A, businessUnitIds: [ids.u1!] };
    const viaTx = await database.withTenantScope(posScope, (tx) => new PosSalesReportService({ reader: postgresSalesChannelReader.posReader(tx), now: () => NOW })
      .report(posScope, PERIOD, { actorId: 'u-dono', ownOnly: false }));
    expect(viaTx).toEqual(await new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database), now: () => NOW }).report(posScope, PERIOD, { actorId: 'u-dono', ownOnly: false }));
  });

  it('vendedora Ana ("só os seus" em vendas e no caixa) só vê 50000', async () => {
    const result = await runSales(A, { access: ANA, actorId: 'u-ana' });
    expect(result.totals).toMatchObject({ faturamentoCents: 50000, faturamentoVendasCents: 50000, faturamentoPdvCents: 0 });
    expect(result.partial).toBe(true);
  });

  it('sem pos.view o canal PDV sai restricted e o total é só do canal Vendas', async () => {
    const result = await runSales(A, { access: SALES_ONLY, actorId: 'u-gerente' });
    expect(result.restricted).toEqual(['canal_pdv']);
    expect(result.totals).toMatchObject({ faturamentoCents: 50000, faturamentoPdvCents: null });
  });

  it('empresa B soma só a venda dela (77777); nada da A entra (e vice-versa)', async () => {
    const result = await runSales(B);
    expect(result.totals).toMatchObject({ faturamentoCents: 77777, vendas: 1, faturamentoPdvCents: 0 });
  });

  it('posição em 21/12 (dono): P 17,000 un, 18700, custo médio "11.0000"; Q 5,000, 5000; conferência com inventory_item_stock voltado à data, diferença 0', async () => {
    const result = await runInventory();
    const byProduct = new Map(result.rows.map((row) => [row.produtoId, row]));
    expect(byProduct.get(ids.P!)).toMatchObject({ depositoId: ids.main, loteId: null, quantidadeMilli: 17_000, valorCents: 18_700, custoMedioExibido: '11,00' });
    expect(byProduct.get(ids.Q!)).toMatchObject({ depositoId: ids.store, quantidadeMilli: 5_000, valorCents: 5_000, custoMedioExibido: '10,00' });
    expect(result.totals).toEqual({ estoqueQuantidadeMilli: 22_000, estoqueValorCents: 23_700 });
    expect(result.reconciliation).toEqual([expect.objectContaining({ reportCents: 23_700, sourceCents: 23_700, differenceCents: 0 })]);
    // O valor guardado HOJE inclui a entrada de depois de 21/12 (999): a conferência volta à data.
    const stored = await database.withTenantScope(A, async (tx) => (await tx.execute(
      sql`SELECT COALESCE(SUM(stock_value_cents), 0)::text AS v FROM public.inventory_item_stock WHERE tenant_id = ${A.tenantId} AND company_id = ${A.companyId}`)).rows[0]);
    expect(Number((stored as { v: string }).v)).toBe(23_700 + 999);
  });

  it('vendedor vê quantidade e não valor; membro sem unidade não vê o depósito da unidade U1', async () => {
    const seller = await runInventory({ access: SELLER, units: [] });
    expect(seller.rows.map((row) => [row.produtoId, row.quantidadeMilli, row.valorCents, row.custoMedioExibido])).toEqual([[ids.P, 17_000, null, null]]);
    expect(seller.restricted).toEqual(['estoque_valor', 'estoque_custo_medio_exibido']);
    expect(seller.partial).toBe(true);
    const unitMember = await runInventory({ access: SELLER, units: [ids.u1!] });
    expect(unitMember.rows.map((row) => row.produtoId).sort()).toEqual([ids.P, ids.Q].sort());
  });

  it('a posição é na data: em 01/12 (antes de tudo) não há linha', async () => {
    const result = await runInventory({ query: { data: '2026-12-01' } });
    expect(result.rows).toEqual([]);
    expect(result.totals).toEqual({ estoqueQuantidadeMilli: 0, estoqueValorCents: 0 });
  });

  it('ABC igual ao /api/inventory/v2/analytics/abc (serviço da F5-B7 com o backend do Postgres)', async () => {
    const result = await runInventory({ query: { preset: 'personalizado', from: '2026-12-01', to: '2026-12-21', incluirAnalises: 'true' } });
    const service = new InventoryAnalyticsService({ backend: postgresInventoryAnalyticsBackend(database), now: () => NOW });
    const abc = await service.abc({ scope: A, canViewCost: true, visible: () => true }, { ...PERIOD, page: 1, pageSize: 200 });
    const expected = new Map(abc.items.map((item) => [item.productId.toLowerCase(), item.cls]));
    expect(result.rows.length).toBeGreaterThan(0);
    for (const row of result.rows) expect(row.curvaAbc, row.produto).toBe(expected.get(row.produtoId));
    expect(result.rows.find((row) => row.produtoId === ids.P)!.curvaAbc).toBe('A');
    const turnover = await service.turnover({ scope: A, canViewCost: true, visible: () => true }, { ...PERIOD, page: 1, pageSize: 200 });
    const turns = new Map(turnover.items.map((item) => [item.productId.toLowerCase(), 'turnsByQuantity' in item ? item.turnsByQuantity ?? null : null]));
    for (const row of result.rows) expect(row.giroQuantidade, row.produto).toBe(turns.get(row.produtoId)?.replace('.', ',') ?? null);
  });
});
