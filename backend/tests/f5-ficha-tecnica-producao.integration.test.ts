import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, databaseErrorCode, findDivergences } from '../api/src/inventory/ledger/index.js';
import { InventoryBomService, InventoryProductionService, postgresProductionBackend } from '../api/src/inventory/production/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownAutocommitEachStatement, runDownInSingleMessage, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA, TODA_A_EMPRESA_SEM_CONFERENCIA } from './helpers/inventory-access.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B6 — ficha técnica e produção no Postgres real, com DUAS conexões de dz23_app (ADR-0007 §2.2, §2.5 (5), §2.9 (f), §2.10;
 * risco 1 e 2 do Foco de revisão):
 *   - numeric(14,4) ↔ fator ×10⁴ e numeric(15,3) ↔ milésimos sem perda; consumo NBR 5891 por componente; 0,000 → trilha;
 *   - produção = consumos + acabado num ÚNICO post: mesma transação (mesmo ledger_xact_id), acabado = Σ consumos + adicional
 *     ao centavo, custo médio conferido com números; sem saldo → recusa inteira, nada gravado;
 *   - concluir duas vezes (inclusive em corrida de duas conexões) produz uma vez; estorno pelo valor exato, uma vez;
 *   - duas produções simultâneas disputando o mesmo componente, em ordem inversa de componentes, sem impasse (N rodadas);
 *     duas fichas A→B e B→A gravadas ao mesmo tempo: uma passa, a outra BOM_CYCLE;
 *   - RLS: a empresa B não lê nem grava ficha/ordem da A; só-inserção das linhas; ficha imutável; componente = produto
 *     recusado pelo banco; uma conexão por operação (pool de 2 com duas operações abertas);
 *   - migração: down recusa fora de transação, comando a comando (autocommit) sem mudar nada, e com dado; ciclo up → down →
 *     up (numa transação desfeita) volta o catálogo letra por letra;
 *   - a conferência dos saldos acha zero divergência; nenhuma transação fica parada no servidor.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const upSql = read(new URL('20261213000650_f5_ficha_tecnica_producao.sql', scriptsDir));
const downSql = read(new URL('down/20261213000650_f5_ficha_tecnica_producao.sql', scriptsDir));
const B6_TABLES = ['production_order_items', 'production_orders', 'inventory_bom_items', 'inventory_bills_of_materials'];

const ACTOR = 'user-estoque-b6';
const TODAY = '2026-12-13';
const KEY = (label: string) => `chave-b6-int-${label}-${randomUUID()}`;
const ROUNDS = 10;


/**
 * FIX-F5-O4 (B6): em vez de uma espera fixa, consulta a condição até ela valer (ou o prazo acabar) e devolve o último valor —
 * quem chama confere o valor (o teste falha se o prazo acabar sem a condição).
 */
async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    value = await read();
  }
  return value;
}
type Failure = { code?: string; message: string; details?: Record<string, unknown> };
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Failure);
/** Texto do erro do banco (o drizzle embrulha: a mensagem do Postgres vem em cause). */
const textOf = (error: unknown) => [(error as Error | null)?.message, (error as { cause?: Error } | null)?.cause?.message].filter(Boolean).join(' ');

describeWithDatabase('F5-B6: ficha técnica e produção (Postgres real, duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let single: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => TODAY });
  let boms: InventoryBomService<LedgerSqlClient>;
  let production: InventoryProductionService<LedgerSqlClient>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let main = '';
  const events: AuditEvent[] = [];

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>, scope = A, db = database) => db.withTenantScope(scope, work);
  const post = (requests: StockMovementRequest[], scope = A) => inTx((tx) => ledger.post(tx, scope, ACTOR, requests), scope);
  const receive = (productId: string, qtyMilli: number, valueCents: number, extra: Partial<StockMovementRequest> = {}) => {
    const key = `compra:${randomUUID()}`;
    return post([{ kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO', ...extra }]);
  };
  const ctx = (scope = A): InventoryActorContext => ({ scope, actorId: ACTOR, audit: async (event) => { events.push(event); } });
  const product = (name: string, extra: { tracksLots?: boolean; tracksExpiry?: boolean } = {}) => createCatalogProduct(admin, A, { name, ...extra });
  const recipe = (productId: string, items: Array<{ productId: string; factor4: number }>, service = boms) =>
    service.createVersion(ctx(), productId, items, TODAY, { idempotencyKey: KEY('ficha') });
  const order = async (productId: string, qtyMilli: number, service = production, outputLot?: { code: string; expiresOn?: string }) =>
    (await service.create(ctx(), { productId, locationId: main, qtyMilli, ...(outputLot ? { outputLot } : {}) }, KEY('ordem'), TODA_A_EMPRESA)).order;
  const completeNow = async (orderId: string, extraCostCents = 0, key = KEY('conclui'), service = production) => {
    const preview = await service.preview(A, orderId, { extraCostCents }, TODA_A_EMPRESA);
    return service.complete(ctx(), orderId, { previewHash: preview.previewHash, idempotencyKey: key, extraCostCents }, TODA_A_EMPRESA_SEM_CONFERENCIA);
  };
  async function company(productId: string): Promise<{ stock: string; value: string }> {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, productId]);
    return rows[0] ?? { stock: '0.000', value: '0' };
  }
  async function movementsOf(orderId: string) {
    await adminCompanyScope(admin, A);
    return (await admin.query<{ id: string; kind: string; quantity: string; value: string; xact: string; reverses: string | null }>(
      `SELECT id::text AS id, movement_type AS kind, quantity::text AS quantity, value_cents::text AS value, ledger_xact_id::text AS xact, reverses_movement_id::text AS reverses
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = 'producao' AND origin_id = $3 ORDER BY created_at, id`,
      [A.tenantId, A.companyId, orderId])).rows;
  }
  const divergences = async (scope = A) => findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(scope));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    single = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    const backend = postgresProductionBackend(database, () => TODAY);
    boms = new InventoryBomService<LedgerSqlClient>(backend);
    production = new InventoryProductionService<LedgerSqlClient>(backend);
    const created = await createTenantWithCompanies(admin, 'b6-producao', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, null))).id;
    await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, B, ACTOR, null), B);
  });

  afterAll(async () => {
    if (tenantId) {
      // As tabelas da B6 saem antes (apontam depósito e catálogo); o resto é da limpeza comum do estoque.
      await admin.query('BEGIN');
      try {
        for (const table of B6_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
        for (const scope of [A, B]) {
          for (const table of B6_TABLES) await admin.query(`DELETE FROM public.${table} WHERE tenant_id = $1 AND company_id = $2`, [scope.tenantId, scope.companyId]);
        }
        for (const table of B6_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK');
        throw error;
      }
      await cleanupEstoqueTenant(admin, tenantId, [A.companyId, B.companyId]);
    }
    await database?.shutdown().catch(() => undefined);
    await single?.shutdown().catch(() => undefined);
    await admin.end();
  });

  it('produzir 10 unidades consome componentes × 10 e entra o acabado com a soma dos custos — um ÚNICO post (mesmo ledger_xact_id); custo médio conferido', async () => {
    const acabado = await product('Bolo');
    const x = await product('Farinha');
    const y = await product('Leite');
    await receive(x, 100_000, 40_000);
    await receive(y, 50_000, 5_000);
    await recipe(acabado, [{ productId: x, factor4: 2_500 }, { productId: y, factor4: 10_000 }]);
    const created = await order(acabado, 10_000);
    const done = await completeNow(created.id, 500);
    expect(done.movements.map((movement) => [movement.kind, movement.qtyMilli, movement.valueCents])).toEqual([
      ['production_consume', 2_500, 1_000], ['production_consume', 10_000, 1_000], ['production_output', 10_000, 2_500],
    ]);
    const rows = await movementsOf(created.id);
    expect(rows.map((row) => [row.kind, row.quantity, row.value])).toEqual([
      ['production_consume', '-2.500', '-1000'], ['production_consume', '-10.000', '-1000'], ['production_output', '10.000', '2500'],
    ]);
    expect(new Set(rows.map((row) => row.xact)).size).toBe(1);
    expect(await company(x)).toEqual({ stock: '97.500', value: '39000' });
    expect(await company(y)).toEqual({ stock: '40.000', value: '4000' });
    expect(await company(acabado)).toEqual({ stock: '10.000', value: '2500' });
    await adminCompanyScope(admin, A);
    const stored = (await admin.query<Record<string, string>>(`SELECT status, version::text AS version, extra_cost_cents::text AS extra, consumed_value_cents::text AS consumed,
      output_value_cents::text AS output, quantity::text AS quantity FROM public.production_orders WHERE id = $1`, [created.id])).rows[0];
    expect(stored).toEqual({ status: 'concluida', version: '2', extra: '500', consumed: '2000', output: '2500', quantity: '10.000' });
  });

  it('numeric(14,4) ↔ fator e numeric(15,3) ↔ milésimos sem perda; NBR 5891 por componente (12,345 × 0,3333 = 4,114.6… → 4,115); 0,0004 → 0,000 com trilha', async () => {
    const acabado = await product('Mistura');
    const x = await product('Açúcar');
    const pitada = await product('Sal');
    await receive(x, 20_000, 2_000);
    await receive(pitada, 1_000, 100);
    const bom = (await recipe(acabado, [{ productId: x, factor4: 3_333 }, { productId: pitada, factor4: 4 }])).bom;
    await adminCompanyScope(admin, A);
    expect((await admin.query<{ q: string }>('SELECT quantity::text AS q FROM public.inventory_bom_items WHERE bom_id = $1 ORDER BY line_no', [bom.id])).rows.map((row) => row.q))
      .toEqual(['0.3333', '0.0004']);
    expect((await boms.get(A, bom.id)).items.map((item) => item.factor4)).toEqual([3_333, 4]);
    const created = await order(acabado, 1);
    expect(created.items.map((item) => [item.qtyMilli, item.roundedToZero])).toEqual([[0, true], [0, true]]);
    const big = await order(acabado, 12_345);
    expect(big.items.map((item) => [item.qtyMilli, item.roundedToZero])).toEqual([[4_115, false], [5, false]]);
    await adminCompanyScope(admin, A);
    expect((await admin.query<{ q: string; f: string; z: boolean }>('SELECT quantity::text AS q, factor::text AS f, rounded_to_zero AS z FROM public.production_order_items WHERE production_order_id = $1 ORDER BY line_no', [big.id])).rows)
      .toEqual([{ q: '4.115', f: '0.3333', z: false }, { q: '0.005', f: '0.0004', z: false }]);
    // Ordem de 0,001: os dois componentes arredondam para 0,000 — nenhum consumo, o acabado entra pelo adicional, com trilha.
    events.length = 0;
    const done = await completeNow(created.id, 7);
    expect(done.movements.map((movement) => [movement.kind, movement.valueCents])).toEqual([['production_output', 7]]);
    expect(events.filter((event) => event.action === 'inventory.component.rounded_to_zero').map((event) => event.after?.exactQuantity)).toEqual(['0.0003333', '0.0000004']);
  });

  it('falta de componente: recusa inteira (409), nada gravado — nem o consumo do outro componente, nem o acabado, nem o estado', async () => {
    const acabado = await product('Pão');
    const x = await product('Trigo');
    const y = await product('Fermento');
    await receive(x, 10_000, 1_000);
    await receive(y, 500, 50);
    await recipe(acabado, [{ productId: x, factor4: 10_000 }, { productId: y, factor4: 1_000 }]);
    const created = await order(acabado, 6_000);
    const failure = await errorOf(completeNow(created.id));
    expect(failure).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 500, requestedQtyMilli: 600 } });
    expect(await movementsOf(created.id)).toEqual([]);
    expect(await company(x)).toEqual({ stock: '10.000', value: '1000' });
    expect(await company(acabado)).toEqual({ stock: '0.000', value: '0' });
    expect((await production.get(A, created.id, TODA_A_EMPRESA)).status).toBe('rascunho');
  });

  it('concluir duas vezes em corrida de duas conexões produz uma vez: mesma chave → a outra repete; outra chave → 409 estado (N rodadas)', async () => {
    const acabado = await product('Biscoito');
    const x = await product('Manteiga');
    await receive(x, 1_000_000, 100_000);
    await recipe(acabado, [{ productId: x, factor4: 10_000 }]);
    for (let round = 0; round < ROUNDS; round += 1) {
      const created = await order(acabado, 1_000);
      const preview = await production.preview(A, created.id, { extraCostCents: 10 }, TODA_A_EMPRESA);
      const sameKey = round % 2 === 0;
      const keyA = KEY('corrida-a');
      const results = await Promise.allSettled([
        production.complete(ctx(), created.id, { previewHash: preview.previewHash, idempotencyKey: keyA, extraCostCents: 10 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
        production.complete(ctx(), created.id, { previewHash: preview.previewHash, idempotencyKey: sameKey ? keyA : KEY('corrida-b'), extraCostCents: 10 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
      ]);
      const fulfilled = results.filter((result) => result.status === 'fulfilled').map((result) => (result as PromiseFulfilledResult<{ replayed: boolean }>).value);
      if (sameKey) {
        expect(fulfilled.map((value) => value.replayed).sort()).toEqual([false, true]);
      } else {
        expect(fulfilled).toHaveLength(1);
        expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'PRODUCTION_ORDER_STATE' });
      }
      expect((await movementsOf(created.id)).length).toBe(2);
    }
    expect(await company(acabado)).toEqual({ stock: `${ROUNDS}.000`, value: String(ROUNDS * (100 + 10)) });
  });

  it('duas produções simultâneas disputando o mesmo componente, com os componentes em ordem inversa, sem impasse (N rodadas): ou passam as duas ou uma recebe 409 de saldo', async () => {
    const f1 = await product('Torta 1');
    const f2 = await product('Torta 2');
    const x = await product('Creme');
    const y = await product('Massa folhada');
    await recipe(f1, [{ productId: x, factor4: 10_000 }, { productId: y, factor4: 10_000 }]);
    await recipe(f2, [{ productId: y, factor4: 10_000 }, { productId: x, factor4: 10_000 }]);
    for (let round = 0; round < ROUNDS; round += 1) {
      // Rodadas pares: saldo para as duas; ímpares: saldo para uma só.
      const enough = round % 2 === 0 ? 2_000 : 1_000;
      await receive(x, enough, enough);
      await receive(y, enough, enough);
      const [o1, o2] = [await order(f1, 1_000), await order(f2, 1_000)];
      const [p1, p2] = [await production.preview(A, o1.id, { extraCostCents: 0 }, TODA_A_EMPRESA), await production.preview(A, o2.id, { extraCostCents: 0 }, TODA_A_EMPRESA)];
      const results = await Promise.allSettled([
        production.complete(ctx(), o1.id, { previewHash: p1.previewHash, idempotencyKey: KEY('disputa-1'), extraCostCents: 0 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
        production.complete(ctx(), o2.id, { previewHash: p2.previewHash, idempotencyKey: KEY('disputa-2'), extraCostCents: 0 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
      ]);
      const rejected = results.filter((result) => result.status === 'rejected').map((result) => (result as PromiseRejectedResult).reason as Failure);
      for (const failure of rejected) expect(failure.code, failure.message).toBe('INVENTORY_INSUFFICIENT_STOCK');
      expect(rejected.length).toBe(round % 2 === 0 ? 0 : 1);
      expect(await company(x)).toEqual({ stock: '0.000', value: '0' });
    }
  });

  it('estorno da produção pelo valor exato, uma vez (mesmo depois de o custo médio mudar); em corrida de duas conexões, um estorno só', async () => {
    const acabado = await product('Pudim');
    const x = await product('Ovos');
    const y = await product('Leite condensado');
    await receive(x, 100_000, 40_000);
    await receive(y, 50_000, 5_000);
    await recipe(acabado, [{ productId: x, factor4: 2_500 }, { productId: y, factor4: 10_000 }]);
    const created = await order(acabado, 10_000);
    await completeNow(created.id, 500);
    await receive(x, 2_500, 9_999);
    const preview = await production.reversePreview(A, created.id, TODA_A_EMPRESA);
    // R-F5-17: estorno de movimento da produção com a origem de OUTRA ordem (ou outro tipo de origem) é recusado, nada gravado.
    const other = await order(acabado, 1_000);
    const target = preview.movements.find((movement) => movement.kind === 'production_output')!;
    for (const origin of [{ kind: 'producao', id: other.id }, { kind: 'estorno_manual', id: created.id }]) {
      const refused = await errorOf(post([{ kind: 'adjustment', productId: acabado, locationId: main, lotId: null, qtyMilli: target.qtyMilli, reversesMovementId: target.id,
        origin: { ...origin, lineId: 'fora' }, effectKey: `fora:${randomUUID()}`, reason: 'Estorno por fora SINTETICO' }]));
      expect(refused?.code, origin.kind).toBe('INVENTORY_MOVEMENT_NOT_REVERSIBLE');
    }
    expect((await movementsOf(created.id)).filter((row) => row.reverses !== null)).toEqual([]);
    const results = await Promise.allSettled([
      production.reverse(ctx(), created.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno-a'), reason: 'Erro SINTETICO' }, TODA_A_EMPRESA),
      production.reverse(ctx(), created.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno-b'), reason: 'Erro SINTETICO' }, TODA_A_EMPRESA),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'PRODUCTION_ORDER_STATE' });
    const rows = await movementsOf(created.id);
    expect(rows.filter((row) => row.reverses !== null).map((row) => [row.kind, row.quantity, row.value])).toEqual([
      ['adjustment', '-10.000', '-2500'], ['adjustment', '2.500', '1000'], ['adjustment', '10.000', '1000'],
    ]);
    expect(new Set(rows.filter((row) => row.reverses !== null).map((row) => row.xact)).size).toBe(1);
    expect(await company(acabado)).toEqual({ stock: '0.000', value: '0' });
    expect(await company(x)).toEqual({ stock: '102.500', value: '49999' });
    expect(await company(y)).toEqual({ stock: '50.000', value: '5000' });
    // O razão também segura "uma vez": outro estorno do mesmo movimento (outra chave, por fora da ordem) é recusado.
    const output = rows.find((row) => row.kind === 'production_output')!;
    const again = await errorOf(post([{ kind: 'adjustment', productId: acabado, locationId: main, lotId: null, qtyMilli: 10_000, reversesMovementId: output.id,
      origin: { kind: 'producao', id: created.id, lineId: 'de-novo' }, effectKey: `producao:${created.id}:de-novo`, reason: 'Estorno repetido SINTETICO' }]));
    expect(again?.code).toMatch(/^INVENTORY_(MOVEMENT_ALREADY_REVERSED|CONCURRENT_UPDATE)$/u);
  });

  it('acabado com lote e validade entra no lote novo; componente com lote sai por FEFO e lote vencido não consome', async () => {
    const iogurte = await product('Iogurte', { tracksLots: true, tracksExpiry: true });
    const leite = await product('Leite cru', { tracksLots: true, tracksExpiry: true });
    await receive(leite, 1_000, 100, { newLot: { code: 'VENCIDO', expiresOn: '2026-12-01' } });
    await receive(leite, 1_000, 300, { newLot: { code: 'PERTO', expiresOn: '2026-12-20' } });
    await receive(leite, 2_000, 400, { newLot: { code: 'LONGE', expiresOn: '2027-03-01' } });
    await recipe(iogurte, [{ productId: leite, factor4: 10_000 }]);
    const created = await order(iogurte, 1_500, production, { code: 'iog-01', expiresOn: '2027-01-31' });
    const done = await completeNow(created.id);
    await adminCompanyScope(admin, A);
    const lots = new Map((await admin.query<{ id: string; code: string; expires: string | null }>(
      'SELECT id::text AS id, code, expires_on::text AS expires FROM public.inventory_lots WHERE tenant_id = $1 AND company_id = $2', [A.tenantId, A.companyId])).rows.map((row) => [row.id, row]));
    expect(done.movements.filter((movement) => movement.kind === 'production_consume').map((movement) => [lots.get(movement.lotId!)?.code, movement.qtyMilli])).toEqual([['PERTO', 1_000], ['LONGE', 500]]);
    const output = done.movements.find((movement) => movement.kind === 'production_output')!;
    expect(lots.get(output.lotId!)).toMatchObject({ code: 'IOG-01', expires: '2027-01-31' });
    // 1,500 em LONGE + 1,000 VENCIDO: pedir 2,000 → 409 (o vencido não consome) e nada gravado.
    const second = await order(iogurte, 2_000, production, { code: 'IOG-02', expiresOn: '2027-02-28' });
    expect(await errorOf(completeNow(second.id))).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED', details: { availableQtyMilli: 1_500 } });
    expect(await movementsOf(second.id)).toEqual([]);
  });

  it('duas fichas A→B e B→A gravadas ao mesmo tempo (duas conexões): uma passa, a outra 422 BOM_CYCLE (as gravações de ficha ficam em fila)', async () => {
    for (let round = 0; round < 5; round += 1) {
      const a = await product(`Ciclo A${round}`);
      const b = await product(`Ciclo B${round}`);
      const results = await Promise.allSettled([recipe(a, [{ productId: b, factor4: 1 }]), recipe(b, [{ productId: a, factor4: 1 }])]);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect((results.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'BOM_CYCLE' });
    }
  });

  it('banco: componente = produto recusado pelo gatilho; ficha imutável (só valid_to, uma vez); linhas só-inserção; sem DELETE; versão gravada não ganha componente', async () => {
    const acabado = await product('Guarda');
    const x = await product('Guarda X');
    const bom = (await recipe(acabado, [{ productId: x, factor4: 1 }])).bom;
    const failure = (work: (tx: DatabaseTransaction) => Promise<unknown>) => errorOf(inTx(work)) as Promise<(Failure & { cause?: { code?: string } }) | null>;
    const self = await failure((tx) => tx.execute(sql`INSERT INTO public.inventory_bills_of_materials (tenant_id, company_id, product_id, item_id, version, valid_from,
      idempotency_key, request_sha256, created_by) VALUES (${A.tenantId}, ${A.companyId}, ${x}::uuid, ${x}::uuid, 1, ${TODAY}::date, ${KEY('auto')}, ${'a'.repeat(64)}, 'teste')
      RETURNING id`).then((result) => tx.execute(sql`INSERT INTO public.inventory_bom_items (tenant_id, company_id, bom_id, line_no, product_id, item_id, quantity, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${String((result.rows[0] as { id: string }).id)}::uuid, 1, ${x}::uuid, ${x}::uuid, 1, 'teste')`)));
    expect(textOf(self)).toMatch(/BOM_SELF_REFERENCE/u);
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`UPDATE public.inventory_bills_of_materials SET notes = 'mudou' WHERE id = ${bom.id}::uuid`)))).toBe('42501');
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`DELETE FROM public.inventory_bills_of_materials WHERE id = ${bom.id}::uuid`)))).toBe('42501');
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`UPDATE public.inventory_bom_items SET quantity = 2 WHERE bom_id = ${bom.id}::uuid`)))).toBe('42501');
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`DELETE FROM public.inventory_bom_items WHERE bom_id = ${bom.id}::uuid`)))).toBe('42501');
    const frozen = await failure((tx) => tx.execute(sql`INSERT INTO public.inventory_bom_items (tenant_id, company_id, bom_id, line_no, product_id, item_id, quantity, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${bom.id}::uuid, 2, ${acabado}::uuid, ${acabado}::uuid, 1, 'teste')`));
    expect(textOf(frozen)).toMatch(/BOM_SELF_REFERENCE|INVENTORY_BOM_ITEMS_FROZEN/u);
    const other = await product('Guarda Y');
    expect(textOf(await failure((tx) => tx.execute(sql`INSERT INTO public.inventory_bom_items (tenant_id, company_id, bom_id, line_no, product_id, item_id, quantity, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${bom.id}::uuid, 2, ${other}::uuid, ${other}::uuid, 1, 'teste')`)))).toMatch(/INVENTORY_BOM_ITEMS_FROZEN/u);
    // Fechar a versão duas vezes: o gatilho recusa a segunda.
    await inTx((tx) => tx.execute(sql`UPDATE public.inventory_bills_of_materials SET valid_to = ${'2026-12-31'}::date WHERE id = ${bom.id}::uuid`));
    expect(textOf(await failure((tx) => tx.execute(sql`UPDATE public.inventory_bills_of_materials SET valid_to = ${'2027-01-31'}::date WHERE id = ${bom.id}::uuid`))))
      .toMatch(/INVENTORY_BOM_TRANSITION_INVALID/u);
    const someOrder = await order(acabado, 1_000);
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`UPDATE public.production_order_items SET quantity = 9 WHERE production_order_id = ${someOrder.id}::uuid`)))).toBe('42501');
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`DELETE FROM public.production_orders WHERE id = ${someOrder.id}::uuid`)))).toBe('42501');
    expect(databaseErrorCode(await failure((tx) => tx.execute(sql`UPDATE public.production_orders SET quantity = 9 WHERE id = ${someOrder.id}::uuid`)))).toBe('42501');
  });

  it('RLS: a empresa B não lê nem grava ficha nem ordem da A (lista vazia, 404 igual ao inexistente, INSERT com escopo da A recusado)', async () => {
    const acabado = await product('Segredo');
    const x = await product('Segredo X');
    await receive(x, 1_000, 100);
    const bom = (await recipe(acabado, [{ productId: x, factor4: 10_000 }])).bom;
    const created = await order(acabado, 1_000);
    expect((await boms.list(B, { limit: 50, offset: 0 })).items).toEqual([]);
    expect(await errorOf(boms.get(B, bom.id))).toMatchObject({ code: 'BOM_NOT_FOUND' });
    expect(await errorOf(production.get(B, created.id, TODA_A_EMPRESA))).toMatchObject({ code: 'PRODUCTION_ORDER_NOT_FOUND' });
    const counts = await inTx(async (tx) => {
      const rows = async (table: string) => Number(((await tx.execute(sql.raw(`SELECT count(*)::text AS n FROM public.${table}`))).rows[0] as { n: string }).n);
      return { boms: await rows('inventory_bills_of_materials'), items: await rows('inventory_bom_items'), orders: await rows('production_orders'), lines: await rows('production_order_items') };
    }, B);
    expect(counts).toEqual({ boms: 0, items: 0, orders: 0, lines: 0 });
    const insert = await errorOf(inTx((tx) => tx.execute(sql`INSERT INTO public.inventory_bills_of_materials (tenant_id, company_id, product_id, item_id, version, valid_from,
      idempotency_key, request_sha256, created_by) VALUES (${A.tenantId}, ${A.companyId}, ${acabado}::uuid, ${acabado}::uuid, 9, ${TODAY}::date, ${KEY('rls')}, ${'b'.repeat(64)}, 'teste')`), B));
    expect(databaseErrorCode(insert)).toBe('42501');
  });

  it('uma conexão por operação: pool de DUAS conexões com duas operações abertas ao mesmo tempo (concluir e estornar) não trava', async () => {
    const backend = postgresProductionBackend(single, () => TODAY);
    const lonelyBoms = new InventoryBomService<LedgerSqlClient>(backend);
    const lonely = new InventoryProductionService<LedgerSqlClient>(backend);
    const acabado = await product('Solo');
    const x = await product('Solo X');
    await receive(x, 3_000, 300);
    await recipe(acabado, [{ productId: x, factor4: 10_000 }], lonelyBoms);
    const first = await order(acabado, 1_000, lonely);
    expect((await completeNow(first.id, 0, KEY('solo'), lonely)).order.outputValueCents).toBe(100);
    const second = await order(acabado, 1_000, lonely);
    const [secondPreview, reversePreview] = [await lonely.preview(A, second.id, { extraCostCents: 0 }, TODA_A_EMPRESA), await lonely.reversePreview(A, first.id, TODA_A_EMPRESA)];
    const [done, reversed] = await Promise.all([
      lonely.complete(ctx(), second.id, { previewHash: secondPreview.previewHash, idempotencyKey: KEY('solo-2'), extraCostCents: 0 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
      lonely.reverse(ctx(), first.id, { previewHash: reversePreview.previewHash, idempotencyKey: KEY('solo-estorno'), reason: 'Teste SINTETICO' }, TODA_A_EMPRESA),
    ]);
    expect([done.order.status, reversed.order.status]).toEqual(['concluida', 'estornada']);
  });

  /** Retrato do catálogo do que a migração toca: colunas, restrições, índices, gatilhos, políticas, RLS, ACL e funções. */
  async function catalog(): Promise<string> {
    const list = B6_TABLES.map((table) => `'${table}'`).join(', ');
    const { rows } = await admin.query<{ item: string }>(`
      SELECT 'col:' || c.relname || '.' || a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || COALESCE(a.attacl::text, '') AS item
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN (${list}) AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT 'con:' || conrelid::regclass::text || ':' || conname || ':' || pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
       WHERE conrelid::regclass::text IN (${list})
      UNION ALL SELECT 'idx:' || indexname || ':' || indexdef FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND tablename IN (${list})
      UNION ALL SELECT 'trg:' || tgrelid::regclass::text || ':' || tgname || ':' || tgenabled::text FROM pg_catalog.pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN (${list})
      UNION ALL SELECT 'pol:' || polrelid::regclass::text || ':' || polname || ':' || polcmd::text FROM pg_catalog.pg_policy WHERE polrelid::regclass::text IN (${list})
      UNION ALL SELECT 'rel:' || relname || ':' || relrowsecurity || ':' || relforcerowsecurity || ':' || COALESCE(relacl::text, '') FROM pg_catalog.pg_class
       WHERE relnamespace = 'public'::regnamespace AND relname IN (${list})
      UNION ALL SELECT 'fn:' || p.oid::regprocedure::text || ':' || p.prosecdef || ':' || COALESCE(p.proconfig::text, '') || ':' || COALESCE(p.proacl::text, '') || ':' || md5(p.prosrc)
        FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'dz23_private'::regnamespace AND (p.proname LIKE 'f5_inventory_bom%' OR p.proname LIKE 'f5_inventory_production%' OR p.proname LIKE 'f5_production_order%')
      ORDER BY 1`);
    return rows.map((row) => row.item).join('\n');
  }

  it('migração: down recusa fora de transação, comando a comando (autocommit, nada muda) e com dado; ciclo up → down → up volta o catálogo letra por letra', async () => {
    const before = await catalog();
    expect(before).toContain('col:production_orders.output_value_cents:bigint');
    expect((await runDownStatementByStatement(admin, downSql)).message).toBe('DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_NOT_IN_TRANSACTION');
    const autocommit = await runDownAutocommitEachStatement(admin, downSql);
    expect(autocommit.map((error) => error.message)).toEqual(['DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_NOT_IN_TRANSACTION']);
    expect(await catalog()).toBe(before);
    expect((await runDownInSingleMessage(admin, downSql))?.message).toMatch(/^DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_HAS_ROWS:production_order_items:/u);
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      expect((await errorOf(admin.query(downSql)))?.message).toMatch(/^DZ23_F5_FICHA_TECNICA_PRODUCAO_DOWN_HAS_ROWS:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      // Dentro desta transação (desfeita no fim) os dados que o down recusaria saem antes.
      for (const table of B6_TABLES) await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
      for (const table of B6_TABLES) await admin.query(`DELETE FROM public.${table}`);
      for (const table of B6_TABLES) await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
      await admin.query(downSql);
      const gone = await admin.query<{ t: string | null; fn: string | null }>(`SELECT to_regclass('public.production_orders')::text AS t,
        to_regprocedure('dz23_private.f5_production_orders_guard()')::text AS fn`);
      expect(gone.rows[0]).toEqual({ t: null, fn: null });
      expect(await catalog()).toBe('');
      await admin.query(upSql);
      expect(await catalog()).toBe(before);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query<{ t: string | null }>("SELECT to_regclass('public.production_orders')::text AS t")).rows[0]!.t).toBe('production_orders');
  });

  it('a conferência dos saldos acha zero divergência no fim; nenhuma transação fica parada no servidor', async () => {
    expect(await divergences(A)).toEqual([]);
    expect(await divergences(B)).toEqual([]);
    const idle = await eventually(async () => (await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_catalog.pg_backend_pid() AND state IN ('idle in transaction', 'idle in transaction (aborted)')`)).rows[0]!.n, (n) => n === 0);
    expect(idle).toBe(0);
  });
});
