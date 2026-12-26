import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryAnalyticsService, PostgresInventoryAnalyticsRepository, postgresInventoryAnalyticsBackend } from '../api/src/inventory/analytics/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, databaseErrorCode, findDivergences } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { legacyProductAggregates } from './helpers/f6-fix-perf-estoque-legado.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { AnalyticsContext } from '../api/src/inventory/analytics/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B7 — indicadores de estoque no Postgres real (dz23_app com RLS forçado), números conferidos à mão contra o razão de um
 * cenário montado pelo PRÓPRIO razão (StockLedgerService) e pedidos de compra gravados pelo migrador:
 *   - curva ABC pelo custo das saídas do período: Vendas, PDV, consumo de OS (com devolução parcial) e de produção entram;
 *     estorno anula a saída; transferência interna não conta; produto sem movimento = C; empate pelo id;
 *   - giro = CMV ÷ estoque médio (abertura e fechamento pelo razão, com movimento DEPOIS do período fora da conta) e cobertura;
 *   - reposição: disponível − reserva − bloqueio − lote vencido; pedidos aprovados/parcialmente recebidos em aberto convertidos
 *     (caixa com 12); múltiplo da linha de pedido mais recente (o cancelado não conta); nunca negativa;
 *   - unidade fora do alcance não aparece; quem não vê custo não recebe valor; a empresa B não vê nada da A;
 *   - numeric(15,3) ↔ milésimos e bigint ↔ centavos; a leitura é REPEATABLE READ READ ONLY (o banco recusa escrita);
 *   - o índice (empresa, produto, instante) serve a soma por produto; nenhuma transação fica aberta no fim.
 * Os instantes do cenário (antes, durante e depois do período) são gravados pelo razão e depois DATADOS pelo migrador, numa
 * transação com o gatilho de só-inserção desligado SÓ nela (o mesmo mecanismo da limpeza comum). Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const NOW = new Date('2026-12-18T15:00:00.000Z');
const PERIOD = { from: '2026-12-01', to: '2026-12-10' };
const PAGE = { page: 1, pageSize: 50 };
const INSTANTS = { antes: '2026-11-20T12:00:00.000Z', durante: '2026-12-05T15:00:00.000Z', depois: '2026-12-15T12:00:00.000Z' } as const;
type Phase = keyof typeof INSTANTS;

describeWithDatabase('F5-B7: indicadores de estoque (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-18' });
  let service: InventoryAnalyticsService<LedgerSqlClient>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let main = '';
  let store = '';
  let hidden = '';
  let unit1 = '';
  const P: Record<string, string> = {};
  const supplier = randomUUID();
  let keyCount = 0;

  const post = (phase: Phase, requests: Array<Omit<StockMovementRequest, 'effectKey' | 'reason'>>) => database.withTenantScope(A, (tx) => ledger.post(tx, A, 'semeio-b7',
    requests.map((request) => ({ ...request, effectKey: `b7i:${phase}:${keyCount += 1}`, reason: 'SINTETICO F5-B7' }))));
  const receipt = (phase: Phase, productId: string, qtyMilli: number, valueCents: number, locationId = main, extra: Partial<StockMovementRequest> = {}) =>
    post(phase, [{ kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: randomUUID() }, ...extra }]);
  const out = (phase: Phase, kind: 'sale_output' | 'pos_sale' | 'service_order_consume', productId: string, qtyMilli: number, locationId = main) =>
    post(phase, [{ kind, productId, locationId, lotId: null, qtyMilli, origin: { kind: 'venda', id: randomUUID() } }]);

  /** Data os movimentos de uma fase (o razão grava o instante do relógio; o cenário precisa de passado). */
  async function datePhase(phase: Phase) {
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query('ALTER TABLE public.inventory_stock_movements DISABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('UPDATE public.inventory_stock_movements SET created_at = $3::timestamptz WHERE tenant_id = $1 AND company_id = $2 AND effect_key LIKE $4',
        [A.tenantId, A.companyId, INSTANTS[phase], `b7i:${phase}:%`]);
      await admin.query('ALTER TABLE public.inventory_stock_movements ENABLE TRIGGER trg_inventory_stock_movements_append_only');
      await admin.query('COMMIT');
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  }

  async function insertOrder(options: { status: string; createdAt: string; locationId: string; lines: Array<{ productId: string; qty: string; factor: string; received?: string }> }) {
    const id = randomUUID();
    const sequence = (keyCount += 1);
    const approved = ['aprovado', 'parcialmente_recebido', 'recebido'].includes(options.status);
    const submitted = options.status !== 'rascunho' && options.status !== 'cancelado';
    const goods = options.lines.reduce((sum, line) => sum + Math.round(Number(line.qty) * 1_000), 0);
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.purchase_orders (id, tenant_id, company_id, number, sequence_number, status, supplier_party_id, location_id, payment_terms,
        goods_cents, total_cents, legacy_source, submitted_at, submitted_by, approved_at, approved_by, cancelled_at, cancelled_by, cancel_reason, created_by, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '[{"days": 30, "percentPpm": 1000000}]'::jsonb, $9, $9, 'teste-f5-b7', $10, $11, $12, $13, $14, $15, $16, 'comprador-b7', $17::timestamptz)`,
    [id, A.tenantId, A.companyId, `PC-${String(sequence).padStart(6, '0')}`, sequence, options.status, supplier, options.locationId, goods,
      submitted ? options.createdAt : null, submitted ? 'comprador-b7' : null, approved ? options.createdAt : null, approved ? 'gerente-b7' : null,
      options.status === 'cancelado' ? options.createdAt : null, options.status === 'cancelado' ? 'gerente-b7' : null, options.status === 'cancelado' ? 'Cancelado SINTETICO' : null,
      options.createdAt]);
    let lineNo = 0;
    for (const line of options.lines) {
      lineNo += 1;
      // preço 1000 centavos × quantidade inteira = total exato (sem arredondar).
      await admin.query(`INSERT INTO public.purchase_order_lines (tenant_id, company_id, order_id, line_no, product_id, description, qty, purchase_unit, conversion_factor,
          unit_price_cents, line_total_cents, received_qty, created_by)
        VALUES ($1, $2, $3, $4, $5, 'Item SINTETICO', $6::numeric, 'CX', $7::numeric, 1000, $8, $9::numeric, 'comprador-b7')`,
      [A.tenantId, A.companyId, id, lineNo, line.productId, line.qty, line.factor, Math.round(Number(line.qty) * 1_000), line.received ?? '0']);
    }
    return id;
  }

  const owner = (): AnalyticsContext => ({ scope: A, canViewCost: true, visible: () => true });
  const onlyUnit1 = (): AnalyticsContext => ({ scope: A, canViewCost: true, visible: (location) => location.businessUnitId === null || location.businessUnitId === unit1 });
  const noUnitNoCost = (): AnalyticsContext => ({ scope: A, canViewCost: false, visible: (location) => location.businessUnitId === null });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    service = new InventoryAnalyticsService({ backend: postgresInventoryAnalyticsBackend(database), now: () => NOW });
    const created = await createTenantWithCompanies(admin, 'b7-indicadores', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    unit1 = await createBusinessUnit(admin, A, 'LOJAB71');
    const unit2 = await createBusinessUnit(admin, A, 'LOJAB72');
    main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    store = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', unit1))).id;
    hidden = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', unit2))).id;
    await database.withTenantScope(B, (tx) => ledger.resolveDefaultSalesLocation(tx, B, 'semeio', null));
    for (const [key, name] of [['p1', 'Caneta'], ['p2', 'Caderno'], ['p3', 'Borracha'], ['p4', 'Tinta'], ['p5', 'Régua'], ['p6', 'Kit pintura'], ['p8', 'Peça de OS']] as const) {
      P[key] = await createCatalogProduct(admin, A, { name });
    }
    P.p7 = await createCatalogProduct(admin, A, { name: 'Iogurte', tracksLots: true, tracksExpiry: true });
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier'], 'Fornecedor SINTETICO F5-B7', 'dono-1', 'dono-1', 'dono-1')`, [supplier, A.tenantId, A.companyId]);

    // Antes do período.
    await receipt('antes', P.p1!, 100_000, 10_000);
    await receipt('antes', P.p2!, 50_000, 5_000);
    await receipt('antes', P.p3!, 10_000, 2_000);
    await receipt('antes', P.p4!, 20_000, 4_000);
    await receipt('antes', P.p5!, 30_000, 9_000, hidden);
    await receipt('antes', P.p8!, 10_000, 3_000);
    await receipt('antes', P.p7!, 10_000, 1_000, main, { newLot: { code: 'L-VENCIDO', expiresOn: '2026-12-17' } });
    await receipt('antes', P.p7!, 4_000, 400, main, { newLot: { code: 'L-BOM', expiresOn: '2027-06-30' } });
    await datePhase('antes');

    // No período.
    await out('durante', 'sale_output', P.p1!, 40_000);
    const [cancelled] = await out('durante', 'sale_output', P.p1!, 10_000);
    await post('durante', [{ kind: 'sale_reversal', productId: P.p1!, locationId: main, lotId: null, qtyMilli: 10_000, reversesMovementId: cancelled!.id, origin: { kind: 'venda_cancelada', id: randomUUID() } }]);
    await out('durante', 'pos_sale', P.p2!, 20_000);
    const op = randomUUID();
    await post('durante', [
      { kind: 'production_consume', productId: P.p4!, locationId: main, lotId: null, qtyMilli: 5_000, origin: { kind: 'producao', id: op, lineId: 'c1' } },
      { kind: 'production_output', productId: P.p6!, locationId: main, lotId: null, qtyMilli: 1_000, valueCents: 0, origin: { kind: 'producao', id: op, lineId: 'a1' } },
    ]);
    const transfer = randomUUID();
    await post('durante', [
      { kind: 'transfer_out', productId: P.p1!, locationId: main, lotId: null, qtyMilli: 10_000, origin: { kind: 'transferencia', id: transfer, lineId: 'l1' } },
      { kind: 'transfer_in', productId: P.p1!, locationId: store, lotId: null, qtyMilli: 10_000, origin: { kind: 'transferencia', id: transfer, lineId: 'l1' } },
    ]);
    await out('durante', 'sale_output', P.p5!, 3_000, hidden);
    const [consumed] = await out('durante', 'service_order_consume', P.p8!, 2_000);
    await post('durante', [{ kind: 'service_order_reversal', productId: P.p8!, locationId: main, lotId: null, qtyMilli: 1_000, returnsMovementId: consumed!.id, origin: { kind: 'os_devolucao', id: randomUUID() } }]);
    await datePhase('durante');

    // Depois do período.
    await out('depois', 'sale_output', P.p1!, 5_000);
    await datePhase('depois');

    // Mínimo/máximo da empresa; reserva e bloqueio coerentes com os saldos (fórmula 7 da conferência).
    await adminCompanyScope(admin, A);
    await admin.query('UPDATE public.inventory_item_stock SET min_stock = $4::numeric, max_stock = $5::numeric WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, P.p1, '60.000', '120.000']);
    await admin.query('UPDATE public.inventory_item_stock SET min_stock = $4::numeric, max_stock = $5::numeric WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, P.p7, '5.000', '20.000']);
    await admin.query('UPDATE public.inventory_item_stock SET min_stock = $4::numeric WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, P.p2, '10.000']);
    await admin.query(`INSERT INTO public.inventory_reservations (tenant_id, company_id, location_id, product_id, quantity, owner_kind, owner_id, owner_line_id, created_by)
      VALUES ($1, $2, $3, $4, 5.000, 'manual', 'reserva-b7', 'l1', 'teste-b7')`, [A.tenantId, A.companyId, main, P.p1]);
    await admin.query(`INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, quantity, reason, created_by)
      VALUES ($1, $2, $3, $4, 3.000, 'Avaria SINTETICO', 'teste-b7')`, [A.tenantId, A.companyId, main, P.p1]);
    await admin.query(`UPDATE public.inventory_location_balances SET reserved = reserved + 5.000, blocked = blocked + 3.000
      WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4 AND lot_id IS NULL`, [A.tenantId, A.companyId, main, P.p1]);

    // Pedidos de compra: recebido (fator 6, mais antigo), aprovado (2 CX × 12 em aberto), parcialmente recebido (3 de 4 UN, fator 1),
    // rascunho e cancelado (não contam no "a receber"; o cancelado, mais novo, não é o múltiplo) e um da unidade 2.
    await insertOrder({ status: 'recebido', createdAt: '2026-11-01T12:00:00Z', locationId: main, lines: [{ productId: P.p1!, qty: '3.000', factor: '6.0000', received: '3.000' }] });
    await insertOrder({ status: 'aprovado', createdAt: '2026-12-12T12:00:00Z', locationId: main, lines: [{ productId: P.p1!, qty: '2.000', factor: '12.0000' }] });
    await insertOrder({ status: 'parcialmente_recebido', createdAt: '2026-12-11T12:00:00Z', locationId: main, lines: [{ productId: P.p2!, qty: '4.000', factor: '1.0000', received: '3.000' }] });
    await insertOrder({ status: 'rascunho', createdAt: '2026-12-13T12:00:00Z', locationId: main, lines: [{ productId: P.p1!, qty: '9.000', factor: '12.0000' }] });
    await insertOrder({ status: 'cancelado', createdAt: '2026-12-14T12:00:00Z', locationId: main, lines: [{ productId: P.p1!, qty: '9.000', factor: '24.0000' }] });
    await insertOrder({ status: 'aprovado', createdAt: '2026-12-12T12:00:00Z', locationId: hidden, lines: [{ productId: P.p5!, qty: '1.000', factor: '1.0000' }] });
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const scope of [A, B]) {
        await adminCompanyScope(admin, scope);
        await admin.query('DELETE FROM public.purchase_order_lines WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
        await admin.query('DELETE FROM public.purchase_orders WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
        await admin.query('DELETE FROM public.parties WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('curva ABC pelo custo das saídas do período: Vendas, PDV, OS e produção entram; estorno anula; transferência não; sem movimento = C (empate pelo id)', async () => {
    const report = await service.abc(owner(), { ...PERIOD, ...PAGE });
    expect(report).toMatchObject({ basis: 'valor', source: 'razão de estoque', total: 8, scope: { wholeCompany: true },
      period: { from: '2026-12-01', to: '2026-12-10', days: 10, timeZone: 'America/Sao_Paulo' } });
    const zeros = [P.p3!, P.p6!, P.p7!].sort();
    expect(report.items.map((item) => [item.productId, item.rank, item.cls, item.consumedValueCents, item.consumedQtyMilli, item.sharePpm, item.cumulativePpm])).toEqual([
      [P.p1, 1, 'A', 4_000, 40_000, 487_805, 487_805],
      [P.p2, 2, 'A', 2_000, 20_000, 243_902, 731_707],
      [P.p4, 3, 'A', 1_000, 5_000, 121_951, 853_659],
      [P.p5, 4, 'B', 900, 3_000, 109_756, 963_415],
      [P.p8, 5, 'C', 300, 1_000, 36_585, 1_000_000],
      ...zeros.map((id, index) => [id, 6 + index, 'C', 0, 0, 0, 1_000_000]),
    ]);
    expect(report.summary).toEqual({ A: { products: 3 }, B: { products: 1 }, C: { products: 4 }, totalConsumedValueCents: 8_200 });
    // Duas leituras seguidas: a mesma ordem.
    expect((await service.abc(owner(), { ...PERIOD, ...PAGE })).items.map((item) => item.productId)).toEqual(report.items.map((item) => item.productId));
  });

  it('unidade fora do alcance não aparece; sem unidade = só depósitos sem unidade; quem não vê custo recebe a ABC por quantidade, sem valor', async () => {
    const restricted = await service.abc(onlyUnit1(), { ...PERIOD, ...PAGE });
    expect(restricted.scope.wholeCompany).toBe(false);
    expect(restricted.scope.locationIds.sort()).toEqual([main, store].sort());
    expect(restricted.items.map((item) => item.productId)).not.toContain(P.p5);
    const noCost = await service.abc(noUnitNoCost(), { ...PERIOD, ...PAGE, basis: 'valor' });
    expect(noCost).toMatchObject({ basis: 'quantidade', costVisible: false, scope: { locationIds: [main] } });
    expect(noCost.items.slice(0, 4).map((item) => [item.productId, item.consumedQtyMilli, item.cls])).toEqual([
      [P.p1, 40_000, 'A'], [P.p2, 20_000, 'A'], [P.p4, 5_000, 'B'], [P.p8, 1_000, 'C'],
    ]);
    expect(JSON.stringify(noCost)).not.toMatch(/Cents|cost(?!Visible)/u);
    await expect(service.abc(onlyUnit1(), { ...PERIOD, ...PAGE, locationId: hidden })).rejects.toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
  });

  it('giro = CMV ÷ estoque médio e cobertura em dias: a venda DEPOIS do período fica fora do CMV e entra no fechamento', async () => {
    const one = await service.turnover(owner(), { ...PERIOD, ...PAGE, productId: P.p1! });
    expect(one.valueBasis).toBe('empresa');
    expect(one.items).toEqual([expect.objectContaining({
      productId: P.p1, consumedQtyMilli: 40_000, openingQtyMilli: 100_000, closingQtyMilli: 60_000, averageQtyMilli: 80_000, turnsByQuantity: '0.50', coverageDaysByQuantity: '15.00',
      value: { cogsCents: 4_000, openingValueCents: 10_000, closingValueCents: 6_000, averageValueCents: 8_000, turns: '0.50', coverageDays: '15.00' }, ledgerConsistent: true,
    })]);
    // OS com devolução parcial: saiu 2,000 (600) e voltou 1,000 (300) → consumo 1,000 / 300; médio (3000 + 2700) / 2 = 2850 → 0,105… → "0.11".
    const os = await service.turnover(owner(), { ...PERIOD, ...PAGE, productId: P.p8! });
    expect(os.items[0]).toMatchObject({ consumedQtyMilli: 1_000, openingQtyMilli: 10_000, closingQtyMilli: 9_000, turnsByQuantity: '0.11', coverageDaysByQuantity: '90.00',
      value: { cogsCents: 300, openingValueCents: 3_000, closingValueCents: 2_700, averageValueCents: 2_850, turns: '0.11', coverageDays: '90.00' } });
    // Produto que só nasceu no período (acabado da produção): abriu zero, não saiu → "0.00"; o médio zero daria giro nulo.
    const finished = await service.turnover(owner(), { ...PERIOD, ...PAGE, productId: P.p6! });
    expect(finished.items[0]).toMatchObject({ openingQtyMilli: 0, closingQtyMilli: 1_000, turnsByQuantity: '0.00', coverageDaysByQuantity: null });
    // Período antes de tudo: estoque médio zero → giro nulo (sem divisão por zero).
    const empty = await service.turnover(owner(), { from: '2026-10-01', to: '2026-10-31', ...PAGE, productId: P.p1! });
    expect(empty.items[0]).toMatchObject({ openingQtyMilli: 0, closingQtyMilli: 0, turnsByQuantity: null, value: expect.objectContaining({ turns: null }) });
    // Totais em valor = Σ por produto (CMV 8.200).
    const all = await service.turnover(owner(), { ...PERIOD, ...PAGE });
    expect(all.totals).toMatchObject({ cogsCents: 8_200 });
    // Recorte por unidade: só quantidade; sem custo: nenhum valor.
    const restricted = await service.turnover(onlyUnit1(), { ...PERIOD, ...PAGE, productId: P.p1! });
    expect(restricted).toMatchObject({ valueBasis: 'indisponivel_por_deposito', items: [expect.objectContaining({ openingQtyMilli: 100_000, closingQtyMilli: 60_000, value: null })] });
    const store1 = await service.turnover(onlyUnit1(), { ...PERIOD, ...PAGE, productId: P.p1!, locationId: store });
    // Na LOJA1 só entrou a transferência: abriu 0, fechou 10,000, nada saiu.
    expect(store1.items[0]).toMatchObject({ consumedQtyMilli: 0, openingQtyMilli: 0, closingQtyMilli: 10_000, turnsByQuantity: '0.00' });
    expect(JSON.stringify(await service.turnover(noUnitNoCost(), { ...PERIOD, ...PAGE }))).not.toMatch(/Cents|cost(?!Visible)/u);
  });

  it('reposição: reserva, bloqueio e lote vencido descontados; pedidos em aberto convertidos; múltiplo do pedido mais recente; nunca negativa', async () => {
    const report = await service.replenishment(owner(), { ...PERIOD, ...PAGE });
    const byId = new Map(report.items.map((item) => [item.productId, item]));
    // P1: em mãos 55 (PRINCIPAL 45 + LOJA1 10) − reservado 5 − bloqueado 3 = 47; a receber 2 CX × 12 = 24 (rascunho e cancelado fora);
    // máximo 120 − (47 + 24) = 49 → múltiplo de 12 (pedido aprovado mais novo; o cancelado de 24 não conta) → 60.
    expect(byId.get(P.p1!)).toMatchObject({ onHandMilli: 55_000, reservedMilli: 5_000, blockedMilli: 3_000, availableMilli: 47_000, openPurchaseMilli: 24_000,
      minMilli: 60_000, maxMilli: 120_000, multipleMilli: 12_000, suggestedMilli: 60_000, status: 'comprar' });
    // P2: parcialmente recebido (falta 1 UN); disponível 30 acima do mínimo 10 → nada.
    expect(byId.get(P.p2!)).toMatchObject({ availableMilli: 30_000, openPurchaseMilli: 1_000, suggestedMilli: 0, status: 'acima_do_minimo' });
    // P7: 14 em mãos, 10 no lote vencido → disponível 4 ≤ mínimo 5 → 20 − 4 = 16 (sem pedido, sem múltiplo).
    expect(byId.get(P.p7!)).toMatchObject({ onHandMilli: 14_000, expiredMilli: 10_000, availableMilli: 4_000, suggestedMilli: 16_000, multipleMilli: null, status: 'comprar' });
    expect(byId.get(P.p3!)).toMatchObject({ suggestedMilli: 0, status: 'sem_minimo' });
    const only = await service.replenishment(owner(), { ...PERIOD, ...PAGE, onlySuggested: true });
    expect(only.items.map((item) => item.productId).sort()).toEqual([P.p1!, P.p7!].sort());
    // A unidade 2 (e o pedido dela) fora do alcance não aparece; sem custo, nenhum valor.
    const restricted = await service.replenishment(onlyUnit1(), { ...PERIOD, ...PAGE });
    expect(restricted.items.map((item) => item.productId)).not.toContain(P.p5);
    expect(JSON.stringify(await service.replenishment(noUnitNoCost(), { ...PERIOD, ...PAGE }))).not.toMatch(/Cents/u);
  });

  it('a empresa B não vê nada da A (RLS) e a leitura é REPEATABLE READ READ ONLY: o banco recusa qualquer escrita', async () => {
    const other = await service.abc({ scope: B, canViewCost: true, visible: () => true }, { ...PERIOD, ...PAGE });
    expect(other).toMatchObject({ total: 0, items: [] });
    const leaked = await database.withTenantScope(B, async (tx) => (await tx.execute(sql`SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = ${A.tenantId} AND company_id = ${A.companyId}`)).rows[0]);
    expect(leaked).toEqual({ n: 0 });
    const backend = postgresInventoryAnalyticsBackend(database);
    const failure = await backend.readTransaction(A, async (tx) => {
      const mode = (await tx.execute(sql`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS read_only`)).rows[0];
      expect(mode).toEqual({ isolation: 'repeatable read', read_only: 'on' });
      await tx.execute(sql`UPDATE public.inventory_item_stock SET min_stock = 1 WHERE tenant_id = ${A.tenantId} AND company_id = ${A.companyId}`);
    }).then(() => null, (error: unknown) => error);
    expect(databaseErrorCode(failure)).toBe('25006');
  });

  it('numeric(15,3) ↔ milésimos e bigint ↔ centavos: 12,345 vendido de 12,345 volta 12345 / valor exato', async () => {
    const p = await createCatalogProduct(admin, A, { name: 'Precisão' });
    await receipt('durante', p, 12_345, 12_347);
    await out('durante', 'sale_output', p, 12_345);
    await datePhase('durante');
    const report = await service.turnover(owner(), { ...PERIOD, ...PAGE, productId: p });
    expect(report.items[0]).toMatchObject({ consumedQtyMilli: 12_345, openingQtyMilli: 0, closingQtyMilli: 0, turnsByQuantity: null,
      value: expect.objectContaining({ cogsCents: 12_347, openingValueCents: 0, closingValueCents: 0, turns: null }) });
  });

  it('F6-FIX-PERF: a soma por produto numa leitura só dá os mesmos números da busca produto a produto', async () => {
    // Consumo de produção estornado por ajuste (R-F5-17): anula o consumo, então a soma do período continua a mesma para os outros testes.
    const undone = await createCatalogProduct(admin, A, { name: 'Consumo estornado' });
    await receipt('durante', undone, 9_000, 1_800);
    const origin = { kind: 'producao', id: randomUUID(), lineId: 'c1' };
    const [consumed] = await post('durante', [{ kind: 'production_consume', productId: undone, locationId: main, lotId: null, qtyMilli: 4_000, origin }]);
    await post('durante', [{ kind: 'adjustment', productId: undone, locationId: main, lotId: null, qtyMilli: 4_000, reversesMovementId: consumed!.id, origin }]);
    await datePhase('durante');
    const repository = new PostgresInventoryAnalyticsRepository();
    // Cheio, cada fase, limites exatos no instante de um movimento (início entra, fim não entra), vazio e tudo depois do período.
    const periods = [
      ['2026-12-01T03:00:00.000Z', '2026-12-11T03:00:00.000Z'], ['2026-11-01T03:00:00.000Z', '2026-12-01T03:00:00.000Z'], ['2020-01-01T03:00:00.000Z', '2027-01-01T03:00:00.000Z'],
      [INSTANTS.durante, INSTANTS.depois], [INSTANTS.antes, INSTANTS.durante], ['2026-12-16T03:00:00.000Z', '2026-12-17T03:00:00.000Z'], ['2020-01-01T03:00:00.000Z', '2020-02-01T03:00:00.000Z'],
    ] as const;
    const places = [[main, store, hidden], [main], [store], [hidden], [randomUUID()], []];
    const seen = new Set<string>();
    let rows = 0;
    for (const scope of [A, B]) {
      await postgresInventoryAnalyticsBackend(database).readTransaction(scope, async (tx) => {
        for (const [fromInstant, toInstantExclusive] of periods) for (const locationIds of places) for (const productId of [undefined, P.p1, P.p7, undone, randomUUID()]) for (const limit of [3, 10_001]) {
          const query = { locationIds, fromInstant, toInstantExclusive, today: '2026-12-18', limit, ...(productId === undefined ? {} : { productId }) };
          const before = await legacyProductAggregates(tx, scope, query);
          expect(await repository.productAggregates(tx, scope, query), JSON.stringify(query)).toEqual(before);
          seen.add(JSON.stringify(before));
          rows += before.length;
        }
      });
    }
    expect(seen.size).toBeGreaterThan(30);
    expect(rows).toBeGreaterThan(200);
  }, 60_000);
  it('com volume no razão, a consulta REAL dos indicadores usa índice por produto (nenhuma varredura sequencial do razão)', async () => {
    // 20.000 movimentos legados (sem depósito, quantidade zero: fora dos indicadores e da conferência) de um produto sem
    // movimento no período, espalhados por 2025, e estatística atualizada: o planejador escolhe com volume, não com 30 linhas.
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inventory_stock_movements (id, tenant_id, company_id, product_id, movement_type, quantity, previous_stock, resulting_stock, reason, created_by, created_at)
      SELECT gen_random_uuid(), $1, $2, $3::uuid, 'adjustment', 0, 0, 0, 'Volume SINTETICO F5-B7', 'teste-b7', timestamptz '2025-01-01 12:00:00+00' + (n || ' minutes')::interval
        FROM generate_series(1, 20000) AS n`, [A.tenantId, A.companyId, P.p3]);
    await admin.query('ANALYZE public.inventory_stock_movements');
    const plans: string[] = [];
    // O MESMO SQL do repositório, com EXPLAIN na frente (a transação de leitura do próprio backend).
    await postgresInventoryAnalyticsBackend(database).readTransaction(A, async (tx) => {
      const explaining = { execute: async (query: Parameters<typeof tx.execute>[0]) => {
        plans.push(...(await tx.execute(sql`EXPLAIN ${query}`)).rows.map((row) => String((row as Record<string, unknown>)['QUERY PLAN'])));
        return { rows: [] };
      } } as unknown as LedgerSqlClient;
      await new PostgresInventoryAnalyticsRepository().productAggregates(explaining, A, {
        locationIds: [main, store, hidden], fromInstant: '2026-12-01T03:00:00.000Z', toInstantExclusive: '2026-12-11T03:00:00.000Z', today: '2026-12-18', limit: 10_001,
      });
    });
    const text = plans.join('\n');
    expect(text).toMatch(/Index (Only )?Scan using (idx_inventory_stock_movements_scope_product_created|idx_inventory_stock_movements_location) on inventory_stock_movements m\b/u);
    expect(text).not.toMatch(/Seq Scan on inventory_stock_movements/u);
    // O resultado continua o mesmo (os legados não entram).
    expect((await service.abc(owner(), { ...PERIOD, ...PAGE })).summary).toMatchObject({ totalConsumedValueCents: 8_200 + 12_347 });
  });

  it('a conferência do estoque (7 fórmulas) acha zero divergência e nenhuma transação ficou aberta', async () => {
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    const idle = await admin.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'");
    expect(idle.rows[0]).toEqual({ n: 0 });
  });
});
