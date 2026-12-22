import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, inventoryApproverCount, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresInventoryReconciliationSource, StockLedgerService, PostgresStockLedgerRepository, databaseErrorCode, findDivergences } from '../api/src/inventory/ledger/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownAutocommitEachStatement, runDownInSingleMessage, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B5 — inventário com contagem cega e ajuste aprovado no Postgres real, com DUAS conexões de dz23_app (Foco de revisão
 * risco 1: estoque divergente em concorrência; ADR-0007 §2.6 (2), §2.9 T1, §2.10, §2.12):
 *   - o RETRATO e a marca do razão saem do mesmo comando (pg_current_snapshot); "movimento durante a contagem" = transação do
 *     razão (ledger_xact_id) visível na marca da contagem e não na da abertura — inclusive o movimento que começou ANTES e
 *     confirmou DEPOIS da abertura (o relógio erraria aqui); venda depois de contar não vira falta;
 *   - duas pessoas contando o mesmo item ao mesmo tempo: uma grava, a outra 409; um inventário ativo por depósito (corrida);
 *   - aprovação em UMA transação pelo razão, idempotente também em corrida de duas conexões (o razão ajusta uma vez); falta e
 *     sobra pelo custo médio, sobra com saldo zero pelo último médio, lote novo criado pelo próprio razão;
 *   - uma conexão por operação (pool de 2 com duas operações abertas); numeric(15,3) ↔ milésimos; centavos ↔ bigint;
 *   - RLS: a empresa B não lê nem grava nada da A; guardas (contagem gravada uma vez, nada apagado, transição inválida);
 *   - quantos aprovam: membros ativos + perfil efetivo pelo serviço de acesso do banco;
 *   - migração: up → down → up (numa transação desfeita); o down recusa fora de transação e com dado, e comando a comando
 *     (autocommit, sem parar no erro) não muda NADA;
 *   - a conferência dos saldos (7 fórmulas) acha zero divergência no fim.
 * Nenhuma transação fica aberta: toda abertura termina em COMMIT ou ROLLBACK.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000600_f5_inventario.sql', scriptsDir));
const downSql = read(new URL('down/20261213000600_f5_inventario.sql', scriptsDir));

const COUNTER = 'estoquista-b5';
const COUNTER_2 = 'estoquista-b5-2';
const APPROVER = 'gerente-b5';
const KEY = (label: string) => `chave-b5-int-${label}-${randomUUID()}`;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
type Failure = { code?: string; message: string; details?: Record<string, unknown> };
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Failure);

describeWithDatabase('F5-B5: inventário (Postgres real, duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let small: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  let counts: InventoryCountService<LedgerSqlClient>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let main = '';
  let store = '';
  let unit = '';

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>, scope = A, db = database) => db.withTenantScope(scope, work);
  const post = (requests: StockMovementRequest[], scope = A) => inTx((tx) => ledger.post(tx, scope, 'semeio', requests), scope);
  const entry = (productId: string, qtyMilli: number, valueCents: number, locationId = main, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return { kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO', ...extra };
  };
  const sale = (productId: string, qtyMilli: number, locationId = main): StockMovementRequest => {
    const key = `s:${randomUUID()}`;
    return { kind: 'sale_output', productId, locationId, lotId: null, qtyMilli, origin: { kind: 'venda', id: key }, effectKey: key, reason: 'Venda SINTETICO' };
  };
  const ctx = (actorId: string, scope = A): InventoryActorContext => ({ scope, actorId, audit: async () => undefined });
  const product = (name: string, extra: { tracksLots?: boolean; tracksExpiry?: boolean } = {}) => createCatalogProduct(admin, A, { name, ...extra });
  async function company(productId: string): Promise<{ stock: string; value: string; unknown: boolean }> {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ stock: string; value: string; unknown: boolean }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value, cost_unknown AS unknown FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, productId]);
    return rows[0]!;
  }
  const divergences = async (scope = A) => findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(scope));
  /** Abre, conta (por `COUNTER`) e encerra; devolve o id. */
  async function countAndClose(locationId: string, items: Array<{ productId: string; lotId?: string | null; qtyMilli: number }>, productIds?: string[]) {
    const { count } = await counts.open(ctx(COUNTER), { locationId, blind: true, ...(productIds ? { productIds } : {}) }, KEY('abre'), TODA_A_EMPRESA);
    await counts.recordCount(ctx(COUNTER), count.id, items.map((item) => ({ productId: item.productId, lotId: item.lotId ?? null, qtyMilli: item.qtyMilli })), TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    return count.id;
  }
  async function approveNow(id: string, key = KEY('aprova'), actor = APPROVER, approverCount = 2) {
    const review = await counts.review(A, id, TODA_A_EMPRESA);
    return counts.approve(ctx(actor), id, { previewHash: review.previewHash, idempotencyKey: key, approverCount }, TODA_A_EMPRESA);
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    small = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const created = await createTenantWithCompanies(admin, 'b5-inventario', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    unit = await createBusinessUnit(admin, A, 'LOJAB5');
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', null))).id;
    store = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, 'semeio', unit))).id;
    await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, B, 'semeio', null), B);
  });

  afterAll(async () => {
    if (tenantId) {
      // As tabelas da B5 saem antes (apontam depósito e lote); o resto é da limpeza comum do estoque.
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.inventory_count_items DISABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.inventory_counts DISABLE TRIGGER USER');
        for (const scope of [A, B]) {
          await adminCompanyScope(admin, scope, true);
          await admin.query('DELETE FROM public.inventory_count_items WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
          await admin.query('DELETE FROM public.inventory_counts WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
        }
        await admin.query('ALTER TABLE public.inventory_counts ENABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.inventory_count_items ENABLE TRIGGER USER');
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
      await admin.query('DELETE FROM public.company_memberships WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await admin.query('DELETE FROM public.tenant_memberships WHERE tenant_id = $1', [tenantId]).catch(() => undefined);
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown().catch(() => undefined);
    await small?.shutdown().catch(() => undefined);
    await admin.end();
  });

  /* ------------------------------------------------------------------------------------------------
   * Retrato, marca do razão e precisão
   * ---------------------------------------------------------------------------------------------- */

  it('numeric(15,3) ↔ milésimos: retrato 12,345 e contado 12,344 voltam 12345 / 12344; a marca é um pg_snapshot; falta de 0,001 pelo custo médio', async () => {
    const p = await product('Precisão');
    await post([entry(p, 12_345, 12_345)]);
    const id = await countAndClose(main, [{ productId: p, qtyMilli: 12_344 }], [p]);
    const stored = await counts.get(A, id, TODA_A_EMPRESA);
    expect(stored.lines).toMatchObject([{ productId: p, snapshotQtyMilli: 12_345, countedQtyMilli: 12_344 }]);
    await adminCompanyScope(admin, A);
    const raw = await admin.query<{ snapshot: string; counted: string; mark: string; counted_mark: string }>(`SELECT i.snapshot_qty::text AS snapshot, i.counted_qty::text AS counted,
      c.snapshot_mark::text AS mark, i.counted_mark::text AS counted_mark FROM public.inventory_counts c JOIN public.inventory_count_items i ON i.count_id = c.id WHERE c.id = $1`, [id]);
    expect(raw.rows[0]).toMatchObject({ snapshot: '12.345', counted: '12.344' });
    expect(raw.rows[0]!.mark).toMatch(/^\d+:\d+:(\d+(,\d+)*)?$/u);
    expect(raw.rows[0]!.counted_mark).toMatch(/^\d+:\d+:(\d+(,\d+)*)?$/u);
    const approved = await approveNow(id);
    expect(approved.movements).toMatchObject([{ direction: 'out', qtyMilli: 1, valueCents: 1 }]);
    expect(await company(p)).toMatchObject({ stock: '12.344', value: '12344' });
  });

  it('venda durante a contagem não vira falta (snapshot 10,000; contado 10,000; venda de 2,000 depois; aprovação com saldo 8,000 → ajuste 0) e venda antes de contar entra no esperado', async () => {
    const p = await product('Venda durante');
    await post([entry(p, 10_000, 10_000)]);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p] }, KEY('venda'), TODA_A_EMPRESA);
    await counts.recordCount(ctx(COUNTER), count.id, [{ productId: p, lotId: null, qtyMilli: 10_000 }], TODA_A_EMPRESA);
    await post([sale(p, 2_000)]);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    const review = await counts.review(A, count.id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ snapshotQtyMilli: 10_000, movementsDuringCountMilli: 0, expectedQtyMilli: 10_000, differenceMilli: 0 });
    expect((await counts.approve(ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('venda-a'), approverCount: 2 }, TODA_A_EMPRESA)).movements).toEqual([]);
    expect(await company(p)).toMatchObject({ stock: '8.000', value: '8000' });
    // Venda ANTES de contar: entra no esperado (10,000 − 2,000).
    const { count: second } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p] }, KEY('venda-2'), TODA_A_EMPRESA);
    await post([sale(p, 3_000)]);
    await counts.recordCount(ctx(COUNTER), second.id, [{ productId: p, lotId: null, qtyMilli: 5_000 }], TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), second.id, TODA_A_EMPRESA);
    expect((await counts.review(A, second.id, TODA_A_EMPRESA)).lines[0]).toMatchObject({ snapshotQtyMilli: 8_000, movementsDuringCountMilli: -3_000, expectedQtyMilli: 5_000, differenceMilli: 0 });
    await counts.cancel(ctx(APPROVER), second.id, 'Fim do caso SINTETICO', TODA_A_EMPRESA);
  });

  it('movimento que COMEÇOU antes e CONFIRMOU depois da abertura (transação aberta) fica no intervalo — o retrato não o vê, a contagem vê; nada vira falta', async () => {
    const p = await product('Corrida do retrato');
    await post([entry(p, 10_000, 10_000)]);
    const gate = deferred();
    const posted = deferred();
    // A venda trava T3/T5 e fica aberta; o retrato é lido sem trava (não espera) e não a vê.
    const selling = inTx(async (tx) => {
      const result = await ledger.post(tx, A, 'caixa', [sale(p, 2_000)]);
      posted.release();
      await gate.promise;
      return result;
    });
    await posted.promise;
    let opened: Awaited<ReturnType<typeof counts.open>>;
    try {
      opened = await counts.open(ctx(COUNTER), { locationId: main, blind: false, productIds: [p] }, KEY('corrida'), TODA_A_EMPRESA);
    } finally {
      // Nenhuma transação fica parada, nem se a abertura falhar.
      gate.release();
      await selling;
    }
    const { count } = opened;
    expect(count.lines[0]).toMatchObject({ snapshotQtyMilli: 10_000 });
    await counts.recordCount(ctx(COUNTER), count.id, [{ productId: p, lotId: null, qtyMilli: 8_000 }], TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    const review = await counts.review(A, count.id, TODA_A_EMPRESA);
    expect(review.lines[0]).toMatchObject({ snapshotQtyMilli: 10_000, movementsDuringCountMilli: -2_000, expectedQtyMilli: 8_000, differenceMilli: 0, direction: null });
    // O instante da venda (created_at) é ANTERIOR à abertura: um recorte por relógio a perderia e acusaria falta de 2,000.
    await adminCompanyScope(admin, A);
    const times = await admin.query<{ sold_before: boolean }>(`SELECT (SELECT max(m.created_at) FROM public.inventory_stock_movements m WHERE m.product_id = $1 AND m.movement_type = 'sale_output')
      < (SELECT c.opened_at FROM public.inventory_counts c WHERE c.id = $2) AS sold_before`, [p, count.id]);
    expect(times.rows[0]!.sold_before).toBe(true);
    expect((await counts.approve(ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('corrida-a'), approverCount: 2 }, TODA_A_EMPRESA)).movements).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * Concorrência
   * ---------------------------------------------------------------------------------------------- */

  it('duas pessoas contando o mesmo item ao mesmo tempo (duas conexões, 6 itens): sempre uma grava e a outra recebe 409 — nunca "a última vence"', async () => {
    const products = await Promise.all(Array.from({ length: 6 }, (_, index) => product(`Disputa ${index}`)));
    await post(products.map((id) => entry(id, 5_000, 500)));
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: products }, KEY('disputa'), TODA_A_EMPRESA);
    for (const [index, productId] of products.entries()) {
      const results = await Promise.allSettled([
        counts.recordCount(ctx(COUNTER), count.id, [{ productId, lotId: null, qtyMilli: 4_000 + index }], TODA_A_EMPRESA),
        counts.recordCount(ctx(COUNTER_2), count.id, [{ productId, lotId: null, qtyMilli: 3_000 + index }], TODA_A_EMPRESA),
      ]);
      expect(results.filter((result) => result.status === 'fulfilled'), `item ${index}`).toHaveLength(1);
      const loser = results.find((result) => result.status === 'rejected') as PromiseRejectedResult;
      expect((loser.reason as Failure).code).toBe('INVENTORY_COUNT_LINE_ALREADY_COUNTED');
    }
    const stored = await counts.get(A, count.id, TODA_A_EMPRESA);
    expect(stored.lines.every((line) => line.counted && line.recounts === 0)).toBe(true);
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT 1 FROM public.inventory_count_items WHERE count_id = $1', [count.id])).rowCount).toBe(6);
    // Duas recontagens do mesmo item ao mesmo tempo: uma vale (índice único de recount_of / T1).
    const line = stored.lines[0]!;
    const recounts = await Promise.allSettled([
      counts.recordCount(ctx(COUNTER), count.id, [{ productId: line.productId, lotId: null, qtyMilli: 1_111, recountOf: line.lineId }], TODA_A_EMPRESA),
      counts.recordCount(ctx(COUNTER_2), count.id, [{ productId: line.productId, lotId: null, qtyMilli: 2_222, recountOf: line.lineId }], TODA_A_EMPRESA),
    ]);
    expect(recounts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(((recounts.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason as Failure).code).toBe('INVENTORY_COUNT_RECOUNT_STALE');
    await counts.cancel(ctx(APPROVER), count.id, 'Fim do caso SINTETICO', TODA_A_EMPRESA);
  });

  it('um inventário ativo por depósito: duas aberturas simultâneas (chaves diferentes) → uma passa, a outra 409 INVENTORY_COUNT_LOCATION_BUSY', async () => {
    const results = await Promise.allSettled([
      counts.open(ctx(COUNTER), { locationId: store, blind: true }, KEY('ativa-1'), TODA_A_EMPRESA),
      counts.open(ctx(COUNTER_2), { locationId: store, blind: true }, KEY('ativa-2'), TODA_A_EMPRESA),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason as Failure).code).toBe('INVENTORY_COUNT_LOCATION_BUSY');
    const winner = (results.find((result) => result.status === 'fulfilled') as PromiseFulfilledResult<{ count: { id: string } }>).value.count.id;
    await counts.cancel(ctx(APPROVER), winner, 'Fim do caso SINTETICO', TODA_A_EMPRESA);
  });

  it('aprovar duas vezes em paralelo (duas conexões, mesma chave) → uma aprova e a outra repete; outra chave em paralelo → uma passa e a outra 409; o razão ajusta uma vez', async () => {
    const p = await product('Aprova em dobro');
    await post([entry(p, 10_000, 10_000)]);
    const id = await countAndClose(main, [{ productId: p, qtyMilli: 7_000 }], [p]);
    const review = await counts.review(A, id, TODA_A_EMPRESA);
    const key = KEY('dobro');
    const [one, two] = await Promise.all([
      counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: key, approverCount: 2 }, TODA_A_EMPRESA),
      counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: key, approverCount: 2 }, TODA_A_EMPRESA),
    ]);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(one.movements).toEqual(two.movements);
    expect(one.movements).toMatchObject([{ direction: 'out', qtyMilli: 3_000, valueCents: 3_000 }]);
    await adminCompanyScope(admin, A);
    const adjustments = await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.inventory_stock_movements
      WHERE tenant_id = $1 AND company_id = $2 AND movement_type = 'count_adjustment' AND origin_kind = 'contagem' AND origin_id = $3`, [A.tenantId, A.companyId, id]);
    expect(adjustments.rows[0]!.n).toBe(1);
    expect(await company(p)).toMatchObject({ stock: '7.000', value: '7000' });
    // Outra contagem do mesmo produto: duas chaves diferentes ao mesmo tempo → uma aprova, a outra 409 (etapa).
    const id2 = await countAndClose(main, [{ productId: p, qtyMilli: 6_000 }], [p]);
    const review2 = await counts.review(A, id2, TODA_A_EMPRESA);
    const results = await Promise.allSettled([
      counts.approve(ctx(APPROVER), id2, { previewHash: review2.previewHash, idempotencyKey: KEY('chave-1'), approverCount: 2 }, TODA_A_EMPRESA),
      counts.approve(ctx(APPROVER), id2, { previewHash: review2.previewHash, idempotencyKey: KEY('chave-2'), approverCount: 2 }, TODA_A_EMPRESA),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason as Failure).code).toBe('INVENTORY_COUNT_STATE');
    expect(await company(p)).toMatchObject({ stock: '6.000', value: '6000' });
    expect(await divergences()).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * Custo, lote e conferência
   * ---------------------------------------------------------------------------------------------- */

  it('falta pelo custo médio (caso 12), sobra pelo médio atual, lote novo criado pelo razão (com validade), origem contagem e chave contagem:<inventário>:<linha>', async () => {
    const p = await product('Caso 12');
    const q = await product('Sobra');
    const lotted = await product('Iogurte B5', { tracksLots: true, tracksExpiry: true });
    await post([entry(p, 10_000, 10_000), entry(p, 10_000, 12_000), entry(q, 20_000, 22_000), entry(lotted, 2_000, 1_000, main, { newLot: { code: 'B5-A', expiresOn: '2027-01-31' } })]);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p, q, lotted] }, KEY('custo'), TODA_A_EMPRESA);
    const lotA = count.lines.find((line) => line.productId === lotted)!.lotId!;
    expect(await errorOf(counts.recordCount(ctx(COUNTER), count.id, [{ productId: lotted, lotId: null, qtyMilli: 1 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_LOT_REQUIRED' });
    await counts.recordCount(ctx(COUNTER), count.id, [
      { productId: p, lotId: null, qtyMilli: 18_000 }, { productId: q, lotId: null, qtyMilli: 23_000 }, { productId: lotted, lotId: lotA, qtyMilli: 2_000 },
      { productId: lotted, lotId: null, newLot: { code: 'b5-novo', expiresOn: '2027-05-31' }, qtyMilli: 1_000 },
    ], TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    const review = await counts.review(A, count.id, TODA_A_EMPRESA);
    expect(review.lines.map((line) => [line.productId, line.differenceMilli, line.estimatedValueCents])).toEqual(expect.arrayContaining([
      [p, -2_000, 2_200], [q, 3_000, 3_300], [lotted, 0, null], [lotted, 1_000, 500],
    ]));
    const approved = await counts.approve(ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('custo-a'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements.map((movement) => [movement.productId, movement.direction, movement.qtyMilli, movement.valueCents])).toEqual(expect.arrayContaining([
      [p, 'out', 2_000, 2_200], [q, 'in', 3_000, 3_300], [lotted, 'in', 1_000, 500],
    ]));
    expect(approved).toMatchObject({ shortageCents: 2_200, surplusCents: 3_800, count: { status: 'aprovada', approvedShortageCents: 2_200, approvedSurplusCents: 3_800 } });
    expect(await company(p)).toMatchObject({ stock: '18.000', value: '19800' });
    expect(await company(q)).toMatchObject({ stock: '23.000', value: '25300' });
    await adminCompanyScope(admin, A);
    const lot = await admin.query<{ id: string; expires: string }>("SELECT id::text AS id, expires_on::text AS expires FROM public.inventory_lots WHERE product_id = $1 AND code = 'B5-NOVO'", [lotted]);
    expect(lot.rows[0]).toMatchObject({ expires: '2027-05-31' });
    const movements = await admin.query<{ effect_key: string; origin_line_id: string; lot_id: string | null }>(`SELECT effect_key, origin_line_id, lot_id::text AS lot_id FROM public.inventory_stock_movements
      WHERE origin_kind = 'contagem' AND origin_id = $1 ORDER BY effect_key`, [count.id]);
    expect(movements.rows).toHaveLength(3);
    for (const row of movements.rows) expect(row.effect_key).toBe(`contagem:${count.id}:${row.origin_line_id}`);
    expect(movements.rows.map((row) => row.lot_id)).toContain(lot.rows[0]!.id);
    expect(await divergences()).toEqual([]);
  });

  it('sobra com saldo zero entra pelo último custo médio do caminho novo (2,000 / 667 → sobra 1,000 = 334); produto que nunca teve posição entra por 0 com custo desconhecido', async () => {
    const p = await product('Zero');
    const never = await product('Nunca teve');
    await post([entry(p, 3_000, 1_000), sale(p, 1_000), sale(p, 2_000)]);
    expect(await company(p)).toMatchObject({ stock: '0.000', value: '0' });
    const id = await countAndClose(main, [{ productId: p, qtyMilli: 1_000 }, { productId: never, qtyMilli: 2_000 }], [p, never]);
    const approved = await approveNow(id);
    expect(approved.movements.map((movement) => [movement.productId, movement.valueCents])).toEqual(expect.arrayContaining([[p, 334], [never, 0]]));
    expect(await company(p)).toMatchObject({ stock: '1.000', value: '334' });
    expect(await company(never)).toMatchObject({ stock: '2.000', value: '0', unknown: true });
  });

  it('uma conexão por operação: abrir, contar, encerrar, revisar e aprovar com pool de 2 e duas operações abertas ao mesmo tempo terminam (nenhuma segunda conexão)', async () => {
    const p = await product('Pool');
    await post([entry(p, 4_000, 400)]);
    const service = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(small));
    const gate = deferred();
    const holding = deferred();
    // Uma transação do pool segura uma conexão; o inventário inteiro tem de andar com a outra.
    const hold = inTx(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      holding.release();
      await gate.promise;
    }, A, small);
    await holding.promise;
    try {
      const { count } = await service.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p] }, KEY('pool'), TODA_A_EMPRESA);
      await service.recordCount(ctx(COUNTER), count.id, [{ productId: p, lotId: null, qtyMilli: 3_500 }], TODA_A_EMPRESA);
      await service.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
      const review = await service.review(A, count.id, TODA_A_EMPRESA);
      const approved = await service.approve(ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('pool-a'), approverCount: 2 }, TODA_A_EMPRESA);
      expect(approved.movements).toMatchObject([{ direction: 'out', qtyMilli: 500, valueCents: 50 }]);
    } finally {
      // Nenhuma transação fica parada, nem se o fluxo falhar.
      gate.release();
      await hold;
    }
  });

  it('leitura determinística: linhas na mesma ordem (produto, sem lote, lotes, lotes novos, id) com o mesmo instante; lista created_at DESC, id DESC', async () => {
    const lotted = await product('Ordem', { tracksLots: true, tracksExpiry: false });
    await post([entry(lotted, 1_000, 100, main, { newLot: { code: 'ORD-2' } }), entry(lotted, 1_000, 100, main, { newLot: { code: 'ORD-1' } })]);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [lotted] }, KEY('ordem'), TODA_A_EMPRESA);
    const again = await counts.get(A, count.id, TODA_A_EMPRESA);
    expect(again.lines.map((line) => line.lineId)).toEqual(count.lines.map((line) => line.lineId));
    expect(count.lines.map((line) => line.lotId)).toEqual([...count.lines.map((line) => line.lotId)].sort());
    await adminCompanyScope(admin, A);
    const sameInstant = await admin.query<{ n: number }>('SELECT count(DISTINCT created_at)::int AS n FROM public.inventory_count_items WHERE count_id = $1', [count.id]);
    expect(sameInstant.rows[0]!.n).toBe(1);
    const listed = await counts.list(A, { locationIds: [main, store], limit: 100, offset: 0 });
    expect(listed.items[0]!.id).toBe(count.id);
    for (let index = 1; index < listed.items.length; index += 1) expect(listed.items[index - 1]!.openedAt >= listed.items[index]!.openedAt).toBe(true);
    await counts.cancel(ctx(APPROVER), count.id, 'Fim do caso SINTETICO', TODA_A_EMPRESA);
  });

  /* ------------------------------------------------------------------------------------------------
   * Acesso, RLS e guardas
   * ---------------------------------------------------------------------------------------------- */

  it('quantos aprovam inventário: membros ativos e dono do inquilino, pelo perfil efetivo do banco (estoquista e atendente não contam)', async () => {
    const access = new AccessService(new DatabaseAccessRepository(database));
    const backend = postgresCountBackend(database);
    const count = (businessUnitId: string | null = null) => inventoryApproverCount(backend, A, (candidate) => access.effectiveFor(A.tenantId, A.companyId, candidate.userId,
      { activeTenantRole: candidate.tenantRole, companyRole: candidate.companyRole }), businessUnitId);
    expect(await count()).toBe(0);
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, 'dono-b5', 'tenant_owner', 'active')", [randomUUID(), tenantId]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'atende-b5', 'operator', 'active')",
      [randomUUID(), tenantId, A.companyId]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'gerente-b5', 'manager', 'active')",
      [randomUUID(), tenantId, A.companyId]);
    await admin.query("INSERT INTO public.company_memberships (id, tenant_id, company_id, user_id, role, status) VALUES ($1, $2, $3, 'saiu-b5', 'manager', 'inactive')",
      [randomUUID(), tenantId, A.companyId]);
    // Dono do inquilino (sem vínculo na empresa) + gerente (administrador) = 2; atendente não aprova; inativo não conta.
    expect(await count()).toBe(2);
    // FIX-F5-O4 M1: depósito de unidade — o dono sempre; o gerente só com vínculo ATIVO na unidade (suspenso não conta).
    expect(await count(unit)).toBe(1);
    await adminCompanyScope(admin, A);
    await admin.query(`INSERT INTO public.business_unit_memberships (id, tenant_id, company_id, business_unit_id, user_id, role, status, created_by, created_at, updated_at)
      VALUES ($1, $2, $3, $4, 'gerente-b5', 'MEMBER', 'SUSPENDED', 'teste', now(), now())`, [randomUUID(), tenantId, A.companyId, unit]);
    expect(await count(unit)).toBe(1);
    await admin.query("UPDATE public.business_unit_memberships SET status = 'ACTIVE' WHERE tenant_id = $1 AND company_id = $2 AND user_id = 'gerente-b5'", [tenantId, A.companyId]);
    expect(await count(unit)).toBe(2);
    expect(await count()).toBe(2);
    // Na empresa B só o dono do inquilino.
    expect(await inventoryApproverCount(backend, B, (candidate) => access.effectiveFor(B.tenantId, B.companyId, candidate.userId,
      { activeTenantRole: candidate.tenantRole, companyRole: candidate.companyRole }), null)).toBe(1);
  });

  it('a empresa B não lê nem grava inventário nem linha da A (RLS do dz23_app)', async () => {
    const p = await product('RLS');
    await post([entry(p, 1_000, 100)]);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p] }, KEY('rls'), TODA_A_EMPRESA);
    const seen = await inTx(async (tx) => (await tx.execute(sql`SELECT
        (SELECT count(*) FROM public.inventory_counts WHERE company_id = ${A.companyId})::int AS counts,
        (SELECT count(*) FROM public.inventory_count_items WHERE company_id = ${A.companyId})::int AS items`)).rows[0], B);
    expect(seen).toEqual({ counts: 0, items: 0 });
    expect(await errorOf(counts.get(B, count.id, TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_NOT_FOUND' });
    expect(await errorOf(counts.recordCount(ctx(COUNTER, B), count.id, [{ productId: p, lotId: null, qtyMilli: 1 }], TODA_A_EMPRESA))).toMatchObject({ code: 'INVENTORY_COUNT_NOT_FOUND' });
    const updated = await inTx(async (tx) => (await tx.execute(sql`UPDATE public.inventory_counts SET status = 'cancelada', version = version + 1 WHERE id = ${count.id}::uuid RETURNING id`)).rows.length, B);
    expect(updated).toBe(0);
    const invade = await errorOf(inTx((tx) => tx.execute(sql`INSERT INTO public.inventory_count_items (tenant_id, company_id, count_id, line_key, product_id, snapshot_qty, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${count.id}::uuid, 'invasao', ${p}::uuid, 0, 'invasor')`), B));
    expect(invade).not.toBeNull();
    expect((await counts.get(A, count.id, TODA_A_EMPRESA)).status).toBe('aberta');
    await counts.cancel(ctx(APPROVER), count.id, 'Fim do caso SINTETICO', TODA_A_EMPRESA);
  });

  it('guardas: contagem gravada uma vez, linha imutável e nunca apagada; inventário sem DELETE e sem transição fora do plano; linha não entra em inventário aprovado', async () => {
    const p = await product('Guarda');
    await post([entry(p, 1_000, 100)]);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [p] }, KEY('guarda'), TODA_A_EMPRESA);
    const counted = await counts.recordCount(ctx(COUNTER), count.id, [{ productId: p, lotId: null, qtyMilli: 900 }], TODA_A_EMPRESA);
    const lineId = counted.count.lines[0]!.lineId;
    const run = async (statement: ReturnType<typeof sql>) => {
      const failure = await errorOf(inTx((tx) => tx.execute(statement)));
      const cause = (failure as { cause?: { code?: string; message?: string } } | null)?.cause;
      return { code: databaseErrorCode(failure), message: cause?.message ?? failure?.message ?? '' };
    };
    expect(await run(sql`UPDATE public.inventory_count_items SET counted_qty = 1 WHERE id = ${lineId}::uuid`)).toEqual({ code: '23514', message: 'INVENTORY_COUNT_ITEM_ALREADY_COUNTED' });
    expect(await run(sql`UPDATE public.inventory_count_items SET snapshot_qty = 5 WHERE id = ${lineId}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`DELETE FROM public.inventory_count_items WHERE id = ${lineId}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`DELETE FROM public.inventory_counts WHERE id = ${count.id}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`UPDATE public.inventory_counts SET location_id = ${store}::uuid WHERE id = ${count.id}::uuid`)).toMatchObject({ code: '42501' });
    expect(await run(sql`UPDATE public.inventory_counts SET status = 'aprovada', version = version + 1 WHERE id = ${count.id}::uuid`)).toMatchObject({ code: '23514' });
    expect(await run(sql`UPDATE public.inventory_counts SET status = 'em_revisao', version = version + 3 WHERE id = ${count.id}::uuid`))
      .toEqual({ code: '23514', message: 'INVENTORY_COUNT_TRANSITION_INVALID' });
    // O dono da tabela também não apaga nem muda o retrato.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect((await errorOf(admin.query('DELETE FROM public.inventory_counts WHERE id = $1', [count.id])))?.message).toBe('INVENTORY_COUNT_NO_DELETE');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect((await errorOf(admin.query('UPDATE public.inventory_count_items SET snapshot_qty = 7 WHERE id = $1', [lineId])))?.message).toBe('INVENTORY_COUNT_ITEM_ALREADY_COUNTED');
    } finally {
      await admin.query('ROLLBACK');
    }
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    await approveNow(count.id);
    expect(await run(sql`INSERT INTO public.inventory_count_items (tenant_id, company_id, count_id, line_key, product_id, snapshot_qty, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${count.id}::uuid, ${`${p}||`}, ${p}::uuid, 0, 'tarde')`)).toEqual({ code: '23514', message: 'INVENTORY_COUNT_ITEM_COUNT_CLOSED' });
  });

  /* ------------------------------------------------------------------------------------------------
   * Migração e conferência final
   * ---------------------------------------------------------------------------------------------- */

  /** Retrato do catálogo do que a migração toca: colunas, restrições, índices, gatilhos, políticas, RLS, ACL e funções. */
  async function catalog(): Promise<string> {
    const { rows } = await admin.query<{ item: string }>(`
      SELECT 'col:' || c.relname || '.' || a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || COALESCE(a.attacl::text, '') AS item
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ('inventory_counts', 'inventory_count_items') AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT 'con:' || conrelid::regclass::text || ':' || conname || ':' || pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
       WHERE conrelid::regclass::text IN ('inventory_counts', 'inventory_count_items')
      UNION ALL SELECT 'idx:' || indexname || ':' || indexdef FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND tablename IN ('inventory_counts', 'inventory_count_items')
      UNION ALL SELECT 'trg:' || tgrelid::regclass::text || ':' || tgname || ':' || tgenabled::text FROM pg_catalog.pg_trigger
       WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('inventory_counts', 'inventory_count_items')
      UNION ALL SELECT 'pol:' || polrelid::regclass::text || ':' || polname || ':' || polcmd::text FROM pg_catalog.pg_policy
       WHERE polrelid::regclass::text IN ('inventory_counts', 'inventory_count_items')
      UNION ALL SELECT 'rel:' || relname || ':' || relrowsecurity || ':' || relforcerowsecurity || ':' || COALESCE(relacl::text, '') FROM pg_catalog.pg_class
       WHERE relnamespace = 'public'::regnamespace AND relname IN ('inventory_counts', 'inventory_count_items')
      UNION ALL SELECT 'fn:' || p.oid::regprocedure::text || ':' || p.prosecdef || ':' || COALESCE(p.proconfig::text, '') || ':' || COALESCE(p.proacl::text, '') || ':' || md5(p.prosrc)
        FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'dz23_private'::regnamespace AND p.proname LIKE 'f5_inventory_count%'
      ORDER BY 1`);
    return rows.map((row) => row.item).join('\n');
  }

  it('migração: o down recusa fora de transação (e comando a comando, sem parar no erro, NADA muda com dado) e com dado; ciclo up → down → up volta o catálogo letra por letra', async () => {
    const before = await catalog();
    expect(before).toContain('col:inventory_counts.snapshot_mark:pg_snapshot');
    const rowsBefore = (await admin.query<{ n: string }>('SELECT (SELECT count(*) FROM public.inventory_counts) + (SELECT count(*) FROM public.inventory_count_items) AS n')).rows[0]!.n;
    expect(Number(rowsBefore)).toBeGreaterThan(0);
    // psql sem BEGIN (o marcador numa transação e o resto noutra): recusa antes de mudar qualquer coisa.
    expect((await runDownStatementByStatement(admin, downSql)).message).toBe('DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION');
    // `psql -f` sem ON_ERROR_STOP: cada comando na sua transação e o erro não para os seguintes — só a guarda falha e nada muda.
    const errors = await runDownAutocommitEachStatement(admin, downSql);
    expect(errors.map((error) => error.message)).toEqual(['DZ23_F5_INVENTARIO_DOWN_NOT_IN_TRANSACTION']);
    expect(await catalog()).toBe(before);
    expect((await admin.query<{ n: string }>('SELECT (SELECT count(*) FROM public.inventory_counts) + (SELECT count(*) FROM public.inventory_count_items) AS n')).rows[0]!.n).toBe(rowsBefore);
    // O arquivo inteiro numa mensagem só é uma transação só: passa da guarda e para na recusa de dado (nada muda).
    expect((await runDownInSingleMessage(admin, downSql))?.message).toMatch(/^DZ23_F5_INVENTARIO_DOWN_HAS_ROWS:inventory_counts:/u);
    expect(await catalog()).toBe(before);
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      expect((await errorOf(admin.query(downSql)))?.message).toMatch(/^DZ23_F5_INVENTARIO_DOWN_HAS_ROWS:inventory_counts:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      // Dentro desta transação (desfeita no fim) os dados que o down recusaria saem antes.
      await admin.query('ALTER TABLE public.inventory_count_items DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.inventory_counts DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.inventory_count_items');
      await admin.query('DELETE FROM public.inventory_counts');
      await admin.query('ALTER TABLE public.inventory_counts ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.inventory_count_items ENABLE TRIGGER USER');
      await admin.query(downSql);
      const gone = await admin.query<{ t: string | null; i: string | null; fn: string | null }>(`SELECT to_regclass('public.inventory_counts')::text AS t,
        to_regclass('public.inventory_count_items')::text AS i, to_regprocedure('dz23_private.f5_inventory_counts_guard()')::text AS fn`);
      expect(gone.rows[0]).toEqual({ t: null, i: null, fn: null });
      expect(await catalog()).toBe('');
      await admin.query(upSql);
      expect(await catalog()).toBe(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query<{ t: string | null }>("SELECT to_regclass('public.inventory_counts')::text AS t")).rows[0]!.t).toBe('inventory_counts');
    expect((await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = pg_backend_pid() AND state LIKE 'idle in transaction%'")).rows[0]!.n).toBe(0);
  });

  it('a conferência dos saldos (7 fórmulas) acha zero divergência no fim, nas duas empresas', async () => {
    expect(await divergences(A)).toEqual([]);
    expect(await divergences(B)).toEqual([]);
  });
});
