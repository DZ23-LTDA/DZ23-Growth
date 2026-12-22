import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { createSaleOriginReader } from '../api/src/fiscal/origins/sale-origin.reader.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../api/src/inventory/ledger/index.js';
import { createPostgresSalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import { createPostgresServiceOrderExecution, createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { CapturedAudit } from './helpers/service-order-sintetico.js';

/*
 * F5-E4 no Postgres real (migração 20261213001050_f5_venda_origem_os.sql), banco descartável dz23_f5_e4, como dz23_app
 * (RLS forçado), com a OS e a execução REAIS (E1/E3), o razão REAL (B2), o `SalesService` REAL da F2 com o adaptador REAL de
 * estoque da venda (B8) e o adaptador REAL de recebíveis do razão (F3):
 *   - OS → venda de origem ordem_servico (service_order_id) → títulos a receber da venda → o leitor de origem `venda` da F4
 *     (o que a prévia/emissão da nota usa) lê a venda sem erro de origem; as peças não saem de novo do estoque;
 *   - faturar duas vezes AO MESMO TEMPO em duas conexões → uma venda só (a OS é T1; a segunda devolve a mesma venda);
 *   - o banco recusa a segunda venda viva da mesma OS (índice único) e a origem sem a OS (CHECK);
 *   - empresa B não lê a venda nem a ligação da A; a coluna não se altera pelo dz23_app;
 *   - down/ recusa com dado (comando a comando e na transação); ciclo up → down → up numa transação desfeita no fim.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213001050_f5_venda_origem_os.sql', scriptsDir));
const downSql = read(new URL('down/20261213001050_f5_venda_origem_os.sql', scriptsDir));
const MEMBERS = ['dono-1', 'tecnico-1', 'financeiro-1'];

type Scope = { tenantId: string; companyId: string };
type PgError = { code?: string; message?: string; constraint?: string };

describeWithDatabase('F5-E4: OS → venda de origem ordem_servico no PostgreSQL', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const clock = { at: new Date('2026-12-14T13:00:00.000Z'), now() { return new Date(this.at.getTime()); } };
  const audits: CapturedAudit[] = [];
  let scopeA: Scope;
  let scopeB: Scope;
  const customerA = randomUUID();
  let location = '';
  let piece = '';
  let service = '';
  let module: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let billing: ReturnType<typeof createServiceOrderBillingService<DatabaseTransaction>>;
  let sales: SalesService<DatabaseTransaction>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let seq = 0;
  const key = (label: string) => `chave-f5e4-${label}-${++seq}-${randomUUID().slice(0, 8)}`;
  const ctx = (actor = 'dono-1', scope?: Scope) => serviceOrderContext(scope ?? scopeA, actor, { audits });
  const ledger = new StockLedgerService<DatabaseTransaction>(new PostgresStockLedgerRepository());

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_CONNECTION_TIMEOUT: '5000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    const created = await createTenantWithCompanies(admin, 'f5e4', 2);
    [scopeA, scopeB] = created.scopes as [Scope, Scope];
    for (const scope of [scopeA, scopeB]) {
      for (const member of MEMBERS) {
        await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')",
          [randomUUID(), scope.tenantId, scope.companyId, member]);
      }
    }
    await database.withTenantScope(scopeA, (tx) => provisionFinanceDefaults(tx, scopeA));
    await database.withTenantScope(scopeA, (tx) => tx.execute(sql`
      INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES (${customerA}::uuid, ${scopeA.tenantId}, ${scopeA.companyId}, 'pj', ARRAY['customer'], 'Cliente SINTETICO F5-E4', 'dono-1', 'dono-1', 'dono-1')`));
    location = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO E4', 'teste:f5e4') RETURNING id::text AS id",
      [scopeA.tenantId, scopeA.companyId, `E4-${randomUUID().slice(0, 6).toUpperCase()}`])).rows[0]!.id;
    piece = await createCatalogProduct(admin, scopeA, { name: 'Rolamento SINTETICO E4', type: 'produto', salePrice: '25.00' });
    service = await createCatalogProduct(admin, scopeA, { name: 'Revisão SINTETICO E4', type: 'servico', salePrice: '150.00' });
    await database.withTenantScope(scopeA, (tx) => ledger.post(tx, scopeA, 'teste:f5e4', [{
      kind: 'entry', productId: piece, locationId: location, lotId: null, qtyMilli: 10_000, valueCents: 10_000,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `teste:f5e4:${randomUUID()}`, reason: 'Estoque SINTETICO',
    }]));
    const now = () => clock.now();
    module = createServiceOrderModule<DatabaseTransaction>({
      backend: postgresServiceOrderBackend(database, { execution: createPostgresServiceOrderExecution({ now }) }), storage: new MemoryServiceOrderStorage(), clock,
    });
    receivables = createLedgerReceivablesAdapter(database, { now });
    sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables,
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: createPostgresSalesInventoryAdapter({ now }), today: () => '2026-12-14',
    });
    billing = createServiceOrderBillingService<DatabaseTransaction>({ module, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock });
    for (const scope of [scopeA, scopeB]) await module.orders.updateSettings(ctx('dono-1', scope), { acceptanceRequired: false });
  }, 120_000);

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  const items = (): ServiceOrderItemInput[] => [
    { kind: 'peca', productId: piece, description: 'Rolamento SINTETICO', qtyMilli: 2000, unitPriceCents: 2500, discountCents: 500, locationId: location },
    { kind: 'servico', productId: service, description: 'Revisão SINTETICO', qtyMilli: 1000, unitPriceCents: 15_000 },
  ];

  async function concluded() {
    const { order } = await module.orders.open(ctx(), { customerPartyId: customerA, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items: items() }, key('abrir'));
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await module.orders.transition(ctx(), order.id, to);
    return module.orders.get(ctx(), order.id);
  }

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scopeA);
    return (await admin.query(text, params)).rows as T[];
  }

  let billedSaleId = '';
  let billedOrderId = '';

  it('OS → venda de origem ordem_servico → títulos a receber → leitor de origem venda da F4 sem erro; peças não saem de novo', async () => {
    const order = await concluded();
    expect(order).toMatchObject({ status: 'concluida', totalCents: 19_500 });
    const movementsBefore = await rows<{ kind: string; n: number }>(
      "SELECT movement_type AS kind, count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3::uuid GROUP BY 1 ORDER BY 1",
      [scopeA.tenantId, scopeA.companyId, piece]);
    const preview = await billing.preview(ctx('financeiro-1'), order.id);
    const result = await billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    expect(result).toMatchObject({ replayed: false, order: { status: 'faturada' }, sale: { totalCents: 19_500 } });
    billedSaleId = result.sale.id;
    billedOrderId = order.id;
    const [saleRow] = await rows<{ origin: string; service_order_id: string; status: string; total: string }>(
      'SELECT origin, service_order_id::text AS service_order_id, status, total::text AS total FROM public.sales_documents WHERE id = $1::uuid', [billedSaleId]);
    expect(saleRow).toEqual({ origin: 'ordem_servico', service_order_id: order.id, status: 'confirmada', total: '195.00' });
    // A conta a receber da F3 (razão), como toda venda.
    const statuses = await receivables.statusForSale(scopeA, billedSaleId);
    expect(statuses.map((status) => [status.installment, status.amountCents, status.status])).toEqual([[1, 19_500, 'aberta']]);
    // As peças saíram uma vez (consumo da E3); a venda não baixou de novo.
    const movementsAfter = await rows<{ kind: string; n: number }>(
      "SELECT movement_type AS kind, count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3::uuid GROUP BY 1 ORDER BY 1",
      [scopeA.tenantId, scopeA.companyId, piece]);
    expect(movementsAfter).toEqual(movementsBefore);
    expect(movementsAfter.find((row) => row.kind === 'sale_output')).toBeUndefined();
    // F4: o leitor de origem `venda` (prévia e emissão da nota) lê a venda da OS sem FISCAL_ORIGIN_USE_OTHER.
    const snapshot = await database.withTenantScope(scopeA, (tx) => createSaleOriginReader(postgresFiscalOriginSources(database))
      .read(tx, scopeA, { kind: 'venda', id: billedSaleId }, { actorId: 'financeiro-1' }));
    expect(snapshot).toMatchObject({ kind: 'venda', id: billedSaleId, recipientPartyId: customerA });
    const payload = (snapshot.payload as { origin: { totalCents: number; items: unknown[] } }).origin;
    expect(payload.totalCents).toBe(19_500);
    expect(payload.items).toHaveLength(2);
    // Trilha da OS e da venda na transação.
    expect(audits.some((entry) => entry.event.action === 'service_orders.status_changed' && entry.inTransaction)).toBe(true);
    expect(audits.some((entry) => entry.event.action === 'sales.sale.confirm' && entry.inTransaction)).toBe(true);
  });

  it('faturar duas vezes ao mesmo tempo (duas conexões, chaves diferentes) → uma venda só; a segunda devolve a mesma', async () => {
    const order = await concluded();
    const preview = await billing.preview(ctx('financeiro-1'), order.id);
    const [first, second] = await Promise.all([
      billing.bill(ctx('financeiro-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('corrida-a') }),
      billing.bill(ctx('dono-1'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('corrida-b') }),
    ]);
    expect(first.sale.id).toBe(second.sale.id);
    expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
    const linked = await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.sales_documents WHERE service_order_id = $1::uuid', [order.id]);
    expect(linked[0]!.n).toBe(1);
    expect(await receivables.statusForSale(scopeA, first.sale.id)).toHaveLength(1);
  });

  it('o banco recusa a segunda venda viva da mesma OS (índice único) e a origem ordem_servico sem a OS (CHECK)', async () => {
    expect(billedSaleId).not.toBe('');
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scopeA, true);
      const duplicate = await admin.query(`
        INSERT INTO public.sales_documents (id, tenant_id, company_id, kind, number, status, party_id, issue_date, items_total, total, origin, service_order_id, owner_id, created_by)
        SELECT pg_catalog.gen_random_uuid(), tenant_id, company_id, kind, number + 100000, status, party_id, issue_date, items_total, total, origin, service_order_id, owner_id, created_by
          FROM public.sales_documents WHERE id = $1::uuid`, [billedSaleId]).then(() => null, (error: PgError) => error);
      expect(duplicate).toMatchObject({ code: '23505', constraint: 'uq_sales_documents_service_order' });
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, scopeA, true);
      await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
      const orphan = await admin.query('UPDATE public.sales_documents SET service_order_id = NULL WHERE id = $1::uuid', [billedSaleId]).then(() => null, (error: PgError) => error);
      expect(orphan).toMatchObject({ code: '23514', constraint: 'sales_documents_service_order_check' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('empresa B não lê a venda nem a ligação da A; o dz23_app não altera a ligação com a OS', async () => {
    const seen = await database.withTenantScope(scopeB, (tx) => tx.execute(sql`
      SELECT count(*)::int AS n FROM public.sales_documents WHERE service_order_id = ${billedOrderId}::uuid OR id = ${billedSaleId}::uuid`));
    expect((seen.rows[0] as { n: number }).n).toBe(0);
    const update = await database.withTenantScope(scopeA, (tx) => tx.execute(sql`
      UPDATE public.sales_documents SET service_order_id = NULL WHERE id = ${billedSaleId}::uuid`)).then(() => null, (error: PgError & { cause?: PgError }) => error.cause ?? error);
    // Sem UPDATE na coluna para o dz23_app (permissão negada), antes de qualquer gatilho.
    expect(update?.code).toBe('42501');
  });

  it('down/: comando a comando recusa e nada muda; numa transação com venda de OS recusa', async () => {
    const refused = await runDownStatementByStatement(admin, downSql);
    expect(refused.message).toMatch(/DZ23_F5_VENDA_ORIGEM_OS_DOWN_NOT_IN_TRANSACTION/u);
    const column = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_documents' AND column_name = 'service_order_id'");
    expect(column.rows[0]!.n).toBe(1);
    await admin.query('BEGIN');
    try {
      const withRows = await admin.query(downSql).then(() => null, (error: PgError) => error);
      expect(withRows?.message).toMatch(/DZ23_F5_VENDA_ORIGEM_OS_DOWN_HAS_ROWS/u);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('ciclo up → down → up numa transação desfeita no fim (o dado da E4 sai antes, só nela)', async () => {
    await admin.query('BEGIN');
    try {
      for (const table of ['sales_documents', 'service_order_requests']) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      await admin.query("UPDATE public.sales_documents SET origin = 'manual', service_order_id = NULL WHERE service_order_id IS NOT NULL OR origin = 'ordem_servico'");
      await admin.query("DELETE FROM public.service_order_requests WHERE operation = 'bill'");
      await admin.query(downSql);
      const gone = await admin.query<{ c: number; i: string | null; d: string }>(`
        SELECT (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_documents' AND column_name = 'service_order_id') AS c,
               pg_catalog.to_regclass('public.uq_sales_documents_service_order')::text AS i,
               (SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'sales_documents_origin_check') AS d`);
      expect(gone.rows[0]).toMatchObject({ c: 0, i: null });
      expect(gone.rows[0]!.d).not.toContain('ordem_servico');
      await admin.query(upSql);
      const back = await admin.query<{ c: number; i: string | null }>(`
        SELECT (SELECT count(*)::int FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'sales_documents' AND column_name = 'service_order_id') AS c,
               pg_catalog.to_regclass('public.uq_sales_documents_service_order')::text AS i`);
      expect(back.rows[0]).toEqual({ c: 1, i: 'uq_sales_documents_service_order' });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
