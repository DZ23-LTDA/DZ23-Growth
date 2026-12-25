import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { postgresPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseReceiptError } from '../api/src/purchases/receipts/receipt.errors.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { validEnv } from './helpers/env.js';
import { runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { undoLaterF5Migrations } from './helpers/f5-downs-posteriores.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { BUYER_APPROVER, OWN_ONLY_BUYER, accessWith } from './helpers/purchase-fixtures.js';

import type { FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseOrder, PurchaseOrderInput, PurchaseScope } from '../api/src/purchases/purchases.types.js';
import type { ReceiptLineInput } from '../api/src/purchases/receipts/receipt.types.js';

/*
 * F5-C2 no Postgres real (banco descartável dz23_f5_c2; migrações até a 20261213000500), como dz23_app, com DUAS conexões:
 *   - entrada no estoque NA MESMA transação do recebimento, custo rateado exato (bigint ↔ centavos, numeric(15,3) ↔
 *     milésimos), custo médio conferido com números; pedido aprovado → parcialmente_recebido → recebido;
 *   - lote criado/reaproveitado pelo newLot (T2 do razão), validade obrigatória;
 *   - idempotência: mesma chave em duas conexões → um movimento; mesma chave com outro corpo → 409;
 *   - confirmação × cancelamento simultâneos → um vence; dois recebimentos do mesmo pedido em ordem inversa das linhas, em
 *     N rodadas → sem impasse e nunca acima do pedido (recebimento T1, pedido T6);
 *   - gatilhos e privilégios: confirmado não volta; o movimento da linha confere com a quantidade e o custo; divergência
 *     registrada não some; a empresa B não lê nem grava recebimento da A;
 *   - conferência do estoque sem divergência depois dos recebimentos; ciclo up → down → up numa transação desfeita.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const readSql = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = readSql(new URL('20261213000500_f5_recebimentos.sql', scriptsDir));
const downSql = readSql(new URL('down/20261213000500_f5_recebimentos.sql', scriptsDir));

const RECEIPT_TABLES = ['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'] as const;
const PURCHASE_TABLES = ['purchase_order_events', 'purchase_order_lines', 'purchase_orders', 'purchase_quotation_proposals', 'purchase_quotation_suppliers',
  'purchase_quotation_items', 'purchase_quotations', 'purchase_approval_rules', 'purchase_sequences'] as const;
const STOCKKEEPER = accessWith(['view', 'create', 'edit']);
const auditRequest = { id: 'req-f5-c2', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;

type PgFailure = { code?: string; hint?: string; message?: string; cause?: PgFailure };
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; hint?: string; message?: string } | 'ok'> {
  try {
    await promise;
    return 'ok';
  } catch (error) {
    let current = error as PgFailure | undefined;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (typeof current.code === 'string' && /^[0-9A-Z]{5}$/u.test(current.code)) {
        return { code: current.code, ...(current.hint ? { hint: current.hint } : {}), ...(current.message ? { message: current.message } : {}) };
      }
      current = current.cause;
    }
    throw error;
  }
}

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof PurchaseReceiptError || error instanceof PurchaseError) return error.code;
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

describeWithDatabase('F5-C2: recebimento de compra no PostgreSQL (duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let second: DatabaseService;
  let auditService: AuditTrailService;
  let tenantId = '';
  let A: PurchaseScope;
  let B: PurchaseScope;
  const ids = { supplierA: randomUUID(), supplierB: randomUUID(), unitA: '', productP: '', productQ: '', productCx: '', productLot: '', productB: '', locationA: '', locationB: '' };
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2027-03-10' });
  const now = () => new Date('2027-03-10T12:00:00.000Z');

  const config = () => ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' }));
  const receiptsOn = (db: DatabaseService) => new PurchaseReceiptService({ backend: postgresReceiptBackend(db, ledger), now });
  const ordersOn = (db: DatabaseService) => new PurchaseOrderService({ backend: postgresPurchaseBackend(db), now });
  const ctx = (scope: PurchaseScope, actorId: string, access: EffectiveAccess = BUYER_APPROVER, businessUnitIds: string[] = []): PurchaseActorContext => ({
    scope, actorId, access, businessUnitIds,
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const key = (label: string) => `${label}-${randomUUID()}`;
  const keeper = () => ctx(A, 'estoquista-c2', STOCKKEEPER);

  async function approvedOrder(input: PurchaseOrderInput, scope: PurchaseScope = A): Promise<PurchaseOrder> {
    const orders = ordersOn(database);
    const creator = ctx(scope, 'comprador-c2');
    const { order } = await orders.create(creator, input, key('pedido'));
    await orders.submit(creator, order.id);
    const approver = ctx(scope, 'aprovador-c2');
    const { previewHash } = await orders.preview(approver, order.id);
    return (await orders.approve(approver, order.id, { previewHash, idempotencyKey: key('aprova') })).order;
  }

  function lineFrom(orderLine: PurchaseOrder['lines'][number], qtyMilli: number, over: Partial<ReceiptLineInput> = {}): ReceiptLineInput {
    return { orderLineId: orderLine.id, productId: orderLine.productId, qtyMilli, purchaseUnit: orderLine.purchaseUnit, conversionFactor4: orderLine.conversionFactor4,
      unitPriceCents: orderLine.unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0, ...over };
  }

  /** Inicia, confere e devolve o hash da prévia (pronto para confirmar). */
  async function conferred(order: PurchaseOrder, lines: ReceiptLineInput[], db = database) {
    const service = receiptsOn(db);
    const { receipt } = await service.start(keeper(), { purchaseOrderId: order.id, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('rec'));
    await service.setLines(keeper(), receipt.id, lines, 1);
    const preview = await service.preview(keeper(), receipt.id);
    return { id: receipt.id, previewHash: preview.previewHash, preview };
  }

  async function stockIn(productId: string, qtyMilli: number, valueCents: number): Promise<void> {
    const request: StockMovementRequest = { kind: 'purchase_receipt', productId, locationId: ids.locationA, lotId: null, qtyMilli, valueCents,
      origin: { kind: 'teste', id: key('saldo') }, effectKey: key('saldo'), reason: 'Saldo inicial SINTETICO' };
    await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.post(tx, A, 'teste', [request]));
  }

  async function sql<T extends Record<string, unknown>>(scope: PurchaseScope, text: string, values: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, scope);
    return (await admin.query<T>(text, values)).rows;
  }

  /** Transação do app com o escopo dado, desfeita no fim. */
  async function asApp<T>(scope: PurchaseScope, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [scope.tenantId, scope.companyId]);
      return await work();
    } finally {
      await app.query('ROLLBACK');
    }
  }

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(config());
    second = new DatabaseService(config());
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    const created = await createTenantWithCompanies(admin, 'c2-recebimentos', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [PurchaseScope, PurchaseScope];
    ids.unitA = await createBusinessUnit(admin, A, 'LOJA1');
    const party = (id: string, scope: PurchaseScope, name: string) => admin.query(
      "INSERT INTO parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by) VALUES ($1, $2, $3, 'pj', ARRAY['supplier']::text[], $4, 'f5-c2', 'f5-c2', 'f5-c2')",
      [id, scope.tenantId, scope.companyId, name]);
    await party(ids.supplierA, A, 'Fornecedor A SINTETICO');
    await party(ids.supplierB, B, 'Fornecedor B SINTETICO');
    ids.productP = await createCatalogProduct(admin, A, { name: 'Parafuso' });
    ids.productQ = await createCatalogProduct(admin, A, { name: 'Porca' });
    ids.productCx = await createCatalogProduct(admin, A, { name: 'Arruela em caixa' });
    ids.productLot = await createCatalogProduct(admin, A, { name: 'Leite', tracksLots: true, tracksExpiry: true });
    ids.productB = await createCatalogProduct(admin, B, { name: 'Parafuso da B' });
    ids.locationA = (await database.withTenantScope(A, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, A, 'teste', null))).id;
    ids.locationB = (await database.withTenantScope(B, (tx: DatabaseTransaction) => ledger.resolveDefaultSalesLocation(tx, B, 'teste', null))).id;
  }, 60_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        for (const table of ['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts', 'purchase_order_events', 'purchase_order_lines', 'purchase_orders']) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        }
        for (const table of [...RECEIPT_TABLES, ...PURCHASE_TABLES]) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [tenantId]);
        for (const table of ['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts', 'purchase_order_events', 'purchase_order_lines', 'purchase_orders']) {
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.companies WHERE tenant_id = $1', [tenantId]);
      await admin.query('DELETE FROM public.tenants WHERE id::text = $1', [tenantId]);
    }
    await database?.shutdown().catch(() => undefined);
    await second?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  }, 120_000);

  it('o app roda como dz23_app e o migrador como dz23_migrator', async () => {
    expect((await app.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_app' }]);
    expect((await admin.query('SELECT current_user')).rows).toEqual([{ current_user: 'dz23_migrator' }]);
  });

  it('recebimento total: a entrada entra na mesma transação com o custo rateado e o custo médio confere (10 a R$ 10,00 + 10 a R$ 12,00 com frete R$ 10,00 → R$ 11,50)', async () => {
    await stockIn(ids.productP, 10_000, 10_000);
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, freightCents: 1000, lines: [{ productId: ids.productP, qtyMilli: 10_000, unitPriceCents: 1200 }] });
    const { id, previewHash, preview } = await conferred(order, [lineFrom(order.lines[0]!, 10_000)]);
    expect(preview.stockEffects[0]).toMatchObject({ qtyMilli: 10_000, valueCents: 13_000, estimatedAverageCost: '11.5000' });
    const result = await receiptsOn(database).confirm(keeper(), id, { previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] });
    expect(result).toMatchObject({ orderStatus: 'recebido', movements: [{ qtyMilli: 10_000, valueCents: 13_000, companyQtyMilli: 20_000, companyValueCents: 23_000, averageUnitCost: '11.5000' }] });
    expect(await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.productP])).toEqual([{ stock: '20.000', value: '23000' }]);
    const movement = await sql<{ id: string; quantity: string; value: string; kind: string; origin: string; effect: string }>(A,
      `SELECT id::text AS id, quantity::text AS quantity, value_cents::text AS value, movement_type AS kind, origin_kind AS origin, effect_key AS effect
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_id = $3`, [A.tenantId, A.companyId, id]);
    expect(movement).toEqual([expect.objectContaining({ quantity: '10.000', value: '13000', kind: 'purchase_receipt', origin: 'purchase_receipt' })]);
    const line = await sql<{ movement: string; cost: string; stock: string }>(A, 'SELECT stock_movement_id::text AS movement, cost_cents::text AS cost, stock_qty::text AS stock FROM public.purchase_receipt_lines WHERE receipt_id = $1', [id]);
    expect(line).toEqual([{ movement: movement[0]!.id, cost: '13000', stock: '10.000' }]);
    expect(movement[0]!.effect).toBe(`purchase-receipt:${id}:${result.receipt.lines[0]!.id}`);
    expect(await sql(A, 'SELECT o.status, l.received_qty::text AS received FROM public.purchase_orders AS o JOIN public.purchase_order_lines AS l ON l.order_id = o.id WHERE o.id = $1', [order.id]))
      .toEqual([{ status: 'recebido', received: '10.000' }]);
    expect(await sql(A, "SELECT kind, from_status, to_status FROM public.purchase_order_events WHERE order_id = $1 AND kind = 'recebimento'", [order.id]))
      .toEqual([{ kind: 'recebimento', from_status: 'aprovado', to_status: 'recebido' }]);
    expect(await sql(A, "SELECT action FROM public.audit_trail WHERE tenant_id = $1 AND record_id = $2 AND action = 'purchases.receipt.confirm'", [tenantId, id]))
      .toHaveLength(1);
  });

  it('parcial e depois o restante (CX com 12): 1 CX → 12,000 UN; o pedido passa por parcialmente_recebido até recebido', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA,
      lines: [{ productId: ids.productCx, qtyMilli: 2_000, purchaseUnit: 'CX', conversionFactor4: 120_000, unitPriceCents: 6000 }] });
    const first = await conferred(order, [lineFrom(order.lines[0]!, 1_000)]);
    expect((await receiptsOn(database).confirm(keeper(), first.id, { previewHash: first.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] })).orderStatus)
      .toBe('parcialmente_recebido');
    expect(await sql(A, 'SELECT received_qty::text AS received FROM public.purchase_order_lines WHERE order_id = $1', [order.id])).toEqual([{ received: '1.000' }]);
    const rest = await conferred(order, [lineFrom(order.lines[0]!, 1_000)]);
    expect((await receiptsOn(database).confirm(keeper(), rest.id, { previewHash: rest.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] })).orderStatus).toBe('recebido');
    expect(await sql(A, 'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, ids.productCx])).toEqual([{ stock: '24.000', value: '12000' }]);
  });

  it('lote: o recebimento cria o lote pelo newLot e o seguinte reaproveita; validade obrigatória', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productLot, qtyMilli: 10_000, unitPriceCents: 500 }] });
    const service = receiptsOn(database);
    const { receipt } = await service.start(keeper(), { purchaseOrderId: order.id, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('rec'));
    expect(await codeOf(service.setLines(keeper(), receipt.id, [lineFrom(order.lines[0]!, 1_000)], 1))).toBe('PURCHASE_RECEIPT_LOT_REQUIRED');
    expect(await codeOf(service.setLines(keeper(), receipt.id, [lineFrom(order.lines[0]!, 1_000, { lot: { code: 'L-C2' } })], 1))).toBe('PURCHASE_RECEIPT_LOT_EXPIRY_REQUIRED');
    const lots: Array<string | null> = [];
    for (const qty of [4_000, 6_000]) {
      const step = await conferred(order, [lineFrom(order.lines[0]!, qty, { lot: { code: 'L-C2', expiresOn: '2027-12-31' } })]);
      lots.push((await service.confirm(keeper(), step.id, { previewHash: step.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] })).movements[0]!.lotId);
    }
    expect(lots[0]).toEqual(expect.any(String));
    expect(lots[1]).toBe(lots[0]);
    expect(await sql(A, 'SELECT code, expires_on::text AS expires, supplier_party_id::text AS supplier FROM public.inventory_lots WHERE id = $1', [lots[0]]))
      .toEqual([{ code: 'L-C2', expires: '2027-12-31', supplier: ids.supplierA }]);
    expect(await sql(A, 'SELECT on_hand::text AS on_hand FROM public.inventory_location_balances WHERE lot_id = $1', [lots[0]])).toEqual([{ on_hand: '10.000' }]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_receipt_lines WHERE lot_id = $1', [lots[0]])).toEqual([{ n: 2 }]);
  });

  it('a mesma chave em duas conexões ao mesmo tempo: um movimento (uma grava, a outra repete); outra chave → 409', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 3_000, unitPriceCents: 700 }] });
    const { id, previewHash } = await conferred(order, [lineFrom(order.lines[0]!, 3_000)]);
    const input = { previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] };
    const [one, two] = await Promise.all([receiptsOn(database).confirm(keeper(), id, input), receiptsOn(second).confirm(keeper(), id, input)]);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_id = $1', [id])).toEqual([{ n: 1 }]);
    expect(await codeOf(receiptsOn(second).confirm(keeper(), id, { ...input, idempotencyKey: key('outra') }))).toBe('PURCHASE_RECEIPT_STATUS_INVALID');
    expect(await codeOf(receiptsOn(second).confirm(keeper(), id, { ...input, previewHash: 'b'.repeat(64) }))).toBe('PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT');
  });

  it('início com a mesma chave em duas conexões: um recebimento; a mesma chave com outro corpo → 409', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const startKey = key('rec');
    const body = { purchaseOrderId: order.id, supplierPartyId: ids.supplierA, locationId: ids.locationA };
    const [one, two] = await Promise.all([receiptsOn(database).start(keeper(), body, startKey), receiptsOn(second).start(keeper(), body, startKey)]);
    expect(one.receipt.id).toBe(two.receipt.id);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(await codeOf(receiptsOn(database).start(keeper(), { ...body, purchaseOrderId: null }, startKey))).toBe('PURCHASE_RECEIPT_IDEMPOTENCY_CONFLICT');
  });

  it('confirmação e cancelamento simultâneos: um vence (nunca os dois)', async () => {
    for (let round = 0; round < 4; round += 1) {
      const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 1_000, unitPriceCents: 100 }] });
      const { id, previewHash } = await conferred(order, [lineFrom(order.lines[0]!, 1_000)]);
      const results = await Promise.allSettled([
        receiptsOn(database).confirm(keeper(), id, { previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] }),
        receiptsOn(second).cancel(ctx(A, 'comprador-c2'), id, 'Cancelamento concorrente SINTETICO'),
      ]);
      expect(results.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
      const loser = results.find((item) => item.status === 'rejected') as PromiseRejectedResult;
      expect(loser.reason).toMatchObject({ code: 'PURCHASE_RECEIPT_STATUS_INVALID' });
      const [row] = await sql<{ status: string }>(A, 'SELECT status FROM public.purchase_receipts WHERE id = $1', [id]);
      const movements = await sql<{ n: number }>(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_id = $1', [id]);
      expect(movements[0]!.n).toBe(row!.status === 'confirmado' ? 1 : 0);
    }
  });

  it('dois recebimentos do mesmo pedido ao mesmo tempo, com os produtos em ordem inversa (8 rodadas): sem impasse e nunca acima do pedido', async () => {
    for (let round = 0; round < 8; round += 1) {
      const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [
        { productId: ids.productP, qtyMilli: 10_000, unitPriceCents: 100 }, { productId: ids.productQ, qtyMilli: 10_000, unitPriceCents: 100 }] });
      const a = await conferred(order, [lineFrom(order.lines[0]!, 6_000), lineFrom(order.lines[1]!, 6_000)]);
      const b = await conferred(order, [lineFrom(order.lines[1]!, 6_000), lineFrom(order.lines[0]!, 6_000)], second);
      const results = await Promise.allSettled([
        receiptsOn(database).confirm(keeper(), a.id, { previewHash: a.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] }),
        receiptsOn(second).confirm(keeper(), b.id, { previewHash: b.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] }),
      ]);
      expect(results.map((item) => item.status).sort(), `rodada ${round}`).toEqual(['fulfilled', 'rejected']);
      expect((results.find((item) => item.status === 'rejected') as PromiseRejectedResult).reason, `rodada ${round}`).toMatchObject({ code: 'PURCHASE_RECEIPT_ORDER_CHANGED' });
      expect(await sql(A, 'SELECT received_qty::text AS received FROM public.purchase_order_lines WHERE order_id = $1 ORDER BY line_no', [order.id]))
        .toEqual([{ received: '6.000' }, { received: '6.000' }]);
      expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_id = ANY($1::text[])', [[a.id, b.id]])).toEqual([{ n: 2 }]);
    }
  });

  it('cruzamento FORÇADO (junção O3): uma transação segura o pedido (T6) enquanto os dois recebimentos tentam; os dois ficam esperando a trava, e ao soltar um vence e o outro 409 PURCHASE_RECEIPT_ORDER_CHANGED', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [
      { productId: ids.productP, qtyMilli: 10_000, unitPriceCents: 100 }, { productId: ids.productQ, qtyMilli: 10_000, unitPriceCents: 100 }] });
    const a = await conferred(order, [lineFrom(order.lines[0]!, 6_000), lineFrom(order.lines[1]!, 6_000)]);
    const b = await conferred(order, [lineFrom(order.lines[1]!, 6_000), lineFrom(order.lines[0]!, 6_000)], second);
    // pg_locks (legível por qualquer papel; o pg_stat_activity esconde a espera e o estado das sessões de OUTRO papel): sessões
    // deste banco com trava pedida e ainda não concedida (espera de linha aparece como trava de transação, sem banco).
    const waiting = async () => Number((await admin.query<{ n: string }>(
      `SELECT count(DISTINCT l.pid) AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
        WHERE a.datname = current_database() AND NOT l.granted AND l.pid <> pg_backend_pid()`,
    )).rows[0]!.n);
    // A trava que segura: o pedido de compra FOR UPDATE (T6), numa transação do migrador que fica aberta enquanto os dois tentam.
    await admin.query('BEGIN');
    let settled: PromiseSettledResult<unknown>[];
    try {
      await adminCompanyScope(admin, A, true);
      await admin.query('SELECT id FROM public.purchase_orders WHERE tenant_id = $1 AND company_id = $2 AND id = $3 FOR UPDATE', [A.tenantId, A.companyId, order.id]);
      const racing = Promise.allSettled([
        receiptsOn(database).confirm(keeper(), a.id, { previewHash: a.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] }),
        receiptsOn(second).confirm(keeper(), b.id, { previewHash: b.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: [] }),
      ]);
      // Determinístico: só solta quando os DOIS recebimentos estão parados esperando trava (o cruzamento aconteceu).
      const started = Date.now();
      while ((await waiting()) < 2) {
        if (Date.now() - started > 15_000) throw new Error('os dois recebimentos não chegaram a esperar a trava em 15 s');
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(await waiting()).toBeGreaterThanOrEqual(2);
      await admin.query('ROLLBACK');
      settled = await racing;
    } catch (error) {
      await admin.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect(settled.map((item) => item.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((settled.find((item) => item.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'PURCHASE_RECEIPT_ORDER_CHANGED', statusCode: 409 });
    expect(await sql(A, 'SELECT received_qty::text AS received FROM public.purchase_order_lines WHERE order_id = $1 ORDER BY line_no', [order.id]))
      .toEqual([{ received: '6.000' }, { received: '6.000' }]);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE origin_id = ANY($1::text[])', [[a.id, b.id]])).toEqual([{ n: 2 }]);
    // Nenhuma sessão parada com transação aberta depois da corrida.
    expect(await waiting()).toBe(0);
  });

  it('o banco recusa: confirmado não volta; chave sem privilégio; divergência registrada não some; movimento de outra linha não liga', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const service = receiptsOn(database);
    const approver = ctx(A, 'aprovador-c2');
    const { receipt } = await service.start(approver, { purchaseOrderId: order.id, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('rec'));
    const lines = await service.setLines(approver, receipt.id, [lineFrom(order.lines[0]!, 2_000)], 1);
    const preview = await service.preview(approver, receipt.id);
    const done = await service.confirm(approver, receipt.id, { previewHash: preview.previewHash, idempotencyKey: key('conf'), acceptedDivergenceIds: preview.pendingDivergenceIds });
    expect(done.receipt.divergences).toEqual([expect.objectContaining({ kind: 'quantidade_a_mais', acceptedBy: 'aprovador-c2' })]);
    expect(await asApp(A, () => refusal(app.query("UPDATE public.purchase_receipts SET status = 'em_conferencia', version = version + 1 WHERE id = $1", [receipt.id]))))
      .toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RECEIPT_CLOSED' });
    expect(await asApp(A, () => refusal(app.query('UPDATE public.purchase_receipts SET supplier_party_id = supplier_party_id WHERE id = $1', [receipt.id]))))
      .toMatchObject({ code: '42501' });
    expect(await asApp(A, () => refusal(app.query('DELETE FROM public.purchase_receipt_divergences WHERE receipt_id = $1', [receipt.id]))))
      .toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RECEIPT_CLOSED' });
    expect(await asApp(A, () => refusal(app.query('DELETE FROM public.purchase_receipts WHERE id = $1', [receipt.id])))).toMatchObject({ code: '42501' });
    // Outro recebimento em conferência: ligar à linha o movimento de OUTRO recebimento é recusado pelo banco.
    const order2 = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const other = await conferred(order2, [lineFrom(order2.lines[0]!, 1_000)]);
    const otherLine = await sql<{ id: string }>(A, 'SELECT id::text AS id FROM public.purchase_receipt_lines WHERE receipt_id = $1', [other.id]);
    expect(await asApp(A, () => refusal(app.query('UPDATE public.purchase_receipt_lines SET stock_movement_id = $1, updated_by = $2 WHERE id = $3',
      [done.receipt.lines[0]!.stockMovementId, 'teste', otherLine[0]!.id])))).toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RECEIPT_MOVEMENT_MISMATCH' });
    expect(lines.lines).toHaveLength(1);
  });

  it('isolamento: B não lê nem grava recebimento da A; pedido da B pela A → 404 igual ao inexistente; "só os seus" → 404', async () => {
    const order = await approvedOrder({ supplierPartyId: ids.supplierA, locationId: ids.locationA, lines: [{ productId: ids.productQ, qtyMilli: 1_000, unitPriceCents: 100 }] });
    const { receipt } = await receiptsOn(database).start(keeper(), { purchaseOrderId: order.id, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('rec'));
    expect(await codeOf(receiptsOn(database).get(ctx(B, 'estoquista-c2', STOCKKEEPER), receipt.id))).toBe('PURCHASE_RECEIPT_NOT_FOUND');
    expect(await codeOf(receiptsOn(database).get(ctx(A, 'outro-c2', OWN_ONLY_BUYER), receipt.id))).toBe('PURCHASE_RECEIPT_NOT_FOUND');
    expect(await asApp(B, async () => (await app.query('SELECT count(*)::int AS n FROM public.purchase_receipts WHERE id = $1', [receipt.id])).rows)).toEqual([{ n: 0 }]);
    expect(await asApp(B, () => refusal(app.query(
      "INSERT INTO public.purchase_receipts (tenant_id, company_id, supplier_party_id, location_id, idempotency_key, request_fingerprint, created_by) VALUES ($1, $2, $3, $4, $5, $6, 'intruso')",
      [A.tenantId, A.companyId, ids.supplierA, ids.locationA, key('intruso'), 'c'.repeat(64)])))).toMatchObject({ code: '42501' });
    const orderB = await approvedOrder({ supplierPartyId: ids.supplierB, locationId: ids.locationB, lines: [{ productId: ids.productB, qtyMilli: 1_000, unitPriceCents: 100 }] }, B);
    expect(await codeOf(receiptsOn(database).start(keeper(), { purchaseOrderId: orderB.id, supplierPartyId: ids.supplierA, locationId: ids.locationA }, key('rec'))))
      .toBe('PURCHASE_ORDER_NOT_FOUND');
  });

  it('FIX-F5-O3 (B1): o banco confere que a unidade do recebimento é a do depósito (unidade trocada ou depósito sem unidade com unidade → recusa)', async () => {
    const unitLocation = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, business_unit_id, code, name, created_by)
      VALUES ($1, $2, $3, $4, 'Depósito da loja SINTETICO', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId, ids.unitA, `UNB1${key('dep').slice(-6).toUpperCase()}`])).rows[0]!.id;
    const insert = (locationId: string, businessUnitId: string | null) => asApp(A, () => refusal(app.query(
      `INSERT INTO public.purchase_receipts (tenant_id, company_id, supplier_party_id, location_id, business_unit_id, idempotency_key, request_fingerprint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'teste-b1')`,
      [A.tenantId, A.companyId, ids.supplierA, locationId, businessUnitId, key('unidade'), 'c'.repeat(64)])));
    // Depósito da empresa (sem unidade) com unidade no recebimento; depósito da loja sem a unidade.
    expect(await insert(ids.locationA, ids.unitA)).toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RECEIPT_UNIT_MISMATCH' });
    expect(await insert(unitLocation, null)).toMatchObject({ code: '23514', hint: 'DZ23_PURCHASE_RECEIPT_UNIT_MISMATCH' });
    // Iguais: grava (a transação do teste é desfeita).
    expect(await insert(unitLocation, ids.unitA)).toBe('ok');
    expect(await insert(ids.locationA, null)).toBe('ok');
  });

  it('depois de tudo, a conferência do estoque (três saldos × razão) acha zero divergência', async () => {
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  });

  it('ciclo up → down → up da migração (numa transação desfeita no fim)', async () => {
    const tables = async () => (await admin.query<{ name: string }>(
      "SELECT c.relname AS name FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'purchase\\_receipt%' ESCAPE '\\' ORDER BY 1",
    )).rows.map((row) => row.name);
    const all = ['purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts'];
    // FIX-CUSTO-2027: a 20261222000870 acrescenta a tabela dos impostos da linha (sai primeiro, pelo down/ dela).
    const withReform = ['purchase_receipt_divergences', 'purchase_receipt_line_reform_taxes', 'purchase_receipt_lines', 'purchase_receipts'];
    expect(await tables()).toEqual(withReform);
    // Junção O3 (guarda do FIX-F5-O2): o psql sem BEGIN roda cada comando na sua transação — o marcador numa, o resto noutra.
    expect(await runDownStatementByStatement(admin, downSql)).toMatchObject({ code: 'P0001', message: 'DZ23_F5_RECEBIMENTOS_DOWN_NOT_IN_TRANSACTION' });
    expect(await tables()).toEqual(withReform);
    await admin.query('BEGIN');
    try {
      expect(await refusal(admin.query(downSql))).toMatchObject({ code: 'P0001', message: expect.stringMatching(/^DZ23_F5_RECEBIMENTOS_DOWN_HAS_ROWS:\d+$/u) });
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      // Junção F5 onda 4 (C3): o down/ da 000700 (FK para o recebimento, coluna e CHECK da linha) roda antes.
      expect(await undoLaterF5Migrations(admin, '000500')).toEqual(['20261222000870_f6_custo_compra_2027.sql', '20261213001900_f5_nota_xml_x_recebimento_em_conferencia.sql', '20261213001600_f5_conta_da_nota_x_recebimento_manual.sql', '20261213001500_f5_nota_x_recebimento_manual.sql', '20261213000900_f5_devolucao_compra.sql', '20261213000800_f5_compra_a_pagar_e_custo.sql', '20261213000700_f5_entrada_por_xml.sql']);
      for (const table of RECEIPT_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of RECEIPT_TABLES) await admin.query(`DELETE FROM public.${table}`);
      for (const table of RECEIPT_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query(downSql);
      expect(await tables()).toEqual([]);
      const functions = await admin.query("SELECT count(*)::int AS total FROM pg_proc WHERE proname IN ('purchase_receipt_guard', 'purchase_receipt_line_guard', 'purchase_receipt_divergence_guard')");
      expect(functions.rows[0].total).toBe(0);
      await admin.query(upSql);
      expect(await tables()).toEqual(all);
      const rls = await admin.query('SELECT count(*)::int AS total FROM pg_class WHERE relname = ANY($1::text[]) AND relrowsecurity AND relforcerowsecurity', [all]);
      expect(rls.rows[0].total).toBe(3);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await tables()).toEqual(withReform);
    expect(await sql(A, 'SELECT count(*)::int AS n FROM public.purchase_receipts WHERE tenant_id = $1', [tenantId])).not.toEqual([{ n: 0 }]);
  });
});
