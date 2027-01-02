import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { businessToday } from '../shared/src/business-date.js';
import { addDays } from '../api/src/sales/sales-totals.js';
import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { PendingSaleOutputsService, postgresPendingSaleOutputsBackend } from '../api/src/inventory/pending-sale-outputs.service.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { postgresRecurringBillingJob } from '../api/src/recurring-contracts/billing.job.js';
import { postgresReportReadExecutor, reportScopeOf, runReport } from '../api/src/reports/engine/index.js';
import { kpisReport } from '../api/src/reports/library/kpis.report.js';
import { REPORT_CHECKS } from '../api/src/reports/reconciliation/index.js';
import { NoopInventoryPort } from '../api/src/sales/noop-inventory.port.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createKitComponent, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { BillingLease } from '../api/src/recurring-contracts/billing.job.js';
import type { AnyLibraryReport } from '../api/src/reports/engine/index.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * PEND-328 no Postgres real (dz23_app com RLS), pelo gerador de verdade: a mercadoria da venda de contrato sai do estoque uma vez, pelo custo do razão; a
 * falta de saldo não impede a cobrança do mês e avisa o item e a falta; cancelar volta pelo valor exato; venda antiga só com a decisão da pessoa; margem e
 * conferência diária batem. Cada teste usa os próprios produtos e contrato. Dados SINTETICOS.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const ZONE = 'America/Sao_Paulo';
const OWNER = 'dona-328';
const TODAY = businessToday(new Date(), ZONE);
const alwaysLease: BillingLease = {
  run: async (_key, task) => ({ acquired: true, value: await task({ fencingToken: '1', holderId: 'teste', checkpoint: async () => undefined }) }),
};

type Item = { id: string; quantity: string; price?: string };

describeWithDatabase('PEND-328: estoque da venda gerada por contrato recorrente (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
  const inventory = createSalesInventoryWithReservations({ audit: async () => undefined });
  const databases: DatabaseService[] = [];
  const request = { id: 'worker:contratos', ip: undefined, headers: {} } as unknown as FastifyRequest;
  let database: DatabaseService;
  let audits: AuditTrailService;
  let screen: SalesService<DatabaseTransaction>;
  let pending: PendingSaleOutputsService<DatabaseTransaction>;
  let A: EstoqueScope;
  let B: EstoqueScope;
  let tenantId = '';
  let party = '';
  let number = 0;

  const newDatabase = () => {
    const created = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '6', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    databases.push(created);
    return created;
  };
  const salesOf = (db: DatabaseService, port: 'none' | 'real') => new SalesService<DatabaseTransaction>({
    store: postgresSalesStore(db), lookups: postgresSalesLookups(db), receivables: createLedgerReceivablesAdapter(db), commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
    inventory: port === 'real' ? inventory : new NoopInventoryPort<DatabaseTransaction>(),
  });
  const record = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => audits.recordInTransaction(request, event, transaction!);
  const generate = (db = database, day = TODAY) => postgresRecurringBillingJob({
    database: db, sales: salesOf(db, 'none'), audit: record, indexRates: () => ({ accumulated12m: async (_index, ending) => ({ missing: [ending] }) }),
    companies: { list: async () => [A] }, lease: alwaysLease,
  }).run({ now: new Date(`${day}T15:00:00.000Z`) });
  const ctx = (): SalesContext => ({ scope: A, actorId: OWNER, canApprove: true, audit: async () => undefined, authorize: () => undefined });
  const rows = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  };
  const stockOf = async (id: string) => (await rows<{ stock: string }>('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [id]))[0]?.stock ?? '0.000';
  const movementsOf = (saleId: string) => rows<{ kind: string; product: string; quantity: string; cents: string; by: string; reason: string }>(
    `SELECT movement_type AS kind, product_id::text AS product, quantity::text AS quantity, value_cents::text AS cents, created_by AS by, reason
       FROM public.inventory_stock_movements WHERE origin_id = $1 ORDER BY created_at, id`, [saleId]);
  const salesOfContract = (contractId: string) => rows<{ id: string; number: number; status: string; total: string; competence: string; linked: boolean }>(
    `SELECT s.id::text AS id, s.number, s.status, s.total::text AS total, b.competence, EXISTS (SELECT 1 FROM public.sales_receivable_links AS l WHERE l.sale_id = s.id) AS linked
       FROM public.sales_documents AS s JOIN public.sales_contract_billings AS b ON b.sales_document_id = s.id WHERE s.contract_id = $1 ORDER BY b.competence`, [contractId]);
  const noticesOf = (contractId: string) => rows<{ title: string; text: string; priority: string }>(
    `SELECT data ->> 'title' AS title, data ->> 'description' AS text, data ->> 'priority' AS priority FROM public.workspace_records
      WHERE company_id = $1 AND resource = 'tasks' AND data ->> 'contractId' = $2 AND data ->> 'kind' = 'estoque_sem_baixa' ORDER BY data ->> 'competence'`, [A.companyId, contractId]);

  async function receive(productId: string, qtyMilli: number, valueCents: number, newLot?: StockMovementRequest['newLot']): Promise<void> {
    const key = `entrada-328:${randomUUID()}`;
    await database.withTenantScope(A, async (tx) => {
      const location = await ledger.resolveDefaultSalesLocation(tx, A, OWNER, null);
      await ledger.post(tx, A, OWNER, [{ kind: 'purchase_receipt', productId, locationId: location.id, lotId: null, ...(newLot ? { newLot } : {}), qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key,
        reason: 'Compra SINTETICO' } satisfies StockMovementRequest]);
    });
  }
  async function product(name: string, qtyMilli = 10_000, valueCents = 10_000): Promise<string> {
    const id = await createCatalogProduct(admin, A, { name, salePrice: '25.00' });
    if (qtyMilli > 0) await receive(id, qtyMilli, valueCents);
    return id;
  }
  /** Contrato mensal ativo; os dos outros testes saem da fila. */
  async function contract(items: Item[], start = TODAY): Promise<string> {
    await adminCompanyScope(admin, A);
    await admin.query("UPDATE public.sales_contracts SET status = 'encerrado', next_billing_date = NULL WHERE company_id = $1 AND status = 'ativo'", [A.companyId]);
    number += 1;
    const id = randomUUID();
    await admin.query(
      `INSERT INTO public.sales_contracts (id, tenant_id, company_id, number, party_id, status, billing_frequency, billing_day, start_date, end_mode, payment_method, generate_days_before,
         billings_generated, next_billing_date, activated_at, owner_id, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'ativo', 'mensal', $6, $7, 'sem_fim', 'pix', 0, 0, $7, now(), $8, $8, $8)`, [id, A.tenantId, A.companyId, number, party, Number(start.slice(8)), start, OWNER]);
    for (const [index, item] of items.entries()) {
      await admin.query(`INSERT INTO public.sales_contract_items (tenant_id, company_id, contract_id, line_number, item_id, description, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, 'Item do contrato', $6, $7)`,
        [A.tenantId, A.companyId, id, index + 1, item.id, item.quantity, item.price ?? '25.00']);
    }
    return id;
  }
  /** Como o contrato gravava antes: a venda confirmada, sem mexer no estoque. */
  const oldSale = (contractId: string, items: Item[], issueDate: string) => database.withTenantScope(A, (tx) => salesOf(database, 'none').createConfirmedSaleInTransaction(tx, ctx(), {
    idempotencyKey: `antiga-328:${randomUUID()}`, partyId: party, issueDate, items: items.map((item) => ({ itemId: item.id, quantity: item.quantity })), contractId, origin: 'contrato' }));
  const listed = async (saleId: string) => (await pending.preview(A, null)).items.find((item) => item.saleId === saleId);
  const complete = async (saleId: string) => {
    const item = (await listed(saleId))!;
    return pending.complete({ scope: A, actorId: 'estoquista-328', audit: (event, tx) => record({ ...event, scope: A, actorKind: 'user', actorId: 'estoquista-328' }, tx) }, saleId, item.previewHash,
      item.lines.map((line) => ({ productId: line.productId, takeFromStock: line.takesByDefault })));
  };

  beforeAll(async () => {
    await admin.connect();
    database = newDatabase();
    audits = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    screen = salesOf(database, 'real');
    pending = new PendingSaleOutputsService(postgresPendingSaleOutputsBackend(database, postgresSalesStore(database)), inventory);
    const created = await createTenantWithCompanies(admin, 'pend-328', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    party = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente 328 SINTETICO', 'dono', 'dono', 'dono')`, [party, A.tenantId, A.companyId]);
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      for (const table of ['recurring_billing_runs', 'sales_contract_billings', 'sales_contract_adjustments', 'sales_contract_items']) {
        await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
      }
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]);
      await admin.query('UPDATE public.sales_documents SET contract_id = NULL WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      for (const table of ['sales_contracts', 'parties']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]).catch(() => undefined);
    }
    for (const db of databases) await db.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  it('produto e kit saem do estoque pelo custo do razão, serviço não; rodar de novo não baixa outra vez', async () => {
    const [coffee, cup] = [await product('Café 328'), await product('Copo 328', 10_000, 3_000)];
    const kit = await createCatalogProduct(admin, A, { name: 'Kit 328', type: 'kit' });
    await createKitComponent(admin, A, kit, coffee, '1.0000');
    await createKitComponent(admin, A, kit, cup, '2.0000', 1);
    const service = await createCatalogProduct(admin, A, { name: 'Limpeza 328', type: 'servico' });
    const id = await contract([{ id: coffee, quantity: '2' }, { id: kit, quantity: '1' }, { id: service, quantity: '1' }]);
    expect((await generate()).companies[0]).toMatchObject({ generated: 1, failures: 0 });
    await generate();
    const [sale, ...others] = await salesOfContract(id);
    expect(others).toEqual([]);
    const movements = await movementsOf(sale!.id);
    expect(movements.map(({ kind, product: item, quantity, cents }) => [kind, item, quantity, cents]).sort()).toEqual([
      ['sale_output', coffee, '-1.000', '-1000'], ['sale_output', coffee, '-2.000', '-2000'], ['sale_output', cup, '-2.000', '-600'],
    ].sort());
    expect(new Set(movements.map((row) => `${row.by}|${row.reason}`))).toEqual(new Set([`system:contratos|Venda nº ${sale!.number}, do contrato nº ${number}`]));
    expect([await stockOf(coffee), await stockOf(cup)]).toEqual(['7.000', '8.000']);
    expect(await noticesOf(id)).toEqual([]);
    expect(await listed(sale!.id)).toBeUndefined();
  }, 60_000);

  it('duas rotinas ao mesmo tempo, com meses atrasados: uma venda e uma baixa por mês', async () => {
    const item = await product('Filtro 328', 20_000, 20_000);
    const id = await contract([{ id: item, quantity: '2' }], `${addDays(TODAY, -100).slice(0, 7)}-05`);
    const results = await Promise.all([generate(newDatabase()), generate(newDatabase())]);
    expect(results.map((result) => result.companies[0]!.failures)).toEqual([0, 0]);
    const sales = await salesOfContract(id);
    expect(sales.length).toBeGreaterThanOrEqual(3);
    expect(new Set(sales.map((sale) => sale.competence)).size).toBe(sales.length);
    for (const sale of sales) expect((await movementsOf(sale.id)).map((row) => [row.kind, row.quantity])).toEqual([['sale_output', '-2.000']]);
    expect(await stockOf(item)).toBe(`${20 - 2 * sales.length}.000`);
  }, 90_000);

  it('sem saldo: a cobrança do mês sai inteira, nada sai do estoque e o aviso diz cada item e a falta; com a entrada, a pessoa completa', async () => {
    const [full, short, empty] = [await product('Papel 328'), await product('Tinta 328', 500, 1_000), await product('Fita 328', 0)];
    const id = await contract([{ id: full, quantity: '1' }, { id: short, quantity: '2' }, { id: empty, quantity: '1' }]);
    expect((await generate()).companies[0]).toMatchObject({ generated: 1, failures: 0, errors: [] });
    await generate();
    const [sale] = await salesOfContract(id);
    expect(sale).toMatchObject({ status: 'confirmada', total: '100.00', linked: true });
    expect(await movementsOf(sale!.id)).toEqual([]);
    expect([await stockOf(full), await stockOf(short)]).toEqual(['10.000', '0.500']);
    const notices = await noticesOf(id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ priority: 'alta', title: expect.stringContaining(`contrato nº ${number}`) });
    expect(notices[0]!.text).toContain('Tinta 328 SINTETICO: precisa de 2, há 0,5, faltam 1,5; Fita 328 SINTETICO: precisa de 1, há 0, faltam 1.');
    expect(notices[0]!.text).not.toContain('Papel');

    expect(await listed(sale!.id)).toMatchObject({ source: 'contrato', lines: expect.arrayContaining([expect.objectContaining({ productId: short, qtyMilli: 2_000, onHandMilli: 500 })]) });
    await expect(complete(sale!.id)).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    await receive(short, 2_000, 4_000);
    await receive(empty, 1_000, 700);
    // A entrada de compra não é acerto do saldo: a sugestão continua sendo tirar.
    expect(await complete(sale!.id)).toEqual({ saleId: sale!.id, taken: 3, kept: 0 });
    expect([await stockOf(full), await stockOf(short), await stockOf(empty)]).toEqual(['9.000', '0.500', '0.000']);
    expect(await listed(sale!.id)).toBeUndefined();
    await generate();
    expect(await movementsOf(sale!.id)).toHaveLength(3);
  }, 60_000);

  it('kit sem componentes e lote vencido também não impedem a cobrança, e o aviso diz o motivo', async () => {
    const kit = await createCatalogProduct(admin, A, { name: 'Kit vazio 328', type: 'kit' });
    const first = await contract([{ id: kit, quantity: '1' }]);
    expect((await generate()).companies[0]).toMatchObject({ generated: 1, failures: 0 });
    expect((await noticesOf(first))[0]!.text).toContain('O kit Kit vazio 328 SINTETICO está sem componentes');

    const lotted = await createCatalogProduct(admin, A, { name: 'Leite 328', tracksLots: true, tracksExpiry: true });
    await receive(lotted, 5_000, 5_000, { code: 'L-328', expiresOn: addDays(TODAY, -1) });
    const second = await contract([{ id: lotted, quantity: '1' }]);
    expect((await generate()).companies[0]).toMatchObject({ generated: 1, failures: 0 });
    expect(await stockOf(lotted)).toBe('5.000');
    expect((await noticesOf(second))[0]!.text).toContain('Leite 328 SINTETICO: precisa de 1, há 0, faltam 1. Lote vencido não conta.');
  }, 60_000);

  it('a última unidade disputada com uma venda da tela: a cobrança sai sempre, o saldo nunca fica negativo e quem perdeu fica sem baixa', async () => {
    for (let round = 0; round < 5; round += 1) {
      const item = await product(`Disputa 328-${round}`, 1_000, 1_000);
      const id = await contract([{ id: item, quantity: '1' }]);
      const [billing, sale] = await Promise.allSettled([generate(newDatabase()),
        screen.create(ctx(), { kind: 'venda', idempotencyKey: `disputa-328:${randomUUID()}`, partyId: party, items: [{ itemId: item, quantity: '1' }] })]);
      expect(billing.status === 'fulfilled' && billing.value.companies[0]).toMatchObject({ generated: 1, failures: 0 });
      const [charged] = await salesOfContract(id);
      expect(await stockOf(item)).toBe('0.000');
      expect((await movementsOf(charged!.id)).length + (sale.status === 'fulfilled' ? 1 : 0), 'só uma levou').toBe(1);
      expect(await noticesOf(id)).toHaveLength(sale.status === 'fulfilled' ? 1 : 0);
    }
  }, 120_000);

  it('cancelar devolve pelo valor exato da saída, mesmo com o custo médio já outro; venda que não baixou não devolve nada', async () => {
    const item = await product('Cabo 328', 3_000, 1_000);
    const id = await contract([{ id: item, quantity: '1' }]);
    await generate();
    const [sale] = await salesOfContract(id);
    const [out] = await movementsOf(sale!.id);
    await receive(item, 7_000, 70_000);
    await screen.cancel(ctx(), sale!.id, { reason: 'Cliente desistiu' });
    expect((await movementsOf(sale!.id)).map((row) => [row.kind, row.quantity, row.cents])).toEqual([['sale_output', '-1.000', out!.cents], ['sale_reversal', '1.000', String(-Number(out!.cents))]]);
    expect(await rows('SELECT stock::text AS stock FROM public.inventory_item_stock WHERE product_id = $1', [item])).toEqual([{ stock: '10.000' }]);

    const missing = await product('Sem saldo 328', 0);
    const other = await contract([{ id: missing, quantity: '1' }]);
    await generate();
    const [unstocked] = await salesOfContract(other);
    await screen.cancel(ctx(), unstocked!.id, { reason: 'Cliente desistiu' });
    expect(await movementsOf(unstocked!.id)).toEqual([]);
    expect(await listed(unstocked!.id)).toBeUndefined();
  }, 60_000);

  it('venda antiga do contrato não baixa sozinha: aparece na lista, sai hoje quando a pessoa decide, e a de só serviço nem aparece', async () => {
    const [item, service] = [await product('Toner 328'), await createCatalogProduct(admin, A, { name: 'Suporte 328', type: 'servico' })];
    const id = await contract([{ id: item, quantity: '2' }]);
    const before = addDays(TODAY, -60);
    const [old, serviceOnly] = [await oldSale(id, [{ id: item, quantity: '3' }], before), await oldSale(id, [{ id: service, quantity: '1' }], before)];
    await generate();
    expect(await movementsOf(old.id)).toEqual([]);
    expect(await stockOf(item)).toBe('8.000');
    expect(await listed(serviceOnly.id)).toBeUndefined();
    expect(await listed(old.id)).toMatchObject({ source: 'contrato', number: old.number, lines: [{ productId: item, qtyMilli: 3_000 }] });
    expect((await pending.preview(B, null)).items).toEqual([]);
    await complete(old.id);
    expect(await rows('SELECT quantity::text AS quantity, created_at > now() - interval \'1 hour\' AS today FROM public.inventory_stock_movements WHERE origin_id = $1', [old.id])).toEqual([{ quantity: '-3.000', today: true }]);
    expect(await stockOf(item)).toBe('5.000');
  }, 60_000);

  it('custo, margem e conferência diária acompanham; o razão de estoque fecha', async () => {
    const day = `${addDays(TODAY, -400).slice(0, 8)}05`;
    const item = await product('Margem 328');
    const id = await contract([{ id: item, quantity: '1' }], day);
    await generate(database, day);
    const [sale] = await salesOfContract(id);
    expect(await movementsOf(sale!.id)).toHaveLength(1);
    const open = () => runReport(kpisReport as unknown as AnyLibraryReport, reportScopeOf({ ...A, actorId: 'dono', memberBusinessUnitIds: [], timeZone: ZONE, now: new Date(),
      access: { profileId: 'teste', profileName: 'Dono SINTETICO', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } }),
    { preset: 'personalizado', from: day, to: day }, { executor: postgresReportReadExecutor(database), now: () => new Date() });
    // Vendido a R$ 25,00, com custo de R$ 10,00.
    const report = await open();
    expect([report.totals.margem_mercadoria_bp, report.totals.margem_bruta_gerencial_bp]).toEqual([6_000, 6_000]);
    const check = () => database.withTenantScope(A, (tx) => REPORT_CHECKS.find((entry) => entry.reportKey === 'indicadores')!.variants[0]!.read(tx, { ...A, timeZone: ZONE, today: '2099-12-31', now: new Date().toISOString(), from: day, to: day }));
    expect(await check()).toMatchObject({ margem_mercadoria_bp: 6_000, margem_bruta_gerencial_bp: 6_000 });
    expect(report.notices).toBeUndefined();
    // PEND-330: no mesmo dia, outra cobrança de contrato sem saldo (sem custo): a margem não sobe, e o aviso diz quanto ficou de fora.
    await contract([{ id: await product('Sem custo 328', 0), quantity: '3' }], day);
    await generate(database, day);
    const partial = await open();
    expect(partial.totals).toMatchObject({ margem_mercadoria_bp: 6_000, margem_bruta_gerencial_bp: 6_000 });
    expect(partial.notices?.join(' ')).toMatch(/R\$\s75,00 vendidos \(75,00\s?% do faturamento líquido\) ficaram de fora/u);
    expect(await check()).toMatchObject({ margem_mercadoria_bp: 6_000, margem_bruta_gerencial_bp: 6_000 });
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  }, 60_000);
});
