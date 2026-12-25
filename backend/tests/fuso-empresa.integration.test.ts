import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { readCompanyTimeZone } from '../api/src/companies/business-time-zone.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { LotService, PostgresLotRepository } from '../api/src/inventory/lots/index.js';
import { InventoryBomService, InventoryProductionService, postgresProductionBackend } from '../api/src/inventory/production/index.js';
import { InventoryReservationService, PostgresInventoryHoldRepository } from '../api/src/inventory/reservations/index.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { DrizzlePartiesRepository } from '../api/src/parties/index.js';
import { createPostgresPosQuotesFacade } from '../api/src/pos/pos-quotes.facade.js';
import { createPostgresPosSalesBridge } from '../api/src/pos/pos-sales.bridge.js';
import { PosSalesReportService, PostgresPosSalesReportReader } from '../api/src/pos/reports/index.js';
import { DrizzlePricingRepository, postgresPricingApiBackend } from '../api/src/pricing/index.js';
import { ReportDefinitionsService } from '../api/src/reports/builder/definitions.service.js';
import { METRIC_CATALOG } from '../api/src/reports/catalog/index.js';
import { metricLookupOf, postgresCompanyTimeZone, postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { postgresOperationalSummaryReader } from '../api/src/reports/indicators/operational-summary.reader.js';
import { createKpisReport } from '../api/src/reports/library/kpis.report.js';
import { salesReport } from '../api/src/reports/library/sales.report.js';
import { postgresDefinitionsRepository } from '../api/src/reports/views/index.js';
import { SalesReportService } from '../api/src/sales-reports/index.js';
import { DrizzleSalesRepository } from '../api/src/sales/index.js';
import { postgresQuoteSeller } from '../api/src/sales/quote-share.repository.js';
import { InMemoryQuoteShareLinks, QuoteShareService } from '../api/src/sales/quote-share.service.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import {
  createPostgresServiceOrderExecution, createServiceOrderExecutionModule, createServiceOrderModule, postgresServiceOrderBackend, postgresServiceOrderExecutionDeps,
} from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { PosSale } from '../api/src/pos/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { SalesDocument } from '../shared/src/sales.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FUSO-EMPRESA (R-F6-31 e P-O16-01) no Postgres REAL, como dz23_app com RLS forçado: o dia de negócio é o da EMPRESA.
 *
 * A MESMA história roda em três empresas. `antes` = 23h30 de 09/12 no relógio da empresa; `depois` = 00h30 de 10/12:
 *   - Fernando de Noronha (UTC−2): 01h30Z e 02h30Z — às 02h30Z ainda é 09/12 em São Paulo;
 *   - Rio Branco (UTC−5): 04h30Z e 05h30Z — às 04h30Z já é 10/12 em São Paulo;
 *   - São Paulo (UTC−3): 02h30Z e 03h30Z — o controle: os valores são os de sempre, antes e depois deste lote.
 * Só o `Date` é trocado (`toFake: ['Date']`): os serviços usam o relógio PADRÃO deles. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const ONTEM = '2026-12-09';
const HOJE = '2026-12-10';
const ZONES = [
  { zone: 'America/Noronha', antes: '2026-12-10T01:30:00.000Z', depois: '2026-12-10T02:30:00.000Z', meiaNoite: '2026-12-10T02:00:00.000Z' },
  { zone: 'America/Rio_Branco', antes: '2026-12-10T04:30:00.000Z', depois: '2026-12-10T05:30:00.000Z', meiaNoite: '2026-12-10T05:00:00.000Z' },
  { zone: 'America/Sao_Paulo', antes: '2026-12-10T02:30:00.000Z', depois: '2026-12-10T03:30:00.000Z', meiaNoite: '2026-12-10T03:00:00.000Z' },
] as const;
const VENDA_ANTES = 11_100;
const VENDA_DEPOIS = 22_200;
const LOOKUP = metricLookupOf(METRIC_CATALOG);
const OWNER: EffectiveAccess = {
  profileId: 'preset:dono', profileName: PRESET_PROFILES.dono.name, isOwner: true,
  grants: PRESET_PROFILES.dono.grants.map((grant) => ({ resource: grant.resource, actions: [...grant.actions], ownOnly: grant.ownOnly })),
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};
const ALL = { actorId: 'dono-1', ownOnly: false } as const;
const key = (label: string) => `fuso-${label}-${randomUUID()}`;

const at = (instant: string) => { vi.setSystemTime(new Date(instant)); };

async function codeOf(work: Promise<unknown>): Promise<string> {
  return work.then(() => 'SEM_ERRO', (error: unknown) => String((error as { code?: unknown }).code));
}

describeWithDatabase('FUSO-EMPRESA: o dia de negócio é o da empresa (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  /** Pool de 2 (o mínimo aceito) com uma conexão OCUPADA no teste: sobra uma, e segunda conexão dentro de transação estoura o tempo. */
  let single: DatabaseService;
  const scopes = new Map<string, EstoqueScope>();

  beforeAll(async () => {
    await admin.connect();
    const env = { DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' };
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ ...env, DATABASE_POOL_MAX: '4' })));
    single = new DatabaseService(ConfigService.fromEnv(validEnv({ ...env, DATABASE_POOL_MAX: '2' })));
    const created = await createTenantWithCompanies(admin, 'fuso', ZONES.length);
    for (const [index, { zone }] of ZONES.entries()) {
      const scope = created.scopes[index]!;
      await admin.query('UPDATE public.companies SET timezone = $3 WHERE tenant_id = $1 AND id::text = $2', [scope.tenantId, scope.companyId, zone]);
      scopes.set(zone, scope);
    }
  }, 60_000);

  afterEach(() => { vi.useRealTimers(); });

  afterAll(async () => {
    await database?.shutdown().catch(() => undefined);
    await single?.shutdown().catch(() => undefined);
    await admin.end();
  });

  describe.each(ZONES)('$zone', ({ zone, antes, depois, meiaNoite }) => {
    let scope: EstoqueScope;
    const ids: Record<string, string> = {};
    const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
    const reservations = new InventoryReservationService<LedgerSqlClient>(new PostgresInventoryHoldRepository());
    const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>, db = database) => db.withTenantScope(scope, work);
    const salesInventory = createSalesInventoryWithReservations();
    const clock = () => vi.useFakeTimers({ toFake: ['Date'] });
    const salesCtx = (): SalesContext => ({ scope, actorId: 'dono-1', canApprove: true, audit: async () => undefined, authorize: () => undefined });
    const sales = () => new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: salesInventory,
    });

    async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
      await adminCompanyScope(admin, scope);
      return (await admin.query(text, params)).rows as T[];
    }

    /** Produto com lote: 5,000 no VENCE (validade 09/12) e 5,000 no LONGE. */
    async function lottedProduct(): Promise<{ id: string; vence: string; longe: string }> {
      const id = await createCatalogProduct(admin, scope, { name: 'Iogurte', tracksLots: true, tracksExpiry: true });
      const lot = async (code: string, expiresOn: string) => {
        const [posted] = await inTx((tx) => ledger.post(tx, scope, 'teste:fuso', [{
          kind: 'entry', productId: id, locationId: ids.main!, lotId: null, newLot: { code: `${code}-${id.slice(0, 6)}`, expiresOn }, qtyMilli: 5_000, valueCents: 5_000,
          origin: { kind: 'teste', id: randomUUID() }, effectKey: key('entrada'), reason: 'Entrada SINTETICO',
        }]));
        return posted!.lotId!;
      };
      return { id, vence: await lot('VENCE', ONTEM), longe: await lot('LONGE', '2027-06-30') };
    }

    const sell = (productId: string, lotId: string | null, db = database) => inTx((tx) => ledger.post(tx, scope, 'teste:fuso', [{
      kind: 'sale_output', productId, locationId: ids.main!, lotId, qtyMilli: 1_000, origin: { kind: 'venda', id: randomUUID(), lineId: 'l1' }, effectKey: key('venda'), reason: 'Venda SINTETICO',
    }]), db);

    async function posSale(instant: string, cents: number): Promise<PosSale> {
      const id = randomUUID();
      const amount = (cents / 100).toFixed(2);
      await adminCompanyScope(admin, scope);
      await admin.query(`INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, terminal_id, discount, subtotal, total, status, discount_cents, subtotal_cents, total_cents,
          change_cents, created_at, created_by) VALUES ($1, $2, $3, $4, $5, 0, $6, $6, 'concluida', 0, $7, $7, 0, $8, 'teste:fuso')`,
      [id, scope.tenantId, scope.companyId, ids.shift, ids.terminal, amount, cents, instant]);
      await admin.query(`INSERT INTO public.pos_sale_items (id, tenant_id, company_id, sale_id, product_id, name, quantity, unit_price, unit_price_cents, discount, discount_cents)
        VALUES ($1, $2, $3, $4, $5, 'Corte SINTETICO', '1.000', $6, $7, 0, 0)`, [randomUUID(), scope.tenantId, scope.companyId, id, ids.service, amount, cents]);
      await admin.query(`INSERT INTO public.pos_sale_payments (id, tenant_id, company_id, sale_id, method, amount, amount_cents) VALUES ($1, $2, $3, $4, 'pix', $5, $6)`,
        [randomUUID(), scope.tenantId, scope.companyId, id, amount, cents]);
      return {
        id, registerId: ids.shift!, items: [{ productId: ids.service!, name: 'Corte SINTETICO', quantity: 1, unitPrice: cents / 100, discount: 0 }],
        discount: 0, subtotal: cents / 100, total: cents / 100, payments: [{ method: 'pix', amount: cents / 100 }], createdAt: instant, status: 'concluida', synced: true,
      } as PosSale;
    }

    beforeAll(async () => {
      scope = scopes.get(zone)!;
      await inTx((tx) => provisionFinanceDefaults(tx, scope));
      ids.main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, scope, 'teste:fuso', null))).id;
      ids.service = await createCatalogProduct(admin, scope, { name: 'Corte', type: 'servico', salePrice: '120.00' });
      // Tabela de preço do cliente: R$ 100,00 até 09/12; depois vale o preço do cadastro (R$ 120,00).
      ids.list = randomUUID();
      ids.party = randomUUID();
      await adminCompanyScope(admin, scope);
      await admin.query("INSERT INTO public.price_lists (id, tenant_id, company_id, name, kind, valid_to, created_by) VALUES ($1, $2, $3, 'Tabela SINTETICO', 'fixa', $4, 'teste:fuso')",
        [ids.list, scope.tenantId, scope.companyId, ONTEM]);
      await admin.query("INSERT INTO public.price_list_items (tenant_id, company_id, price_list_id, item_id, price, created_by) VALUES ($1, $2, $3, $4, 100.00, 'teste:fuso')",
        [scope.tenantId, scope.companyId, ids.list, ids.service]);
      await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, default_price_list_id, created_by, updated_by)
        VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente SINTETICO', 'dono-1', $4, 'teste:fuso', 'teste:fuso')`, [ids.party, scope.tenantId, scope.companyId, ids.list]);
      for (const member of ['dono-1', 'tecnico-1']) {
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
          [randomUUID(), scope.tenantId, scope.companyId, member]);
      }
      await admin.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, reserve_on_sales_order, created_by, updated_by) VALUES ($1, $2, true, 'teste', 'teste')
        ON CONFLICT (tenant_id, company_id) DO UPDATE SET reserve_on_sales_order = true`, [scope.tenantId, scope.companyId]);
      ids.terminal = randomUUID();
      ids.shift = randomUUID();
      await admin.query("INSERT INTO public.pos_terminals (id, tenant_id, company_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, 'Caixa SINTETICO', $4, 'teste:fuso', 'teste:fuso')",
        [ids.terminal, scope.tenantId, scope.companyId, `FU-${ids.terminal.slice(0, 6).toUpperCase()}`]);
      await admin.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, terminal_id, operator, status, initial_amount, initial_amount_cents, opened_at, created_by)
        VALUES ($1, $2, $3, $4, 'Bruno SINTETICO', 'fechado', 0, 0, '2026-12-09T12:00:00Z', 'dono-1')`, [ids.shift, scope.tenantId, scope.companyId, ids.terminal]);
      // As duas vendas do caixa e os espelhos em Vendas, pela ponte REAL.
      const bridge = createPostgresPosSalesBridge(database);
      for (const [name, instant, cents] of [['antes', antes, VENDA_ANTES], ['depois', depois, VENDA_DEPOIS]] as const) {
        const sale = await posSale(instant, cents);
        const mirrored = await bridge.recordSale({ scope, sale, actorId: 'dono-1', audit: async () => undefined });
        expect(mirrored).toMatchObject({ created: true });
        ids[`espelho_${name}`] = mirrored.salesDocumentId!;
      }
    }, 60_000);

    /* ---------------------------------------------------------------------------------------------- relatórios */

    const caixa = (from: string, to = from) => new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database) }).report({ ...scope, businessUnitIds: [] }, { from, to }, ALL);
    /** O escopo do relatório como a rota monta: o fuso vem do banco. */
    const reportScope = async () => reportScopeOf({ ...scope, actorId: 'dono-1', access: OWNER, memberBusinessUnitIds: [], timeZone: await postgresCompanyTimeZone(database)(scope), now: new Date(depois) });
    const engine = () => ({ executor: postgresReportReadExecutor(database), now: () => new Date(depois), metricLookup: LOOKUP });
    const periodOf = (from: string, to = from) => ({ preset: 'personalizado', from, to });

    it('relatório do caixa: a venda das 23h30 é do dia 09 e a das 00h30 é do dia 10; o CSV mostra a hora da empresa', async () => {
      const [first, second] = [await caixa(ONTEM), await caixa(HOJE)];
      expect(first.totals).toMatchObject({ salesCount: 1, totalCents: VENDA_ANTES });
      expect(second.totals).toMatchObject({ salesCount: 1, totalCents: VENDA_DEPOIS });
      expect(first.timeZone).toBe(zone);
      const service = new PosSalesReportService({ reader: new PostgresPosSalesReportReader(database) });
      const csv = await service.csv({ ...scope, businessUnitIds: [] }, { from: ONTEM, to: HOJE }, ALL);
      expect(csv.body.split('\r\n').slice(1, 3).map((line) => line.split(';')[0])).toEqual(['09/12/2026 23:30', '10/12/2026 00:30']);
    });

    it('espelho em Vendas: a emissão é o dia da empresa e o relatório de vendas da F2 bate com o caixa, dia a dia', async () => {
      const issued = async (id: string) => (await rows<{ d: string }>('SELECT issue_date::text AS d FROM public.sales_documents WHERE id = $1', [id]))[0]!.d;
      expect([await issued(ids.espelho_antes!), await issued(ids.espelho_depois!)]).toEqual([ONTEM, HOJE]);
      const f2 = new SalesReportService({ sales: new DrizzleSalesRepository(database), receivables: createLedgerReceivablesAdapter(database), parties: new DrizzlePartiesRepository(database),
        salespeople: new DrizzlePricingRepository(database) });
      for (const day of [ONTEM, HOJE]) {
        const report = await f2.summary(scope, { from: day, to: day, groupBy: 'dia', kind: 'venda' }, { canSeeReceivables: false });
        expect(report.totals.netCents, day).toBe((await caixa(day)).totals.totalCents);
      }
    });

    it('vendas por canal, construtor, indicadores e resumo operacional dão o MESMO número do caixa em cada dia, com conferência zero', async () => {
      const viewer = await reportScope();
      expect(viewer.timeZone).toBe(zone);
      const definitions = new ReportDefinitionsService({ repository: postgresDefinitionsRepository(database), now: () => new Date(depois), run: { executor: engine().executor, metricLookup: LOOKUP } });
      const kpis = createKpisReport({ metricLookup: LOOKUP });
      for (const [day, cents] of [[ONTEM, VENDA_ANTES], [HOJE, VENDA_DEPOIS]] as const) {
        const channel = await runReport(salesReport, viewer, periodOf(day), engine());
        expect(channel.totals, day).toMatchObject({ faturamentoCents: cents, faturamentoPdvCents: cents, vendasPdv: 1 });
        expect(channel.reconciliation.map((line) => line.differenceCents), day).toEqual([0, 0, 0, 0]);
        const built = await definitions.preview(viewer, { definition: { dataset: 'vendas_itens', dimensions: ['dia'], measures: ['faturamento_liquido'], period: { from: day, to: day } } });
        expect(built.rows, day).toEqual([{ dia: day, faturamento_liquido: cents }]);
        expect((await runReport(kpis, viewer, periodOf(day), engine())).totals.ticket_medio, day).toBe(cents);
        const summary = await inTx((tx) => postgresOperationalSummaryReader.posSales(tx, { ...scope, businessUnitIds: null, timeZone: viewer.timeZone, period: { from: day, to: day }, today: viewer.today }, null));
        expect(summary, day).toEqual({ totalCents: cents, count: 1 });
      }
      const byDay = await runReport(salesReport, viewer, { ...periodOf(ONTEM, HOJE), agruparPor: 'dia' }, engine());
      expect(byDay.rows.map((row) => [row.chave, row.faturamentoCents])).toEqual([[ONTEM, VENDA_ANTES], [HOJE, VENDA_DEPOIS]]);
    });

    it('Vendas sem data informada: a emissão é o dia da empresa', async () => {
      clock();
      const issue = async () => (await sales().create(salesCtx(), { kind: 'orcamento', idempotencyKey: key('orcamento'), partyId: ids.party!, items: [{ itemId: ids.service!, quantity: '1' }] }));
      at(antes);
      expect(await issue()).toMatchObject({ issueDate: ONTEM, items: [{ unitPriceCents: 10_000 }] });
      at(depois);
      expect(await issue()).toMatchObject({ issueDate: HOJE, items: [{ unitPriceCents: 12_000 }] });
    });

    it('orçamentos (Vendas por link e PDV) e preço unitário: a validade e a tabela mudam na meia-noite da empresa', async () => {
      clock();
      at(antes);
      // Links em memória: o banco exige expiração depois do relógio REAL dele, e a virada do teste é em 10/12/2026.
      const share = new QuoteShareService<DatabaseTransaction>({
        store: postgresSalesStore(database), links: new InMemoryQuoteShareLinks(), parties: new DrizzlePartiesRepository(database), seller: postgresQuoteSeller(database),
        publicBaseUrl: 'https://app.exemplo.test', ipHashKey: 'chave-SINTETICA-do-hash-de-ip-fuso',
      });
      const quote = await sales().create(salesCtx(), { kind: 'orcamento', idempotencyKey: key('orcamento-link'), partyId: ids.party!, validUntil: ONTEM, items: [{ itemId: ids.service!, quantity: '1' }] });
      const { url, expiresAt } = await share.share(salesCtx(), quote.id);
      expect(Date.parse(expiresAt)).toBe(Date.parse(meiaNoite) - 1);
      const token = url.split('/').at(-1)!;
      expect((await share.publicView(token)).quote.validUntil).toBe(ONTEM);
      const facade = createPostgresPosQuotesFacade(database);
      const { quote: posQuote } = await facade.create(salesCtx(), { idempotencyKey: key('orcamento-pdv'), items: [{ productId: ids.service!, name: 'Corte SINTETICO', quantity: 1, unitPrice: 100 }],
        discount: 0, total: 100, validUntil: ONTEM });
      const status = async () => (await facade.list(scope, {})).find((row) => row.id === posQuote.id)?.status;
      expect(await status()).toBe('aberto');
      const pricing = postgresPricingApiBackend(database);
      expect(await pricing.businessTimeZone?.(scope)).toBe(zone);
      at(depois);
      expect(await status()).toBe('expirado');
      expect(await codeOf(share.publicView(token))).toBe('QUOTE_LINK_NOT_FOUND');
      expect(await codeOf(share.share(salesCtx(), quote.id))).toBe('QUOTE_SHARE_EXPIRED');
    });

    /* ---------------------------------------------------------------------------------------------- estoque */
    it('razão (FEFO, disponível e lote escolhido): o lote que vence dia 09 sai até a meia-noite da empresa e nunca depois', async () => {
      const product = await lottedProduct();
      const available = async () => [...(await inTx((tx) => ledger.available(tx, scope, [{ productId: product.id, locationId: ids.main!, lotId: null }]))).values()];
      clock();
      at(antes);
      expect(await available()).toEqual([10_000]);
      expect((await sell(product.id, null)).map((row) => row.lotId)).toEqual([product.vence]);
      expect((await sell(product.id, product.vence)).map((row) => row.lotId)).toEqual([product.vence]);
      at(depois);
      expect(await available()).toEqual([5_000]);
      expect((await sell(product.id, null)).map((row) => row.lotId)).toEqual([product.longe]);
      expect(await codeOf(sell(product.id, product.vence))).toBe('INVENTORY_LOT_EXPIRED');
    });

    it('reserva por lote: aceita até a meia-noite da empresa, expira nela, e depois recusa', async () => {
      const product = await lottedProduct();
      const reserve = () => inTx((tx) => reservations.reserve(tx, scope, 'teste:fuso', {
        owner: { kind: 'manual', id: key('dono'), lineId: '1' }, productId: product.id, locationId: ids.main!, lotId: product.vence, qtyMilli: 1_000, expiresAt: null,
      }));
      clock();
      at(antes);
      const { reservationId } = await reserve();
      const [stored] = await rows<{ expires_at: Date }>('SELECT expires_at FROM public.inventory_reservations WHERE id = $1', [reservationId]);
      expect(stored!.expires_at.toISOString()).toBe(meiaNoite);
      at(depois);
      expect(await codeOf(reserve())).toBe('INVENTORY_LOT_EXPIRED');
    });

    it('pedido de venda: reserva o lote do dia 09 antes da virada e outro lote depois; a reserva vencida não é usada ao faturar', async () => {
      const product = await lottedProduct();
      const order = async () => (await sales().create(salesCtx(), { kind: 'pedido', idempotencyKey: key('pedido'), partyId: ids.party!, items: [{ itemId: product.id, quantity: '1' }] })) as SalesDocument;
      const reservedLot = async (orderId: string) => (await rows<{ lot_id: string }>("SELECT lot_id::text AS lot_id FROM public.inventory_reservations WHERE owner_kind = 'venda' AND owner_id = $1", [orderId]))
        .map((row) => row.lot_id);
      clock();
      at(antes);
      const before = await order();
      if ((await reservedLot(before.id)).length === 0) await inTx((tx) => salesInventory.reserveForOrder(tx, before));
      expect(await reservedLot(before.id)).toEqual([product.vence]);
      at(depois);
      const after = await order();
      if ((await reservedLot(after.id)).length === 0) await inTx((tx) => salesInventory.reserveForOrder(tx, after));
      expect(await reservedLot(after.id)).toEqual([product.longe]);
      const invoice = await sales().invoiceOrder(salesCtx(), before.id, { idempotencyKey: key('fatura') });
      expect(invoice.issueDate).toBe(HOJE);
      expect(await rows('SELECT lot_id::text AS lot_id FROM public.inventory_stock_movements WHERE origin_id = $1', [invoice.id])).toEqual([{ lot_id: product.longe }]);
    });

    it('lista de lotes: "vencido" muda na meia-noite da empresa', async () => {
      const product = await lottedProduct();
      const lots = new LotService<DatabaseTransaction>({ repository: new PostgresLotRepository(), transaction: (target, work) => database.withTenantScope(target, work), auditTransaction: (tx) => tx });
      const expired = async () => Object.fromEntries((await lots.list(scope, { productId: product.id, locationIds: [ids.main!] })).items.map((row) => [row.id, row.expired]));
      clock();
      at(antes);
      expect(await expired()).toEqual({ [product.vence]: false, [product.longe]: false });
      at(depois);
      expect(await expired()).toEqual({ [product.vence]: true, [product.longe]: false });
    });

    it('produção: a ficha vigente e o início da vigência seguem o dia da empresa', async () => {
      const backend = postgresProductionBackend(database);
      const boms = new InventoryBomService<LedgerSqlClient>(backend);
      const production = new InventoryProductionService<LedgerSqlClient>(backend);
      const ctx = { scope, actorId: 'teste:fuso', audit: async () => undefined };
      const [finished, component] = [await createCatalogProduct(admin, scope, { name: 'Bolo' }), await createCatalogProduct(admin, scope, { name: 'Farinha' })];
      const version = (validFrom: string, factor4: number) => boms.createVersion(ctx, finished, [{ productId: component, factor4 }], validFrom, { idempotencyKey: key('ficha-tecnica') });
      const consumed = async () => (await production.create(ctx, { productId: finished, locationId: ids.main!, qtyMilli: 1_000 }, key('ordem-producao'), TODA_A_EMPRESA)).order.items.map((item) => item.qtyMilli);
      clock();
      at(antes);
      expect((await version(ONTEM, 10_000)).bom.version).toBe(1);
      expect((await version(HOJE, 20_000)).bom.version).toBe(2);
      expect((await boms.vigent(scope, finished))?.version).toBe(1);
      expect(await consumed()).toEqual([1_000]);
      at(depois);
      expect((await boms.vigent(scope, finished))?.version).toBe(2);
      expect(await consumed()).toEqual([2_000]);
      const other = await createCatalogProduct(admin, scope, { name: 'Torta' });
      expect(await codeOf(boms.createVersion(ctx, other, [{ productId: component, factor4: 10_000 }], ONTEM, { idempotencyKey: key('ficha-velha') }))).toBe('BOM_INVALID');
    });

    /* ---------------------------------------------------------------------------------------------- ordem de serviço */

    it('OS: peça por lote, preço da mão de obra e emissão do faturamento seguem o dia da empresa', async () => {
      const product = await lottedProduct();
      const soClock = { now: () => new Date() };
      const module = createServiceOrderModule<DatabaseTransaction>({
        backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution() }), storage: new MemoryServiceOrderStorage(), clock: soClock,
      });
      const execution = createServiceOrderExecutionModule(module, postgresServiceOrderExecutionDeps());
      const billing = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales()), clock: soClock });
      const ctx = () => serviceOrderContext(scope, 'dono-1', { audits: [] });
      const piece: ServiceOrderItemInput = { kind: 'peca', productId: product.id, description: 'Peça SINTETICO', qtyMilli: 1_000, unitPriceCents: 3_000, locationId: ids.main! };
      const start = async () => {
        const { order } = await module.orders.open(ctx(), { customerPartyId: ids.party!, technicianMemberId: 'tecnico-1', reportedIssue: 'Defeito SINTETICO', items: [piece] }, key('abrir-os'));
        await module.orders.transition(ctx(), order.id, 'em_execucao');
        return order.id;
      };
      const labor = async (orderId: string, startedAt: string, endedAt: string) => (await execution.labor.manual(ctx(), orderId, {
        technicianMemberId: 'tecnico-1', serviceProductId: ids.service!, startedAt, endedAt, idempotencyKey: key('apontamento'),
      })).entry.hourlyRateCents;
      const finish = async (orderId: string) => { for (const to of ['aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), orderId, to); };
      const bill = async (orderId: string) => {
        const preview = await billing.preview(ctx(), orderId);
        const { sale } = await billing.bill(ctx(), orderId, { previewHash: preview.previewHash, idempotencyKey: key('faturar-os') });
        return (await rows<{ d: string }>('SELECT issue_date::text AS d FROM public.sales_documents WHERE id = $1', [sale.id]))[0]!.d;
      };
      const lotsOf = async (table: 'reserva' | 'saida', orderId: string) => (await rows<{ lot_id: string }>(table === 'reserva'
        ? "SELECT lot_id::text AS lot_id FROM public.inventory_reservations WHERE owner_kind = 'ordem_servico' AND owner_id = $1 ORDER BY created_at, id"
        : "SELECT lot_id::text AS lot_id FROM public.inventory_stock_movements WHERE origin_kind = 'ordem_servico' AND origin_id = $1", [orderId])).map((row) => row.lot_id);
      await module.orders.updateSettings(ctx(), { acceptanceRequired: false });
      clock();
      at(antes);
      const [closedBefore, crossing] = [await start(), await start()];
      expect(await lotsOf('reserva', closedBefore)).toEqual([product.vence]);
      expect(await labor(closedBefore, '2026-12-09T12:00:00Z', '2026-12-09T13:00:00Z')).toBe(10_000);
      await finish(closedBefore);
      expect(await lotsOf('saida', closedBefore)).toEqual([product.vence]);
      expect(await bill(closedBefore)).toBe(ONTEM);
      at(depois);
      // Reservada com o lote do dia 09 e concluída depois da virada: a baixa cai no lote dentro da validade.
      expect(await labor(crossing, '2026-12-09T14:00:00Z', '2026-12-09T15:00:00Z')).toBe(12_000);
      await finish(crossing);
      expect(await lotsOf('saida', crossing)).toEqual([product.longe]);
      expect(await bill(crossing)).toBe(HOJE);
      expect(await lotsOf('reserva', await start())).toEqual([product.longe]);
    });

    /* ---------------------------------------------------------------------------------------------- conexão e travas */

    it('uma conexão só: com UMA conexão livre no pool, o razão, a reserva e o relatório do caixa terminam (nenhuma segunda conexão dentro da transação)', async () => {
      const product = await lottedProduct();
      let release = () => undefined as void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let occupied = () => undefined as void;
      const ready = new Promise<void>((resolve) => { occupied = resolve; });
      const holder = inTx(async (tx) => { await tx.execute(sql`SELECT 1`); occupied(); await held; }, single);
      await ready;
      clock();
      at(antes);
      try {
        expect((await sell(product.id, null, single)).map((row) => row.lotId)).toEqual([product.vence]);
        await inTx((tx) => reservations.reserve(tx, scope, 'teste:fuso', {
          owner: { kind: 'manual', id: key('dono'), lineId: '1' }, productId: product.id, locationId: ids.main!, lotId: product.vence, qtyMilli: 1_000, expiresAt: null,
        }), single);
        const report = await new PosSalesReportService({ reader: new PostgresPosSalesReportReader(single) }).report({ ...scope, businessUnitIds: [] }, { from: ONTEM, to: ONTEM }, ALL);
        expect(report.totals.totalCents).toBe(VENDA_ANTES);
      } finally {
        release();
        await holder;
      }
    });

    it('sem trava nova: a leitura do fuso só toma AccessShare e não espera quem está mudando o fuso da empresa', async () => {
      const product = await lottedProduct();
      const modes = await inTx(async (tx) => {
        expect(await readCompanyTimeZone(tx, scope)).toBe(zone);
        return (await tx.execute(sql`SELECT DISTINCT l.mode FROM pg_catalog.pg_locks AS l
          WHERE l.pid = pg_catalog.pg_backend_pid() AND l.locktype IN ('relation', 'tuple') AND l.relation = 'public.companies'::regclass`)).rows;
      });
      expect(modes).toEqual([{ mode: 'AccessShareLock' }]);
      clock();
      at(antes);
      await admin.query('BEGIN');
      try {
        await admin.query("UPDATE public.companies SET timezone = 'America/Manaus' WHERE tenant_id = $1 AND id::text = $2", [scope.tenantId, scope.companyId]);
        // A linha da empresa está presa por outra transação: a venda termina, com o fuso que vale (o confirmado).
        expect((await sell(product.id, null)).map((row) => row.lotId)).toEqual([product.vence]);
      } finally {
        await admin.query('ROLLBACK');
      }
    });
  });
});
