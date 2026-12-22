import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AuditTrailService, DrizzleAuditTrailRepository } from '../api/src/audit-trail/index.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { createLedgerReceivablesAdapter } from '../api/src/finance/ledger-receivables.adapter.js';
import { provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, findDivergences } from '../api/src/inventory/ledger/index.js';
import { LotService, PostgresLotRepository } from '../api/src/inventory/lots/index.js';
import { InventoryReservationService, PostgresInventoryHoldRepository, postgresReservationExpiryRuntime, runExpiredReservations } from '../api/src/inventory/reservations/index.js';
import { createSalesInventoryWithReservations } from '../api/src/inventory/sales-inventory.wiring.js';
import { InventoryTransferService, postgresTransferBackend } from '../api/src/inventory/transfers/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { PurchaseOrderService } from '../api/src/purchases/orders/order.service.js';
import { postgresPurchaseBackend } from '../api/src/purchases/purchases.backend.js';
import { postgresReceiptBackend } from '../api/src/purchases/receipts/receipt.backend.js';
import { PurchaseReceiptService } from '../api/src/purchases/receipts/receipt.service.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../api/src/sales/sales.service.js';
import { businessToday } from '../shared/src/business-date.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createKitComponent, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { SEM_CONFERENCIA_DA_CONTAGEM } from './helpers/inventory-access.js';
import { BUYER_APPROVER, accessWith } from './helpers/purchase-fixtures.js';
import { RecordingCommissionsPort } from './helpers/sales-test-ports.js';

import type { FastifyRequest } from 'fastify';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { PurchaseActorContext, PurchaseOrder, PurchaseOrderInput } from '../api/src/purchases/purchases.types.js';
import type { ReceiptLineInput } from '../api/src/purchases/receipts/receipt.types.js';
import type { SalesContext } from '../api/src/sales/sales.service.js';
import type { SalesDocument } from '../shared/src/sales.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * Junção da onda 3 da F5 no Postgres real (dz23_app com RLS forçado), com TODAS as migrações aplicadas (até a 000550):
 *
 * 1. Corrida MISTA no MESMO produto e no MESMO depósito (o padrão de venda da empresa), N rodadas, tudo ao mesmo tempo:
 *      - venda de Vendas (F5-B8, adaptador REAL ligado às reservas Postgres da B4 — a mesma fábrica do app.ts);
 *      - venda do PDV antigo (caminho do caixa, D2/B2);
 *      - confirmação de recebimento de compra (F5-C2: recebimento T1 → razão T3–T5 → pedido T6);
 *      - conclusão de transferência para outro depósito (F5-B4, saída e entrada no mesmo `post`);
 *      - reserva manual nova (F5-B4: T2 → T3 COMPARTILHADA → T5, R-F5-13);
 *      - rotina `reservas-expiradas` (F5-B4) expirando a reserva da rodada anterior.
 *    Prova: nenhum impasse (40P01/40001/55P03 nem `*_CONCURRENT_UPDATE`), nenhuma recusa (o saldo é folgado: toda operação
 *    tem de gravar); no fim empresa = Σ razão = Σ depósitos, o reservado do depósito = Σ reservas ativas, bloqueado = Σ
 *    bloqueios, e a conferência (7 fórmulas, `findDivergences`) sem divergência. F5_JUNCAO_O3_ROUNDS validado (inteiro ≥ 3;
 *    padrão 12, o do CI) e MÍNIMOS de operações gravadas exigidos (a corrida reprova se não provou nada).
 * 2. Pedido de venda com "reservar no pedido": criar (porta Postgres da B4) → consumir na venda faturada (dentro do `post`)
 *    → liberar no cancelamento do pedido, pelo código REAL (antes só havia dublê da porta).
 * 3. Auditoria F5-O2 (a): a trilha `inventory.component.rounded_to_zero` sai no PDV antigo e em Vendas, na transação da venda,
 *    mesmo quando nenhum componente físico sai. (b) estorno em outro depósito → 422 também no Postgres.
 * Dados SINTETICOS; limpeza no fim; nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

/** Rodadas da corrida: inteiro ≥ 3 (vazio, zero, negativo ou texto → o arquivo falha com a mensagem; nunca "0 rodadas, verde"). */
function parseO3Rounds(raw: string | undefined, fallback = 12): number {
  if (raw === undefined) return fallback;
  const text = raw.trim();
  const value = Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(value) || value < 3) {
    throw new Error(`F5_JUNCAO_O3_ROUNDS inválido ("${raw}"): use um número inteiro de rodadas, no mínimo 3.`);
  }
  return value;
}

const ROUNDS = parseO3Rounds(process.env.F5_JUNCAO_O3_ROUNDS);
const ACTOR = 'estoquista-o3';
const DEADLOCK_CODES = new Set(['40P01', '40001', '55P03']);
const INITIAL_MILLI = 1_000_000;
const auditRequest = { id: 'req-juncao-o3', ip: '127.0.0.1', headers: {} } as unknown as FastifyRequest;
const STOCKKEEPER = accessWith(['view', 'create', 'edit']);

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

describeWithDatabase('junção F5 onda 3: Vendas × PDV × recebimento × transferência × reserva × expiração (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let auditService: AuditTrailService;
  let pos: PosRepository;
  let transfers: InventoryTransferService<LedgerSqlClient>;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  const clock = { at: new Date('2030-01-01T12:00:00.000Z') };
  const reservations = new InventoryReservationService<LedgerSqlClient>(new PostgresInventoryHoldRepository(), { now: () => clock.at });
  const salesAudits: AuditEvent[] = [];
  // A MESMA fábrica que o app.ts usa (porta real de reservas da B4); a trilha grava pela transação da venda.
  const salesInventory = createSalesInventoryWithReservations({
    audit: async (event, tx, { scope, actorId }) => {
      salesAudits.push(event as AuditEvent);
      await auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), scope, actorKind: 'user', actorId }, tx);
    },
  });
  let tenantId = '';
  let A: EstoqueScope;
  let main = '';
  let back = '';
  let party = '';
  let supplier = '';
  const product = { p: '', kit: '', screw: '', cola: '' };

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope(A, work);
  const posScope = () => ({ ...A, businessUnitIds: [] as string[] });
  const sales = () => new SalesService<DatabaseTransaction>({
    store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
    commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: salesInventory, today: () => '2026-12-13',
  });
  const salesCtx = (): SalesContext => ({ scope: A, actorId: 'vendedor-o3', canApprove: true, audit: async () => undefined, authorize: () => undefined });
  const purchaseCtx = (actorId: string, access = BUYER_APPROVER): PurchaseActorContext => ({
    scope: A, actorId, access, businessUnitIds: [],
    audit: async (event, transaction) => auditService.recordInTransaction(auditRequest, { ...(event as AuditEvent), actorId }, transaction!),
  });
  const orders = () => new PurchaseOrderService({ backend: postgresPurchaseBackend(database), now: () => clock.at });
  const receipts = () => new PurchaseReceiptService({ backend: postgresReceiptBackend(database, ledger), now: () => clock.at });
  const inventoryCtx = () => ({ scope: A, actorId: ACTOR, audit: async () => undefined });

  async function rows<T>(text: string, params: unknown[] = []): Promise<T[]> {
    await adminCompanyScope(admin, A);
    return (await admin.query(text, params)).rows as T[];
  }

  async function approvedOrder(input: PurchaseOrderInput): Promise<PurchaseOrder> {
    const creator = purchaseCtx('comprador-o3');
    const { order } = await orders().create(creator, input, `pedido-o3-${randomUUID()}`);
    await orders().submit(creator, order.id);
    const approver = purchaseCtx('aprovador-o3');
    const { previewHash } = await orders().preview(approver, order.id);
    return (await orders().approve(approver, order.id, { previewHash, idempotencyKey: `aprova-o3-${randomUUID()}` })).order;
  }

  function lineFrom(orderLine: PurchaseOrder['lines'][number], qtyMilli: number): ReceiptLineInput {
    return { orderLineId: orderLine.id, productId: orderLine.productId, qtyMilli, purchaseUnit: orderLine.purchaseUnit, conversionFactor4: orderLine.conversionFactor4,
      unitPriceCents: orderLine.unitPriceCents, discountCents: 0, ipiCents: 0, icmsStCents: 0 };
  }

  /** Recebimento conferido, pronto para confirmar (preparado FORA da corrida). */
  async function conferredReceipt(qtyMilli: number) {
    const order = await approvedOrder({ supplierPartyId: supplier, locationId: main, lines: [{ productId: product.p, qtyMilli, unitPriceCents: 300 }] });
    const keeper = purchaseCtx('estoquista-o3', STOCKKEEPER);
    const { receipt } = await receipts().start(keeper, { purchaseOrderId: order.id, supplierPartyId: supplier, locationId: main }, `rec-o3-${randomUUID()}`);
    await receipts().setLines(keeper, receipt.id, [lineFrom(order.lines[0]!, qtyMilli)], 1);
    const preview = await receipts().preview(keeper, receipt.id);
    return { id: receipt.id, previewHash: preview.previewHash };
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '14', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    auditService = new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), nodeEnv: 'test' });
    pos = new PosRepository(database);
    transfers = new InventoryTransferService<LedgerSqlClient>(postgresTransferBackend(database));
    const created = await createTenantWithCompanies(admin, 'juncao-o3', 1);
    tenantId = created.tenantId;
    A = created.scopes[0]!;
    await database.withTenantScope(A, (tx) => provisionFinanceDefaults(tx, A));
    await admin.query("UPDATE public.fin_bank_accounts SET opening_date = '2026-12-01' WHERE tenant_id = $1 AND company_id = $2", [A.tenantId, A.companyId]);
    party = randomUUID();
    supplier = randomUUID();
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.parties (id, tenant_id, company_id, kind, roles, name, owner_id, created_by, updated_by)
      VALUES ($1, $2, $3, 'pj', ARRAY['customer'], 'Cliente O3 SINTETICO', 'dono', 'dono', 'dono'), ($4, $2, $3, 'pj', ARRAY['supplier'], 'Fornecedor O3 SINTETICO', 'dono', 'dono', 'dono')`,
    [party, A.tenantId, A.companyId, supplier]);
    product.p = await createCatalogProduct(admin, A, { name: 'Caneta da corrida O3', salePrice: '5.00' });
    product.cola = await createCatalogProduct(admin, A, { name: 'Cola do pedido O3', salePrice: '4.00' });
    product.screw = await createCatalogProduct(admin, A, { name: 'Parafuso miúdo O3', salePrice: '0.10' });
    product.kit = randomUUID();
    await admin.query(`INSERT INTO public.catalog_items (id, tenant_id, company_id, type, name, sku, sale_price, owner_id, kit_pricing)
      VALUES ($1, $2, $3, 'kit', 'Kit miúdo O3 SINTETICO', $4, 3.00, 'dono', 'fixo')`, [product.kit, A.tenantId, A.companyId, `KIT-${product.kit}`]);
    // 0,0001 parafuso por kit: 1 kit = 0,0001 → arredonda para 0,000 (nenhum componente físico sai).
    await createKitComponent(admin, A, product.kit, product.screw, '0.0001', 0);
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, null))).id;
    back = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by)
      VALUES ($1, $2, 'FUNDOS-O3', 'Fundos O3 SINTETICO', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    for (const [productId, qtyMilli] of [[product.p, INITIAL_MILLI], [product.cola, 10_000], [product.screw, 10_000]] as const) {
      await inTx((tx) => ledger.post(tx, A, ACTOR, [{
        kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli, valueCents: qtyMilli, origin: { kind: 'teste', id: randomUUID() },
        effectKey: `abertura-o3:${randomUUID()}`, reason: 'Abertura SINTETICO',
      } satisfies StockMovementRequest]));
    }
    await pos.openRegister(posScope(), { operator: 'Operadora O3 SINTETICO', initialAmount: 0, actorId: 'caixa-o3' });
  }, 120_000);

  afterAll(async () => {
    if (tenantId) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        for (const table of ['inventory_transfer_items', 'inventory_transfers', 'inventory_lot_expiry_alerts', 'purchase_receipt_divergences', 'purchase_receipt_lines', 'purchase_receipts',
          'purchase_order_events', 'purchase_order_lines', 'purchase_orders']) {
          await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
          await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [A.tenantId, A.companyId]);
          await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        }
        for (const table of ['purchase_sequences', 'purchase_approval_rules']) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1`, [A.tenantId]);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      await admin.query('DELETE FROM public.sales_receivable_links WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId]);
      await admin.query('DELETE FROM public.parties WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
    }
    await database?.shutdown().catch(() => undefined);
    await admin.end();
  }, 120_000);

  /* ------------------------------------------------------------------------------------------------
   * 1. Corrida mista
   * ---------------------------------------------------------------------------------------------- */

  it(`${ROUNDS} rodadas da corrida mista no mesmo produto e depósito: sem impasse, todas as operações gravam, empresa = razão = depósitos, reservas coerentes e conferência sem divergência`, async () => {
    const failures: string[] = [];
    const done = { vendas: 0, pdv: 0, recebimentos: 0, transferencias: 0, reservas: 0, expiradas: 0 };
    let previousReservation: string | null = null;
    const base = Date.parse('2030-01-01T12:00:00.000Z');

    for (let round = 0; round < ROUNDS; round += 1) {
      clock.at = new Date(base + round * 3_600_000);
      // Preparado FORA da corrida (leituras e rascunhos): recebimento conferido, rascunho da transferência e a prévia dela.
      const receipt = await conferredReceipt(2_000);
      const { transfer } = await transfers.create(inventoryCtx(), { fromLocationId: main, toLocationId: back, items: [{ productId: product.p, lotId: null, qtyMilli: 1_000 }] },
        `transf-o3-${randomUUID()}`);
      const transferPreview = await transfers.preview(A, transfer.id);
      const reservationOwner = `reserva-o3-${round}-${randomUUID()}`;
      const expireAt = new Date(clock.at.getTime());

      const operations = [
        settle('vendas', async () => {
          await jitter();
          await sales().create(salesCtx(), { kind: 'venda', idempotencyKey: `venda-o3-${round}-${randomUUID()}`, partyId: party, items: [{ itemId: product.p, quantity: '1' }] });
        }),
        settle('pdv', async () => {
          await jitter();
          await pos.finalizeSale(posScope(), {
            idempotencyKey: `pdv-o3-${round}-${randomUUID()}`, actorId: 'caixa-o3', items: [{ productId: product.p, name: 'Caneta da corrida O3', unitPrice: 5, quantity: 1 }],
            payments: [{ method: 'dinheiro', amount: 5 }], discount: 0, subtotal: 5, total: 5,
          });
        }),
        settle('recebimentos', async () => {
          await jitter();
          await receipts().confirm(purchaseCtx('estoquista-o3', STOCKKEEPER), receipt.id, { previewHash: receipt.previewHash, idempotencyKey: `conf-o3-${randomUUID()}`, acceptedDivergenceIds: [] });
        }),
        settle('transferencias', async () => {
          await jitter();
          await transfers.complete(inventoryCtx(), transfer.id, { previewHash: transferPreview.previewHash, idempotencyKey: `conclui-o3-${randomUUID()}` }, SEM_CONFERENCIA_DA_CONTAGEM);
        }),
        settle('reservas', async () => {
          await jitter();
          await inTx((tx) => reservations.reserve(tx, A, ACTOR, {
            owner: { kind: 'manual', id: reservationOwner, lineId: '1' }, productId: product.p, locationId: main, lotId: null, qtyMilli: 1_000,
            expiresAt: new Date(clock.at.getTime() + 30 * 60_000).toISOString(),
          }));
        }),
        settle('expiradas', async () => {
          await jitter();
          const report = await runExpiredReservations(postgresReservationExpiryRuntime(database, () => expireAt), A, expireAt);
          if (report.failed.length > 0) throw Object.assign(new Error(`expiração falhou: ${JSON.stringify(report.failed)}`), { code: report.failed[0]!.code });
          done.expiradas += report.expired;
        }),
      ];
      const outcomes = await Promise.all(operations);
      for (const outcome of outcomes) {
        const deadlock = (outcome.pg && DEADLOCK_CODES.has(outcome.pg)) || /CONCURRENT_UPDATE$/u.test(outcome.code ?? '') || /deadlock/iu.test(outcome.message ?? '');
        if (deadlock) failures.push(`rodada ${round}: IMPASSE ${JSON.stringify(outcome)}`);
        else if (!outcome.ok) failures.push(`rodada ${round}: recusa inesperada ${JSON.stringify(outcome)}`);
        else if (outcome.op !== 'expiradas') done[outcome.op as Exclude<keyof typeof done, 'expiradas'>] += 1;
      }
      if (previousReservation !== null) {
        const [expired] = await rows<{ status: string }>("SELECT status FROM public.inventory_reservations WHERE owner_kind = 'manual' AND owner_id = $1", [previousReservation]);
        expect(expired?.status, `rodada ${round}: a reserva da rodada anterior expirou`).toBe('expirada');
      }
      previousReservation = reservationOwner;
    }
    expect(failures, `impasses ou recusas na corrida:\n${failures.join('\n')}`).toEqual([]);

    // Mínimos: cada operação gravou em TODAS as rodadas; a expiração pegou a reserva de cada rodada anterior.
    expect(done).toEqual({ vendas: ROUNDS, pdv: ROUNDS, recebimentos: ROUNDS, transferencias: ROUNDS, reservas: ROUNDS, expiradas: ROUNDS - 1 });

    // Empresa = Σ razão = Σ depósitos; o depósito principal e o de fundos batem com a conta.
    const expected = INITIAL_MILLI + ROUNDS * (2_000 - 1_000 - 1_000);
    const [stock] = await rows<{ company: string; ledger: string; locations: string; main: string; back: string; negative: number }>(
      `SELECT (SELECT stock::text FROM public.inventory_item_stock WHERE product_id = $1) AS company,
              (SELECT sum(quantity)::numeric(15,3)::text FROM public.inventory_stock_movements WHERE product_id = $1) AS ledger,
              (SELECT sum(on_hand)::numeric(15,3)::text FROM public.inventory_location_balances WHERE product_id = $1) AS locations,
              (SELECT on_hand::text FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2 AND lot_id IS NULL) AS main,
              (SELECT on_hand::text FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $3 AND lot_id IS NULL) AS back,
              (SELECT count(*)::int FROM public.inventory_stock_movements WHERE product_id = $1 AND resulting_stock < 0) AS negative`,
      [product.p, main, back]);
    const text = (milli: number) => (milli / 1000).toFixed(3);
    expect(stock).toEqual({
      company: text(expected), ledger: text(expected), locations: text(expected), main: text(expected - ROUNDS * 1_000), back: text(ROUNDS * 1_000), negative: 0,
    });
    // Reservado do depósito = Σ reservas ativas; bloqueado = Σ bloqueios (nenhum aqui); só a última reserva segue ativa.
    const [holds] = await rows<{ reserved: string; active: string; blocked: string; active_count: number }>(
      `SELECT (SELECT reserved::text FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2 AND lot_id IS NULL) AS reserved,
              (SELECT COALESCE(sum(quantity), 0)::numeric(15,3)::text FROM public.inventory_reservations WHERE product_id = $1 AND location_id = $2 AND status = 'ativa') AS active,
              (SELECT blocked::text FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2 AND lot_id IS NULL) AS blocked,
              (SELECT count(*)::int FROM public.inventory_reservations WHERE product_id = $1 AND status = 'ativa') AS active_count`,
      [product.p, main]);
    expect(holds).toEqual({ reserved: '1.000', active: '1.000', blocked: '0.000', active_count: 1 });
    // A conferência (7 fórmulas da B2) não acha divergência em nenhum produto da empresa.
    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    // Nenhuma sessão ficou parada com transação aberta: sessão em transação segura ao menos a trava virtualxid (pg_locks é
    // legível por qualquer papel; o estado no pg_stat_activity fica oculto para sessões de outro papel). FIX-O20C (T-O19-04):
    // só processo com usuário — o autovacuum do Postgres também segura trava no banco (a cada minuto) e não é transação deste
    // arquivo. NÃO usar `backend_type`: ele também fica oculto (NULL) para sessão de outro login, e o filtro esconderia a sessão
    // presa (prova em evidencias/F05/FIX-O19D); `usesysid` é visível a qualquer papel e é NULL só nos processos do servidor.
    const [open] = await rows<{ n: number }>(`SELECT count(DISTINCT l.pid)::int AS n FROM pg_catalog.pg_locks AS l JOIN pg_catalog.pg_stat_activity AS a ON a.pid = l.pid
      WHERE a.datname = current_database() AND l.pid <> pg_backend_pid() AND a.usesysid IS NOT NULL`);
    expect(open!.n).toBe(0);
    const report = process.env.F5_JUNCAO_O3_REPORT;
    if (report) writeFileSync(report, `${JSON.stringify({ rounds: ROUNDS, done, finalMilli: { company: expected, back: ROUNDS * 1_000 } }, null, 1)}\n`);
  }, 900_000);

  /* ------------------------------------------------------------------------------------------------
   * 2. Pedido de venda: criar → consumir → liberar a reserva, com a porta REAL da B4
   * ---------------------------------------------------------------------------------------------- */

  it('pedido com "reservar no pedido": a porta Postgres da B4 reserva; a venda faturada consome no post; outro pedido cancelado libera', async () => {
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, reserve_on_sales_order, created_by, updated_by) VALUES ($1, $2, true, 'teste', 'teste')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET reserve_on_sales_order = true`, [A.tenantId, A.companyId]);
    try {
      const reservedNow = async () => (await rows<{ reserved: string }>(
        'SELECT reserved::text AS reserved FROM public.inventory_location_balances WHERE product_id = $1 AND location_id = $2 AND lot_id IS NULL', [product.cola, main]))[0]!.reserved;
      const statusOf = async (orderId: string) => (await rows<{ status: string }>("SELECT status FROM public.inventory_reservations WHERE owner_kind = 'venda' AND owner_id = $1", [orderId]))
        .map((row) => row.status);
      // Criar: a porta da B4 (T2 → T3 compartilhada → T5) na transação do pedido.
      const order = await sales().create(salesCtx(), { kind: 'pedido', idempotencyKey: `pedido-o3-${randomUUID()}`, partyId: party, items: [{ itemId: product.cola, quantity: '3' }] });
      expect(await inTx((tx) => salesInventory.reserveForOrder(tx, order as SalesDocument))).toEqual({ reserved: 1 });
      expect(await statusOf(order.id)).toEqual(['ativa']);
      expect(await reservedNow()).toBe('3.000');
      // Consumir: a venda faturada do pedido consome a reserva DENTRO do post (reserved volta a 0; a reserva fica consumida).
      const invoiced = await sales().invoiceOrder(salesCtx(), order.id, { idempotencyKey: `fatura-o3-${randomUUID()}` });
      expect(await statusOf(order.id)).toEqual(['consumida']);
      expect(await reservedNow()).toBe('0.000');
      expect(await rows('SELECT movement_type, quantity::text AS quantity FROM public.inventory_stock_movements WHERE origin_id = $1', [invoiced.id]))
        .toEqual([{ movement_type: 'sale_output', quantity: '-3.000' }]);
      // Liberar: outro pedido reservado e cancelado → a porta libera (liberada; reserved volta a 0).
      const other = await sales().create(salesCtx(), { kind: 'pedido', idempotencyKey: `pedido-o3-${randomUUID()}`, partyId: party, items: [{ itemId: product.cola, quantity: '2' }] });
      expect(await inTx((tx) => salesInventory.reserveForOrder(tx, other as SalesDocument))).toEqual({ reserved: 1 });
      expect(await reservedNow()).toBe('2.000');
      expect(await inTx((tx) => salesInventory.releaseForOrder(tx, other.id, 'Pedido cancelado SINTETICO'))).toBe(1);
      expect(await statusOf(other.id)).toEqual(['liberada']);
      expect(await reservedNow()).toBe('0.000');
      expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    } finally {
      await adminCompanyScope(admin, A);
      await admin.query('UPDATE public.inventory_settings SET reserve_on_sales_order = false WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    }
  }, 120_000);

  it('FIX-F5-O3 (M3): pedido com produto com lote — num lote só, repartido em dois (FEFO), repetição estável, sem saldo → 409; a venda consome por lote', async () => {
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, reserve_on_sales_order, created_by, updated_by) VALUES ($1, $2, true, 'teste', 'teste')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET reserve_on_sales_order = true`, [A.tenantId, A.companyId]);
    try {
      const milk = await createCatalogProduct(admin, A, { name: 'Leite com lote O3', salePrice: '6.00', tracksLots: true, tracksExpiry: true });
      for (const [code, expiresOn, qtyMilli] of [['L-MAR-O3', '2027-03-01', 2_000], ['L-JAN-O3', '2027-01-15', 3_000]] as const) {
        await inTx((tx) => ledger.post(tx, A, ACTOR, [{
          kind: 'purchase_receipt', productId: milk, locationId: main, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
          origin: { kind: 'teste', id: randomUUID() }, effectKey: `lote-o3:${randomUUID()}`, reason: 'Entrada com lote SINTETICO',
        } satisfies StockMovementRequest]));
      }
      const lotOf = async (code: string) => (await rows<{ id: string }>('SELECT id::text AS id FROM public.inventory_lots WHERE product_id = $1 AND code = $2', [milk, code]))[0]!.id;
      const [jan, mar] = [await lotOf('L-JAN-O3'), await lotOf('L-MAR-O3')];
      const reservationsOf = async (orderId: string) => rows<{ lot_id: string; quantity: string; status: string; owner_line_id: string }>(
        "SELECT lot_id::text AS lot_id, quantity::text AS quantity, status, owner_line_id FROM public.inventory_reservations WHERE owner_kind = 'venda' AND owner_id = $1 ORDER BY quantity DESC, lot_id",
        [orderId]);
      const newOrder = (quantity: string) => sales().create(salesCtx(), { kind: 'pedido', idempotencyKey: `pedido-lote-o3-${randomUUID()}`, partyId: party, items: [{ itemId: milk, quantity }] });

      // 1. Cabe num lote: o que vence primeiro (FEFO).
      const single = await newOrder('2');
      expect(await inTx((tx) => salesInventory.reserveForOrder(tx, single as SalesDocument))).toEqual({ reserved: 1 });
      expect((await reservationsOf(single.id)).map((row) => [row.lot_id, row.quantity, row.status])).toEqual([[jan, '2.000', 'ativa']]);

      // 2. Não cabe num lote: repartido (sobrou 1,000 no L-JAN; o resto no L-MAR); linha do dono com o lote (estável).
      const split = await newOrder('2');
      expect(await inTx((tx) => salesInventory.reserveForOrder(tx, split as SalesDocument))).toEqual({ reserved: 2 });
      const splitRows = await reservationsOf(split.id);
      expect(splitRows.map((row) => [row.lot_id, row.quantity])).toEqual([[jan, '1.000'], [mar, '1.000']].sort((left, right) => left[1]!.localeCompare(right[1]!) || left[0]!.localeCompare(right[0]!)));
      expect(splitRows.every((row) => /:lote:[0-9a-f-]{36}$/u.test(row.owner_line_id))).toBe(true);
      // Repetição: devolve as mesmas, nada novo.
      expect(await inTx((tx) => salesInventory.reserveForOrder(tx, split as SalesDocument))).toEqual({ reserved: 2 });
      expect(await reservationsOf(split.id)).toHaveLength(2);

      // 3. Sem saldo: 409 em português e NADA reservado.
      const tooMuch = await newOrder('10');
      const refused = await inTx((tx) => salesInventory.reserveForOrder(tx, tooMuch as SalesDocument)).then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message?: string });
      expect(refused).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409 });
      expect(refused!.message).toMatch(/não foi reservado/u);
      expect(await reservationsOf(tooMuch.id)).toEqual([]);

      // 4. A venda faturada do pedido repartido consome as DUAS reservas, uma saída por lote.
      const invoiced = await sales().invoiceOrder(salesCtx(), split.id, { idempotencyKey: `fatura-lote-o3-${randomUUID()}` });
      expect((await reservationsOf(split.id)).map((row) => row.status)).toEqual(['consumida', 'consumida']);
      expect(await rows('SELECT lot_id::text AS lot_id, quantity::text AS quantity FROM public.inventory_stock_movements WHERE origin_id = $1 ORDER BY lot_id', [invoiced.id]))
        .toEqual([{ lot_id: jan, quantity: '-1.000' }, { lot_id: mar, quantity: '-1.000' }].sort((left, right) => left.lot_id.localeCompare(right.lot_id)));
      expect(await inTx((tx) => salesInventory.releaseForOrder(tx, single.id, 'Pedido cancelado SINTETICO'))).toBe(1);
      expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    } finally {
      await adminCompanyScope(admin, A);
      await admin.query('UPDATE public.inventory_settings SET reserve_on_sales_order = false WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    }
  }, 120_000);

  it('FIX-F5-O3b (R1): reserva de lote que vence amanhã expira no fim do dia da validade; a rotina libera e a venda faturada sai por outro lote (sem outro lote: 409)', async () => {
    // Relógio da prova: 13/12 15h (UTC) → 15/12 12h. Razão, reservas, rotina e adaptador no MESMO relógio (o real fica fora).
    const r1 = { at: new Date('2026-12-13T15:00:00.000Z') };
    const today = () => businessToday(r1.at);
    const r1Ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today });
    const r1Inventory = createSalesInventoryWithReservations({ now: () => r1.at, ledger: r1Ledger });
    const r1Sales = () => new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: r1Inventory, today,
    });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, reserve_on_sales_order, created_by, updated_by) VALUES ($1, $2, true, 'teste', 'teste')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET reserve_on_sales_order = true`, [A.tenantId, A.companyId]);
    try {
      const cheese = await createCatalogProduct(admin, A, { name: 'Queijo com lote O3b', salePrice: '9.00', tracksLots: true, tracksExpiry: true });
      const yogurt = await createCatalogProduct(admin, A, { name: 'Iogurte só um lote O3b', salePrice: '3.00', tracksLots: true, tracksExpiry: true });
      for (const [productId, code, expiresOn, qtyMilli] of [[cheese, 'Q-AMANHA-O3B', '2026-12-14', 3_000], [cheese, 'Q-LONGE-O3B', '2027-06-01', 3_000],
        [yogurt, 'Y-AMANHA-O3B', '2026-12-14', 2_000]] as const) {
        await inTx((tx) => r1Ledger.post(tx, A, ACTOR, [{
          kind: 'purchase_receipt', productId, locationId: main, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
          origin: { kind: 'teste', id: randomUUID() }, effectKey: `lote-o3b:${randomUUID()}`, reason: 'Entrada com lote SINTETICO',
        } satisfies StockMovementRequest]));
      }
      const lotOf = async (code: string) => (await rows<{ id: string }>('SELECT id::text AS id FROM public.inventory_lots WHERE code = $1', [code]))[0]!.id;
      const reservationsOf = async (orderId: string) => rows<{ lot_id: string; status: string; expires_at: string | null }>(
        "SELECT lot_id::text AS lot_id, status, to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS expires_at FROM public.inventory_reservations WHERE owner_kind = 'venda' AND owner_id = $1",
        [orderId]);
      const newOrder = (itemId: string, quantity: string) => r1Sales().create(salesCtx(), { kind: 'pedido', idempotencyKey: `pedido-r1-o3b-${randomUUID()}`, partyId: party, items: [{ itemId, quantity }] });

      // 1. Reserva no lote que vence amanhã (FEFO): expira à meia-noite de São Paulo do dia seguinte à validade.
      const withOther = await newOrder(cheese, '2');
      const alone = await newOrder(yogurt, '1');
      expect(await inTx((tx) => r1Inventory.reserveForOrder(tx, withOther as SalesDocument))).toEqual({ reserved: 1 });
      expect(await inTx((tx) => r1Inventory.reserveForOrder(tx, alone as SalesDocument))).toEqual({ reserved: 1 });
      expect(await reservationsOf(withOther.id)).toEqual([{ lot_id: await lotOf('Q-AMANHA-O3B'), status: 'ativa', expires_at: '2026-12-15T03:00:00Z' }]);
      expect(await reservationsOf(alone.id)).toEqual([{ lot_id: await lotOf('Y-AMANHA-O3B'), status: 'ativa', expires_at: '2026-12-15T03:00:00Z' }]);

      // 2. O relógio anda (o lote venceu) e a rotina `reservas-expiradas` libera as duas.
      r1.at = new Date('2026-12-15T12:00:00.000Z');
      const report = await runExpiredReservations(postgresReservationExpiryRuntime(database, () => r1.at), A, r1.at);
      expect(report.failed).toEqual([]);
      expect((await reservationsOf(withOther.id)).map((row) => row.status)).toEqual(['expirada']);
      expect((await reservationsOf(alone.id)).map((row) => row.status)).toEqual(['expirada']);

      // 3. Faturar: sem a reserva, a baixa cai no FEFO normal — sai do outro lote (dentro da validade).
      const invoiced = await r1Sales().invoiceOrder(salesCtx(), withOther.id, { idempotencyKey: `fatura-r1-o3b-${randomUUID()}` });
      expect(await rows('SELECT lot_id::text AS lot_id, quantity::text AS quantity FROM public.inventory_stock_movements WHERE origin_id = $1', [invoiced.id]))
        .toEqual([{ lot_id: await lotOf('Q-LONGE-O3B'), quantity: '-2.000' }]);

      // 4. Sem outro lote: 409 claro (só há o vencido; a venda não foi confirmada) e nada sai do estoque.
      const refused = await r1Sales().invoiceOrder(salesCtx(), alone.id, { idempotencyKey: `fatura-r1-o3b-${randomUUID()}` })
        .then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message?: string });
      expect(refused).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED', statusCode: 409 });
      expect(refused!.message).toMatch(/^A venda não foi confirmada\. Só há 0,000 em lotes dentro da validade/u);
      expect(await rows('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE product_id = $1 AND quantity < 0', [yogurt])).toEqual([{ n: 0 }]);
      expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    } finally {
      await adminCompanyScope(admin, A);
      await admin.query('UPDATE public.inventory_settings SET reserve_on_sales_order = false WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    }
  }, 120_000);

  it('FIX-F5-O3c (B5/B6): validade do lote com reserva não alonga (409); parte das reservas expira e o pedido repõe só o que falta, pelo FEFO, sem duplicar', async () => {
    const o3c = { at: new Date('2026-12-13T15:00:00.000Z') };
    const today = () => businessToday(o3c.at);
    const o3cLedger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today });
    const o3cInventory = createSalesInventoryWithReservations({ now: () => o3c.at, ledger: o3cLedger });
    const o3cSales = () => new SalesService<DatabaseTransaction>({
      store: postgresSalesStore(database), lookups: postgresSalesLookups(database), receivables: createLedgerReceivablesAdapter(database),
      commissions: new RecordingCommissionsPort<DatabaseTransaction>(), inventory: o3cInventory, today,
    });
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.inventory_settings (tenant_id, company_id, reserve_on_sales_order, created_by, updated_by) VALUES ($1, $2, true, 'teste', 'teste')
      ON CONFLICT (tenant_id, company_id) DO UPDATE SET reserve_on_sales_order = true`, [A.tenantId, A.companyId]);
    try {
      const butter = await createCatalogProduct(admin, A, { name: 'Manteiga com lote O3c', salePrice: '8.00', tracksLots: true, tracksExpiry: true });
      for (const [code, expiresOn, qtyMilli] of [['M-AMANHA-O3C', '2026-12-14', 1_000], ['M-LONGE-O3C', '2027-06-01', 5_000]] as const) {
        await inTx((tx) => o3cLedger.post(tx, A, ACTOR, [{
          kind: 'purchase_receipt', productId: butter, locationId: main, lotId: null, newLot: { code, expiresOn }, qtyMilli, valueCents: qtyMilli,
          origin: { kind: 'teste', id: randomUUID() }, effectKey: `lote-o3c:${randomUUID()}`, reason: 'Entrada com lote SINTETICO',
        } satisfies StockMovementRequest]));
      }
      const lotOf = async (code: string) => (await rows<{ id: string }>('SELECT id::text AS id FROM public.inventory_lots WHERE code = $1', [code]))[0]!.id;
      const [amanha, longe] = [await lotOf('M-AMANHA-O3C'), await lotOf('M-LONGE-O3C')];
      const reservationsOf = async (orderId: string) => rows<{ lot_id: string; quantity: string; status: string; owner_line_id: string; expires_at: string | null }>(
        `SELECT lot_id::text AS lot_id, quantity::text AS quantity, status, owner_line_id,
                to_char(expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires_at
           FROM public.inventory_reservations WHERE owner_kind = 'venda' AND owner_id = $1 ORDER BY created_at, quantity, id`, [orderId]);
      const order = await o3cSales().create(salesCtx(), { kind: 'pedido', idempotencyKey: `pedido-o3c-${randomUUID()}`, partyId: party, items: [{ itemId: butter, quantity: '3' }] });

      // 1. Reserva por lote (FEFO): 1,000 no lote que vence amanhã e 2,000 no outro.
      expect(await inTx((tx) => o3cInventory.reserveForOrder(tx, order as SalesDocument))).toEqual({ reserved: 2 });
      const first = await reservationsOf(order.id);
      expect(first.map((row) => [row.lot_id, row.quantity, row.status])).toEqual([[amanha, '1.000', 'ativa'], [longe, '2.000', 'ativa']]);

      // 2. B6: alongar a validade do lote com reserva é recusado (validade só antes do 1º movimento); nada muda.
      const lots = new LotService<DatabaseTransaction>({ repository: new PostgresLotRepository(), transaction: (scope, work) => database.withTenantScope(scope, work),
        auditTransaction: (tx) => tx, today });
      const locked = await lots.update({ scope: A, actorId: ACTOR, audit: async () => undefined }, amanha, { expiresOn: '2027-12-31' })
        .then(() => null, (error: unknown) => error as { code?: string; statusCode?: number });
      expect(locked).toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_LOCKED', statusCode: 409 });
      expect(await rows('SELECT expires_on::text AS expires_on FROM public.inventory_lots WHERE id = $1', [amanha])).toEqual([{ expires_on: '2026-12-14' }]);
      expect(await reservationsOf(order.id)).toEqual(first);

      // 3. O lote venceu: a rotina expira a reserva dele; a do outro lote segue ativa.
      o3c.at = new Date('2026-12-15T12:00:00.000Z');
      const report = await runExpiredReservations(postgresReservationExpiryRuntime(database, () => o3c.at), A, o3c.at);
      expect(report.failed).toEqual([]);
      expect((await reservationsOf(order.id)).map((row) => row.status)).toEqual(['expirada', 'ativa']);

      // 4. B5: o pedido reserva de novo → repõe só o 1,000 que expirou, do outro lote, numa linha do dono nova (sem 409).
      expect(await inTx((tx) => o3cInventory.reserveForOrder(tx, order as SalesDocument))).toEqual({ reserved: 2 });
      const topped = await reservationsOf(order.id);
      expect(topped.map((row) => [row.lot_id, row.quantity, row.status])).toEqual([[amanha, '1.000', 'expirada'], [longe, '2.000', 'ativa'], [longe, '1.000', 'ativa']]);
      expect(topped[2]!.owner_line_id).toBe(`${topped[1]!.owner_line_id}:2`);
      // Repetir de novo não cria nada (a linha já está inteira).
      expect(await inTx((tx) => o3cInventory.reserveForOrder(tx, order as SalesDocument))).toEqual({ reserved: 2 });
      expect(await reservationsOf(order.id)).toHaveLength(3);
      expect(await rows('SELECT reserved::text AS reserved FROM public.inventory_location_balances WHERE product_id = $1 AND lot_id = $2', [butter, longe])).toEqual([{ reserved: '3.000' }]);

      // 5. A venda faturada consome as duas reservas ativas (3,000 do lote dentro da validade).
      const invoiced = await o3cSales().invoiceOrder(salesCtx(), order.id, { idempotencyKey: `fatura-o3c-${randomUUID()}` });
      expect((await reservationsOf(order.id)).map((row) => row.status)).toEqual(['expirada', 'consumida', 'consumida']);
      expect(await rows('SELECT lot_id::text AS lot_id, sum(quantity)::text AS quantity FROM public.inventory_stock_movements WHERE origin_id = $1 GROUP BY lot_id', [invoiced.id]))
        .toEqual([{ lot_id: longe, quantity: '-3.000' }]);
      expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
    } finally {
      await adminCompanyScope(admin, A);
      await admin.query('UPDATE public.inventory_settings SET reserve_on_sales_order = false WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId]);
    }
  }, 120_000);

  /* ------------------------------------------------------------------------------------------------
   * 3. Itens de estoque da auditoria F5-O2 no Postgres
   * ---------------------------------------------------------------------------------------------- */

  describe('auditoria F5-O2 (estoque) no Postgres', () => {
    const roundedTrail = async (actorId: string) => rows<{ actor_id: string; record_id: string; actor_kind: string }>(
      "SELECT actor_id, record_id, actor_kind FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2 AND action = 'inventory.component.rounded_to_zero' AND actor_id = $3 ORDER BY occurred_at, id",
      [A.tenantId, A.companyId, actorId]);

    it('(a) PDV antigo: kit com o único componente zerado grava a trilha na transação da venda (e nada sai do estoque)', async () => {
      const before = (await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE product_id = $1', [product.screw]))[0]!.n;
      const sale = await pos.finalizeSale(posScope(), {
        idempotencyKey: `pdv-kit-o3-${randomUUID()}`, actorId: 'caixa-kit-o3', items: [{ productId: product.kit, name: 'Kit miúdo O3', unitPrice: 3, quantity: 1 }],
        payments: [{ method: 'dinheiro', amount: 3 }], discount: 0, subtotal: 3, total: 3,
      });
      expect(await roundedTrail('caixa-kit-o3')).toEqual([{ actor_id: 'caixa-kit-o3', record_id: `pdv_venda:${sale.id}:${product.screw}`, actor_kind: 'user' }]);
      expect((await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE product_id = $1', [product.screw]))[0]!.n).toBe(before);
    });

    it('(a) Vendas: o mesmo kit pela porta real grava a trilha (ator = quem gravou a venda)', async () => {
      const sale = await sales().create({ ...salesCtx(), actorId: 'vendedor-kit-o3' }, {
        kind: 'venda', idempotencyKey: `venda-kit-o3-${randomUUID()}`, partyId: party, items: [{ itemId: product.kit, quantity: '1' }],
      });
      const trail = await roundedTrail('vendedor-kit-o3');
      expect(trail).toEqual([{ actor_id: 'vendedor-kit-o3', record_id: `venda:${sale.id}:${product.screw}`, actor_kind: 'user' }]);
    });

    it('(b) estorno de venda em OUTRO depósito → 422 INVENTORY_REQUEST_INVALID e nada gravado', async () => {
      const [output] = await inTx((tx) => ledger.post(tx, A, ACTOR, [{
        kind: 'sale_output', productId: product.p, locationId: main, lotId: null, qtyMilli: 1_000, origin: { kind: 'venda', id: `o3-b-${randomUUID()}` }, effectKey: `o3-b:${randomUUID()}`, reason: 'Venda',
      }]));
      const count = async () => (await rows<{ n: number }>('SELECT count(*)::int AS n FROM public.inventory_stock_movements WHERE reverses_movement_id = $1', [output!.id]))[0]!.n;
      const refused = await inTx((tx) => ledger.post(tx, A, ACTOR, [{
        kind: 'sale_reversal', productId: product.p, locationId: back, lotId: null, qtyMilli: 1_000, reversesMovementId: output!.id, origin: { kind: 'venda', id: 'o3-b' },
        effectKey: `o3-b-r:${randomUUID()}`, reason: 'Cancelada',
      }])).then(() => null, (error: unknown) => error as { code?: string; statusCode?: number });
      expect(refused).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID', statusCode: 422 });
      expect(await count()).toBe(0);
      await inTx((tx) => ledger.post(tx, A, ACTOR, [{
        kind: 'sale_reversal', productId: product.p, locationId: main, lotId: null, qtyMilli: 1_000, reversesMovementId: output!.id, origin: { kind: 'venda', id: 'o3-b' },
        effectKey: `o3-b-r:${randomUUID()}`, reason: 'Cancelada',
      }]));
      expect(await count()).toBe(1);
    });
  });
});
