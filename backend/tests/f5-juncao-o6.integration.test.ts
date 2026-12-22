import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { createPostgresSalesInventoryAdapter } from '../api/src/inventory/sales-inventory.adapter.js';
import { OfflineSyncService, postgresOfflineSyncBackend } from '../api/src/pos/offline-sync/index.js';
import { ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { postgresPurchaseReceiptEffects } from '../api/src/purchases/payables/index.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseReturnService, postgresPurchaseReturnBackend, postgresPurchaseReturnFinance } from '../api/src/purchases/returns/index.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { createServiceOrderBillingService, salesServiceBillingPort } from '../api/src/service-orders/billing/index.js';
import { createServiceOrderModule, postgresServiceOrderBackend } from '../api/src/service-orders/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER } from './helpers/purchase-fixtures.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';
import { MemoryServiceOrderStorage, serviceOrderContext } from './helpers/service-order-sintetico.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient } from '../api/src/inventory/ledger/index.js';
import type { OfflineSaleInput } from '../api/src/pos/offline-sync/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { PosActorContext } from '../api/src/pos/shifts/index.js';
import type { PurchaseActorContext, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * Junção da onda 6 da F5 no Postgres real (dz23_app com RLS forçado), com TODAS as migrações da F5 aplicadas (até a 001100),
 * montando os serviços como o app.ts monta — o razão SEM porta contábil explícita (a H1 vem ligada por PADRÃO no
 * StockLedgerService), a devolução com a porta financeira da F3, a OS no backend Postgres padrão (execução da E3) e o faturamento
 * pelo SalesService com as portas de vendas, a venda offline pelo backend Postgres da D6:
 *
 * 1. C5 × H1: o recebimento gera `inventory.receipt.posted`; a devolução gera `inventory.purchase_return.posted` que aponta o
 *    evento da entrada (returnOf) e leva a diferença de custo; o abatimento cai na conta 'compra' do recebimento.
 * 2. E4 × E3 × H1: a peça da OS sai UMA vez (consumo da E3, `inventory.service_order.consumed`); faturar a OS cria a venda de
 *    origem ordem_servico (conta a receber) SEM movimento nem evento de estoque novo.
 * 3. D6 × H1: a venda offline aceita baixa o estoque com `inventory.cogs.posted`; a mesma venda reenviada pela fila não grava
 *    outro movimento nem outro evento.
 * 4. As quatro AO MESMO TEMPO no mesmo produto e depósito (devolução ∥ venda offline ∥ OS em execução ∥ faturar outra OS), N
 *    rodadas: sem impasse; cada movimento do razão em EXATAMENTE um evento do estoque; empresa = Σ razão = Σ depósitos; conferência
 *    sem divergência. F5_JUNCAO_O6_ROUNDS (inteiro ≥ 2; padrão 4).
 * Dados SINTETICOS; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

function parseRounds(raw: string | undefined, fallback = 4): number {
  if (raw === undefined) return fallback;
  const value = Number(raw.trim());
  if (!/^\d+$/u.test(raw.trim()) || !Number.isSafeInteger(value) || value < 2) {
    throw new Error(`F5_JUNCAO_O6_ROUNDS inválido ("${raw}"): use um número inteiro de rodadas, no mínimo 2.`);
  }
  return value;
}

const ROUNDS = parseRounds(process.env.F5_JUNCAO_O6_ROUNDS);
const DEADLOCK_CODES = new Set(['40P01', '40001', '55P03']);
const INITIAL_MILLI = 500_000;
const RECEIPT_MILLI = 10_000;
const RETURN_MILLI = 4_000;
const UNIT_COST_CENTS = 1_200;
const OS_MILLI = 2_000;
const SALE_MILLI = 1_000;
const SALE_CENTS = 5_000;
const auditRequest = { id: 'req-juncao-o6', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const milliText = (milli: number) => `${milli < 0 ? '-' : ''}${(Math.abs(milli) / 1000).toFixed(3)}`;

type Outcome = { op: string; ok: boolean; code?: string; message?: string; pg?: string };
async function settle(op: string, work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return { op, ok: true };
  } catch (error) {
    const failure = error as { code?: unknown; message?: string; cause?: { code?: string } };
    const pg = typeof failure.cause?.code === 'string' ? failure.cause.code : typeof failure.code === 'string' && /^[0-9A-Z]{5}$/u.test(failure.code) ? failure.code : undefined;
    return { op, ok: false, ...(typeof failure.code === 'string' ? { code: failure.code } : {}), ...(failure.message ? { message: failure.message.slice(0, 240) } : {}), ...(pg ? { pg } : {}) };
  }
}
const jitter = () => new Promise<void>((resolve) => setTimeout(resolve, Math.floor(Math.random() * 12)));

describeWithDatabase('junção F5 onda 6: devolução de compra × venda offline × OS faturada × evento contábil do estoque (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  // Como o app.ts: o razão SEM porta contábil explícita — o padrão (H1) grava o evento na mesma transação.
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository());
  let tenantId = '';
  let A: EstoqueScope;
  let main = '';
  let terminal = '';
  let shiftId = '';
  let deviceId = '';
  const ids = { supplier: randomUUID(), customer: randomUUID(), piece: '', service: '' };
  let receipts: PurchaseReceiptService<DatabaseTransaction>;
  let returns: PurchaseReturnService<DatabaseTransaction>;
  let orders: ReturnType<typeof createServiceOrderModule<DatabaseTransaction>>;
  let billing: ReturnType<typeof createServiceOrderBillingService<DatabaseTransaction>>;
  let receivables: ReturnType<typeof createLedgerReceivablesAdapter>;
  let sync: OfflineSyncService<DatabaseTransaction>;
  let shifts: ShiftService<DatabaseTransaction>;

  const key = (label: string) => `o6-${label}-${randomUUID()}`;
  const unitsNone = { businessUnitIds: [] as string[] };
  const purchaseCtx = (): PurchaseActorContext => ({
    scope: A as PurchaseScope, actorId: 'comprador-o6', access: BUYER_APPROVER, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId: 'comprador-o6' }, transaction!),
  });
  const osCtx = (actor = 'dono-o6') => serviceOrderContext(A, actor, { ownOnly: false, unitIds: null });
  const saleCtx = (): SaleV2ActorContext => ({ scope: { ...A, ...unitsNone }, actorId: 'caixa-o6', ownerOnly: false, foreignShift: 'not_found', audit: async () => undefined });
  const shiftCtx = (): PosActorContext => ({ scope: { ...A, ...unitsNone }, actorId: 'caixa-o6', ownerOnly: false, foreignShift: 'not_found' });

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  }

  /** Eventos do estoque que contêm o movimento (o mesmo movimento nunca entra em dois). */
  const eventsOf = (movementId: string) => rows<{ id: string; type: string; refs: { returnOf?: string; costDifferenceCents?: number; movementIds: string[] } }>(
    `SELECT e.id::text AS id, e.event_type AS type, e.payload -> 'refs' AS refs FROM public.accounting_events AS e
      WHERE e.tenant_id = $1 AND e.company_id = $2 AND e.source_domain = 'inventory' AND e.payload -> 'refs' -> 'movementIds' ? $3 ORDER BY e.seq`,
    [A.tenantId, A.companyId, movementId]);
  const inventoryEventCount = async () => (await rows<{ n: number }>(
    "SELECT count(*)::int AS n FROM public.accounting_events WHERE tenant_id = $1 AND company_id = $2 AND source_domain = 'inventory'", [A.tenantId, A.companyId]))[0]!.n;
  const movementsOf = (originKind: string, originId: string) => rows<{ id: string; kind: string; qty: string }>(
    `SELECT id::text AS id, movement_type AS kind, quantity::text AS qty FROM public.inventory_stock_movements
      WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = $3 AND origin_id = $4 ORDER BY created_at, id`, [A.tenantId, A.companyId, originKind, originId]);

  /** Recebimento manual confirmado (com a conta 'compra' da C4), FORA da corrida. */
  async function confirmedReceipt() {
    const who = purchaseCtx();
    const { receipt } = await receipts.start(who, { purchaseOrderId: null, supplierPartyId: ids.supplier, locationId: main }, key('inicio'));
    await receipts.setLines(who, receipt.id, [{ orderLineId: null, productId: ids.piece, qtyMilli: RECEIPT_MILLI, purchaseUnit: 'UN', conversionFactor4: 10_000,
      unitPriceCents: UNIT_COST_CENTS, discountCents: 0, ipiCents: 0, icmsStCents: 0 }], receipt.version);
    const preview = await receipts.preview(who, receipt.id);
    return (await receipts.confirm(who, receipt.id, { previewHash: preview.previewHash, idempotencyKey: key('confirma'), acceptedDivergenceIds: preview.pendingDivergenceIds })).receipt;
  }

  async function returnBody(receiptId: string, receiptLineId: string, qtyMilli = RETURN_MILLI) {
    const lines = [{ receiptLineId, qtyMilli }];
    const preview = await returns.preview(purchaseCtx(), { receiptId, lines });
    return { receiptId, lines, previewHash: preview.previewHash, idempotencyKey: key('devolucao') };
  }

  const osItems = (): ServiceOrderItemInput[] => [
    { kind: 'peca', productId: ids.piece, description: 'Peça SINTETICO O6', qtyMilli: OS_MILLI, unitPriceCents: 2_500, locationId: main },
    { kind: 'servico', productId: ids.service, description: 'Mão de obra SINTETICO O6', qtyMilli: 1_000, unitPriceCents: 10_000 },
  ];
  const openOrder = async () => (await orders.orders.open(osCtx(), { customerPartyId: ids.customer, technicianMemberId: 'tecnico-o6', reportedIssue: 'Defeito SINTETICO O6',
    items: osItems() }, key('os'))).order;
  async function concludedOrder() {
    const order = await openOrder();
    for (const to of ['em_execucao', 'aguardando_aceite', 'concluida'] as const) await orders.orders.transition(osCtx(), order.id, to);
    return order;
  }

  const offlineSale = (extra: Partial<OfflineSaleInput> = {}): OfflineSaleInput => ({
    deviceId, clientSaleId: randomUUID(), terminalId: terminal, shiftId,
    items: [{ productId: ids.piece, qtyMilli: SALE_MILLI, unitPriceCents: SALE_CENTS, discountCents: 0, name: 'Peça SINTETICO O6' }], discountCents: 0,
    payments: [{ method: 'dinheiro', amountCents: SALE_CENTS }], changeCents: 0, offline: { soldAt: new Date().toISOString() }, ...extra,
  });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    // Como o app.ts: a porta da C4 no confirm do recebimento; a devolução com a porta financeira da F3.
    receipts = new PurchaseReceiptService<DatabaseTransaction>({ backend: postgresReceiptBackend(database, ledger), payable: postgresPurchaseReceiptEffects() });
    returns = new PurchaseReturnService<DatabaseTransaction>({ backend: postgresPurchaseReturnBackend(database, ledger), finance: postgresPurchaseReturnFinance() });
    // Como o app.ts: o backend Postgres PADRÃO das OS (execução da E3) e o faturamento pelo SalesService com as portas de vendas.
    const clock = { now: () => new Date() };
    orders = createServiceOrderModule<DatabaseTransaction>({ backend: postgresServiceOrderBackend(database), storage: new MemoryServiceOrderStorage(), clock });
    receivables = createLedgerReceivablesAdapter(database);
    const sales = new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables, commissions: new RecordingCommissionsPort<DatabaseTransaction>(),
      inventory: createPostgresSalesInventoryAdapter({}),
    });
    billing = createServiceOrderBillingService<DatabaseTransaction>({ module: orders, sales: salesServiceBillingPort<DatabaseTransaction>(sales), clock });
    sync = new OfflineSyncService(postgresOfflineSyncBackend(database));
    shifts = new ShiftService(postgresShiftBackend(database));

    const created = await createTenantWithCompanies(admin, 'juncao-o6', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    for (const member of ['dono-o6', 'tecnico-o6', 'financeiro-o6']) {
      await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, $4, 'operator', 'active')", [randomUUID(), A.tenantId, A.companyId, member]);
    }
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, document_kind, document_value, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], 'Fornecedor O6 SINTETICO', 'cnpj', '11444777000161', 'dono', 'dono', 'dono')`, [ids.supplier, A.tenantId, A.companyId]);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pf', ARRAY['customer'], 'Cliente O6 SINTETICO', 'dono-o6', 'dono-o6', 'dono-o6')`, [ids.customer, A.tenantId, A.companyId]);
    ids.piece = await createCatalogProduct(admin, A, { name: 'Peça da junção O6', salePrice: '50.00' });
    ids.service = await createCatalogProduct(admin, A, { name: 'Mão de obra O6', type: 'servico', salePrice: '100.00' });
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    main = (await database.withTenantScope(A, (tx) => ledger.resolveDefaultSalesLocation(tx, A, 'teste:juncao-o6', null))).id;
    await database.withTenantScope(A, (tx) => ledger.post(tx, A, 'teste:juncao-o6', [{
      kind: 'entry', productId: ids.piece, locationId: main, lotId: null, qtyMilli: INITIAL_MILLI, valueCents: INITIAL_MILLI,
      origin: { kind: 'teste', id: randomUUID() }, effectKey: `abertura-o6:${randomUUID()}`, reason: 'Abertura SINTETICO',
    }]));
    await orders.orders.updateSettings(osCtx(), { acceptanceRequired: false });
    terminal = randomUUID();
    await admin.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by)
      VALUES ($1, $2, $3, NULL, 'Terminal O6 SINTETICO', $4, 'teste:juncao-o6', 'teste:juncao-o6')`, [terminal, A.tenantId, A.companyId, `O6-${terminal.slice(0, 6).toUpperCase()}`]);
    await database.withTenantScope(A, (tx) => tx.execute(sql`INSERT INTO public.pos_settings (tenant_id, company_id, offline_sales_enabled, created_by)
      VALUES (${A.tenantId}::uuid, ${A.companyId}::uuid, true, 'teste:juncao-o6')`));
    shiftId = (await shifts.open(shiftCtx(), { terminalId: terminal, initialAmountCents: 10_000, operator: 'Operadora O6 SINTETICO' }, key('abrir'))).shift.id;
    deviceId = randomUUID();
    await sync.registerDevice(saleCtx(), { deviceId, terminalId: terminal });
  }, 180_000);

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        // As vendas faturadas apontam a OS (FK da E4): perdem a ligação antes de a OS sair (só nesta limpeza).
        await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.sales_documents NO FORCE ROW LEVEL SECURITY');
        await admin.query("UPDATE public.sales_documents SET origin = 'manual', service_order_id = NULL WHERE tenant_id::text = $1 AND service_order_id IS NOT NULL", [tenantId]);
        await admin.query('ALTER TABLE public.sales_documents FORCE ROW LEVEL SECURITY');
        await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
        const tables = ['purchase_return_lines', 'purchase_returns', 'pos_offline_sales', 'pos_devices', 'purchase_cost_alerts', 'purchase_receipt_divergences', 'purchase_receipt_lines',
          'purchase_receipts', 'service_order_part_movements', 'service_order_labor_entries', 'service_order_events', 'service_order_requests', 'service_order_acceptances',
          'service_order_attachments', 'service_order_checklist_answers', 'service_order_items', 'service_orders', 'service_order_sequences', 'service_order_settings'];
        for (const table of tables) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
          await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        await admin.query('ALTER TABLE public.catalog_items DISABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('UPDATE public.catalog_items SET last_purchase_cost_cents = NULL, last_purchase_at = NULL, last_purchase_receipt_id = NULL WHERE tenant_id::text = $1', [tenantId]);
        await admin.query('ALTER TABLE public.catalog_items ENABLE TRIGGER trg_catalog_items_last_purchase_guard');
        await admin.query('ALTER TABLE public.accounting_events DISABLE TRIGGER USER');
        await admin.query('DELETE FROM public.accounting_events WHERE tenant_id::text = $1', [tenantId]);
        await admin.query('ALTER TABLE public.accounting_events ENABLE TRIGGER USER');
        for (const table of ['purchase_sequences', 'purchase_approval_rules']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      // A venda faturada (E4) tem a ligação venda × parcela da F3: sai antes das vendas e do razão financeiro. Sem engolir erro:
      // limpeza que falha deixa conta 'compra' para trás e faz o down da 000800 recusar nos ciclos de outros arquivos.
      for (const table of ['sales_receivable_links', 'fin_transfers']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId]);
      expect(await admin.query("SELECT count(*)::int AS n FROM public.fin_documents WHERE tenant_id::text = $1", [tenantId]).then((result) => result.rows[0])).toEqual({ n: 0 });
      for (const table of ['parties', 'company_memberships']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id::text = $1`, [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 180_000);

  it('C5 × H1: o recebimento gera inventory.receipt.posted; a devolução gera inventory.purchase_return.posted que aponta o evento da entrada, com o abatimento na conta compra', async () => {
    const received = await confirmedReceipt();
    const entryMovement = received.lines[0]!.stockMovementId!;
    const [receiptEvent] = await eventsOf(entryMovement);
    expect(receiptEvent).toMatchObject({ type: 'inventory.receipt.posted' });
    const result = await returns.confirm(purchaseCtx(), await returnBody(received.id, received.lines[0]!.id));
    expect(result.purchaseReturn).toMatchObject({ status: 'confirmada', valueCents: (RETURN_MILLI / 1000) * UNIT_COST_CENTS, financeOutcome: 'abatimento',
      payableDocumentId: received.payableDocumentId });
    const [returned] = await movementsOf('purchase_return', result.purchaseReturn.id);
    expect(returned).toMatchObject({ kind: 'purchase_return', qty: milliText(-RETURN_MILLI) });
    const events = await eventsOf(returned!.id);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'inventory.purchase_return.posted', refs: { returnOf: receiptEvent!.id, costDifferenceCents: 0, movementIds: [returned!.id] } });
    // A entrada continua em UM evento só (a devolução não reabre o evento da entrada).
    expect(await eventsOf(entryMovement)).toHaveLength(1);
  });

  it('E4 × E3 × H1: a peça sai uma vez (inventory.service_order.consumed); faturar a OS cria a venda de origem ordem_servico sem movimento nem evento de estoque novo', async () => {
    const order = await concludedOrder();
    const consumed = await movementsOf('ordem_servico', order.id);
    expect(consumed.map((movement) => [movement.kind, movement.qty])).toEqual([['service_order_consume', milliText(-OS_MILLI)]]);
    expect((await eventsOf(consumed[0]!.id)).map((event) => event.type)).toEqual(['inventory.service_order.consumed']);
    const movementsBefore = (await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]))[0]!.n;
    const eventsBefore = await inventoryEventCount();
    const preview = await billing.preview(osCtx('financeiro-o6'), order.id);
    const billed = await billing.bill(osCtx('financeiro-o6'), order.id, { previewHash: preview.previewHash, idempotencyKey: key('faturar') });
    expect(billed).toMatchObject({ replayed: false, order: { status: 'faturada' }, sale: { totalCents: 15_000 } });
    expect(await rows('SELECT origin, service_order_id::text AS os, status FROM public.sales_documents WHERE id = $1::uuid', [billed.sale.id]))
      .toEqual([{ origin: 'ordem_servico', os: order.id, status: 'confirmada' }]);
    expect((await receivables.statusForSale(A, billed.sale.id)).map((status) => [status.amountCents, status.status])).toEqual([[15_000, 'aberta']]);
    expect((await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]))[0]!.n)
      .toBe(movementsBefore);
    expect(await inventoryEventCount()).toBe(eventsBefore);
  });

  it('D6 × H1: a venda offline aceita baixa o estoque com inventory.cogs.posted; reenviada pela fila não grava outro movimento nem outro evento', async () => {
    const input = offlineSale();
    const first = await sync.submit(saleCtx(), deviceId, input);
    expect(first).toMatchObject({ state: 'aceita', replayed: false });
    const [sold] = await rows<{ id: string; sold_at: string | null }>('SELECT id::text AS id, sold_at::text AS sold_at FROM public.pos_sales WHERE id = $1::uuid', [first.saleId]);
    expect(sold!.sold_at).not.toBeNull();
    const movements = await rows<{ id: string; kind: string; qty: string }>(
      "SELECT id::text AS id, movement_type AS kind, quantity::text AS qty FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3 AND movement_type = 'pos_sale'",
      [A.tenantId, A.companyId, first.saleId]);
    expect(movements.map((movement) => [movement.kind, movement.qty])).toEqual([['pos_sale', milliText(-SALE_MILLI)]]);
    expect((await eventsOf(movements[0]!.id)).map((event) => event.type)).toEqual(['inventory.cogs.posted']);
    const eventsBefore = await inventoryEventCount();
    const again = await sync.submit(saleCtx(), deviceId, input);
    expect(again).toMatchObject({ state: 'aceita', replayed: true, saleId: first.saleId });
    expect(await rows('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3', [A.tenantId, A.companyId, first.saleId]))
      .toEqual([{ n: 1 }]);
    expect(await inventoryEventCount()).toBe(eventsBefore);
  });

  it(`${ROUNDS} rodadas ao mesmo tempo no mesmo produto e depósito (devolução ∥ venda offline ∥ OS em execução ∥ faturar outra OS): sem impasse, cada movimento em um evento, três saldos iguais`, async () => {
    const failures: string[] = [];
    const done = { devolver: 0, vender_offline: 0, executar: 0, faturar: 0 };
    for (let round = 0; round < ROUNDS; round += 1) {
      // Preparado FORA da corrida: o recebimento confirmado, a prévia da devolução, uma OS aberta e outra concluída com a prévia.
      const received = await confirmedReceipt();
      const body = await returnBody(received.id, received.lines[0]!.id);
      const toRun = await openOrder();
      const toBill = await concludedOrder();
      const billPreview = await billing.preview(osCtx('financeiro-o6'), toBill.id);
      const outcomes = await Promise.all([
        settle('devolver', async () => { await jitter(); await returns.confirm(purchaseCtx(), body); }),
        settle('vender_offline', async () => {
          await jitter();
          const result = await sync.submit(saleCtx(), deviceId, offlineSale());
          if (result.state !== 'aceita') throw Object.assign(new Error(`venda offline ${result.state}: ${JSON.stringify(result.reason ?? result.conflicts)}`), { code: 'JUNCAO_O6_OFFLINE' });
        }),
        settle('executar', async () => { await jitter(); await orders.orders.transition(osCtx(), toRun.id, 'em_execucao'); }),
        settle('faturar', async () => {
          await jitter();
          await billing.bill(osCtx('financeiro-o6'), toBill.id, { previewHash: billPreview.previewHash, idempotencyKey: key('faturar') });
        }),
      ]);
      for (const outcome of outcomes) {
        const deadlock = (outcome.pg && DEADLOCK_CODES.has(outcome.pg)) || /CONCURRENT_UPDATE$/u.test(outcome.code ?? '') || /deadlock/iu.test(outcome.message ?? '');
        if (deadlock) failures.push(`rodada ${round}: IMPASSE ${JSON.stringify(outcome)}`);
        else if (!outcome.ok) failures.push(`rodada ${round}: recusa inesperada ${JSON.stringify(outcome)}`);
        else done[outcome.op as keyof typeof done] += 1;
      }
      // Conclui a OS da rodada (consome a reserva) para a próxima começar com a peça livre.
      await orders.orders.transition(osCtx(), toRun.id, 'aguardando_aceite');
      await orders.orders.transition(osCtx(), toRun.id, 'concluida');
    }
    expect(failures, `impasses ou recusas na corrida:\n${failures.join('\n')}`).toEqual([]);
    expect(done).toEqual({ devolver: ROUNDS, vender_offline: ROUNDS, executar: ROUNDS, faturar: ROUNDS });

    // H1: cada movimento do razão da empresa em EXATAMENTE um evento do estoque (nem zero, nem dois).
    const coverage = await rows<{ kind: string; events: number; n: number }>(`SELECT m.movement_type AS kind,
        (SELECT count(*)::int FROM public.accounting_events AS e WHERE e.tenant_id = m.tenant_id AND e.company_id = m.company_id AND e.source_domain = 'inventory'
           AND e.payload -> 'refs' -> 'movementIds' ? m.id::text) AS events, 1 AS n
      FROM public.inventory_stock_movements AS m WHERE m.tenant_id = $1 AND m.company_id = $2`, [A.tenantId, A.companyId]);
    expect(coverage.filter((row) => row.events !== 1)).toEqual([]);
    const byKind = coverage.reduce<Record<string, number>>((acc, row) => ({ ...acc, [row.kind]: (acc[row.kind] ?? 0) + 1 }), {});
    // 1 abertura; recebimentos: 1 (item 1) + ROUNDS; devoluções: 1 + ROUNDS; consumo da OS: 1 (item 2) + ROUNDS (faturadas) + ROUNDS (executadas e concluídas);
    // vendas offline: 1 (item 3) + ROUNDS.
    expect(byKind).toEqual({ entry: 1, purchase_receipt: 1 + ROUNDS, purchase_return: 1 + ROUNDS, service_order_consume: 1 + 2 * ROUNDS, pos_sale: 1 + ROUNDS });

    // Estoque: empresa = Σ razão = Σ depósitos; nada negativo; nenhuma reserva presa; conferência limpa.
    const finalMilli = INITIAL_MILLI + (1 + ROUNDS) * (RECEIPT_MILLI - RETURN_MILLI - SALE_MILLI) - (1 + 2 * ROUNDS) * OS_MILLI;
    const [stock] = await rows<{ company: string; ledger: string; locations: string; reserved: string; negative: number }>(
      `SELECT (SELECT stock::text FROM public.inventory_item_stock WHERE product_id = $1) AS company,
              (SELECT sum(quantity)::numeric(15,3)::text FROM public.inventory_stock_movements WHERE product_id = $1) AS ledger,
              (SELECT sum(on_hand)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS locations,
              (SELECT sum(reserved)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS reserved,
              (SELECT count(*)::int FROM public.inventory_stock_movements WHERE product_id = $1 AND resulting_stock < 0) AS negative`, [ids.piece]);
    expect(stock).toEqual({ company: milliText(finalMilli), ledger: milliText(finalMilli), locations: milliText(finalMilli), reserved: '0.000', negative: 0 });
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    // Uma venda de origem ordem_servico por OS faturada (1 do item 2 + ROUNDS), nenhuma baixa de estoque pela venda.
    expect(await rows("SELECT count(*)::int AS n FROM public.sales_documents WHERE tenant_id::text = $1 AND company_id::text = $2 AND origin = 'ordem_servico'", [A.tenantId, A.companyId]))
      .toEqual([{ n: 1 + ROUNDS }]);
  }, 600_000);

  it('nenhuma transação deste arquivo ficou aberta no servidor', async () => {
    // FIX-O20C (T-O19-04): só processo com usuário (o autovacuum também segura trava no banco). `usesysid`, e não
    // `backend_type`, que fica NULL para sessão de outro login e esconderia a sessão presa (prova em evidencias/F05/FIX-O19D).
    const result = await admin.query(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(result.rows[0]).toEqual({ n: 0 });
  });
});
