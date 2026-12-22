import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import {
  PostgresInventoryReconciliationSource, PostgresStockLedgerRepository, StockLedgerService, databaseErrorCode, findDivergences,
} from '../api/src/inventory/ledger/index.js';
import {
  InventoryBlockService, InventoryReservationService, PostgresInventoryHoldRepository, postgresReservationExpiryRuntime, runExpiredReservations,
} from '../api/src/inventory/reservations/index.js';
import { PostgresLotRepository } from '../api/src/inventory/lots/index.js';
import { InventoryTransferService, PostgresTransferRepository, postgresTransferBackend } from '../api/src/inventory/transfers/index.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownInSingleMessage, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { SEM_CONFERENCIA_DA_CONTAGEM } from './helpers/inventory-access.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { ReservationOwner, ReserveInput } from '../api/src/inventory/reservations/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * F5-B4 — reserva, bloqueio e transferência no Postgres real, com DUAS conexões de dz23_app (risco 1 do Foco de revisão:
 * estoque negativo/duplicado em concorrência; ADR-0007 §2.8–§2.12):
 *   - disponível = em mãos − reservado − bloqueado, nunca negativo (o CHECK do banco é a rede);
 *   - duas reservas simultâneas do mesmo saldo: uma passa, a outra 409; a mesma linha do dono em duas conexões: uma grava,
 *     a outra repete; reserva × saída simultânea; consumo pelo `post` (`consumeReservation`) coerente; liberar duas vezes
 *     em paralelo não devolve em dobro; reserva expirada liberada uma vez (rotina em duas conexões) e expiração × consumo;
 *   - bloqueio só-inserção: venda do bloqueado → 409; liberar em paralelo → uma liberação;
 *   - transferência: saída e entrada na mesma transação pelo mesmo `post`, valor transferido = valor que saiu, custo médio
 *     inalterado, lote acompanha, entre unidades atualiza as duas, depósito inativo recusado, falha depois do `post` não
 *     deixa nada "em trânsito", concluída duas vezes em paralelo → uma, cruzadas A→B × B→A sem impasse (N rodadas);
 *   - uma conexão por operação (pool de 2 com duas operações abertas); leitura determinística; numeric(15,3) ↔ milésimos;
 *   - RLS: a empresa B não lê nem grava nada da A; só-inserção das linhas e do bloqueio; transição inválida recusada;
 *   - migração: ciclo up → down → up (numa transação desfeita); o down recusa com dado e fora de transação;
 *   - a conferência dos saldos (7 fórmulas, inclusive reservado e bloqueado) acha zero divergência no fim.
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
const upSql = read(new URL('20261213000550_f5_transferencias.sql', scriptsDir));
const downSql = read(new URL('down/20261213000550_f5_transferencias.sql', scriptsDir));

const ACTOR = 'user-estoque-b4';
const NOW = new Date('2026-12-13T12:00:00.000Z');
const KEY = (label: string) => `chave-b4-int-${label}-${randomUUID()}`;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Failure = { code?: string; message: string; details?: Record<string, unknown> };
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Failure);

describeWithDatabase('F5-B4: reserva, bloqueio e transferência (Postgres real, duas conexões de dz23_app)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let single: DatabaseService;
  const ledgerRepository = new PostgresStockLedgerRepository();
  const ledger = new StockLedgerService<LedgerSqlClient>(ledgerRepository, { today: () => '2026-12-13' });
  const holds = new PostgresInventoryHoldRepository();
  const clock = { at: NOW };
  const reservations = new InventoryReservationService<LedgerSqlClient>(holds, { now: () => clock.at, today: () => '2026-12-13' });
  const blocks = new InventoryBlockService<LedgerSqlClient>(holds, { now: () => clock.at });
  let transfers: InventoryTransferService<LedgerSqlClient>;
  let tenantId = '';
  let A: EstoqueScope;
  let B: EstoqueScope;
  let main = '';
  let back = '';
  let unitA = '';
  let unitB = '';
  let storeA = '';
  let storeB = '';
  let lotEarly = '';
  const items: Record<'p' | 'q' | 'r' | 's' | 't' | 'u' | 'lotted' | 'x', string> = { p: '', q: '', r: '', s: '', t: '', u: '', lotted: '', x: '' };

  const inTx = <T>(work: (tx: DatabaseTransaction) => Promise<T>, scope = A, db = database) => db.withTenantScope(scope, work);
  const post = (requests: StockMovementRequest[], scope = A) => inTx((tx) => ledger.post(tx, scope, ACTOR, requests), scope);
  const entry = (productId: string, qtyMilli: number, valueCents: number, locationId = main, lotNew?: { code: string; expiresOn: string }): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return {
      kind: 'purchase_receipt', productId, locationId, lotId: null, ...(lotNew ? { newLot: lotNew } : {}), qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key,
      reason: 'Compra SINTETICO',
    };
  };
  const sale = (productId: string, qtyMilli: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest => {
    const key = `s:${randomUUID()}`;
    return { kind: 'sale_output', productId, locationId: main, lotId: null, qtyMilli, origin: { kind: 'venda', id: key }, effectKey: key, reason: 'Venda SINTETICO', ...extra };
  };
  const reserveInput = (productId: string, qtyMilli: number, owner: ReservationOwner = { kind: 'venda', id: `venda-${randomUUID()}`, lineId: '1' }, extra: Partial<ReserveInput> = {}): ReserveInput => ({
    owner, productId, locationId: main, lotId: null, qtyMilli, expiresAt: null, ...extra,
  });
  const ctx = (scope = A, audit: InventoryActorContext['audit'] = async () => undefined): InventoryActorContext => ({ scope, actorId: ACTOR, audit });

  async function balance(productId: string, locationId = main, lotId: string | null = null): Promise<{ onHand: string; reserved: string; blocked: string } | undefined> {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ onHand: string; reserved: string; blocked: string }>(
      `SELECT on_hand::text AS "onHand", reserved::text AS reserved, blocked::text AS blocked FROM public.inventory_location_balances
        WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3 AND product_id = $4 AND lot_id IS NOT DISTINCT FROM $5::uuid`,
      [A.tenantId, A.companyId, locationId, productId, lotId]);
    return rows[0];
  }
  async function company(productId: string): Promise<{ stock: string; value: string }> {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ stock: string; value: string }>(
      'SELECT stock::text AS stock, stock_value_cents::text AS value FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3',
      [A.tenantId, A.companyId, productId]);
    return rows[0]!;
  }
  const divergences = async (scope = A) => findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(scope));
  const completeNow = async (transferId: string, key = KEY('conclui'), context = ctx()) => {
    const preview = await transfers.preview(A, transferId);
    return transfers.complete(context, transferId, { previewHash: preview.previewHash, idempotencyKey: key }, SEM_CONFERENCIA_DA_CONTAGEM);
  };
  const draft = (fromLocationId: string, toLocationId: string, lines: Array<{ productId: string; lotId?: string | null; qtyMilli: number }>, context = ctx()) =>
    transfers.create(context, { fromLocationId, toLocationId, items: lines.map((line) => ({ productId: line.productId, lotId: line.lotId ?? null, qtyMilli: line.qtyMilli })) }, KEY('cria'));

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '8', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    single = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '2', DATABASE_CONNECTION_TIMEOUT: '3000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    transfers = new InventoryTransferService<LedgerSqlClient>(postgresTransferBackend(database));
    const created = await createTenantWithCompanies(admin, 'b4-transferencias', 2);
    tenantId = created.tenantId;
    [A, B] = created.scopes as [EstoqueScope, EstoqueScope];
    for (const [key, name] of [['p', 'Caneta'], ['q', 'Lápis'], ['r', 'Borracha'], ['s', 'Régua'], ['t', 'Clips'], ['u', 'Grampo'], ['x', 'Cola']] as const) {
      items[key] = await createCatalogProduct(admin, A, { name, salePrice: '5.00' });
    }
    items.lotted = await createCatalogProduct(admin, A, { name: 'Iogurte', tracksLots: true, tracksExpiry: true });
    unitA = await createBusinessUnit(admin, A, 'LOJAA');
    unitB = await createBusinessUnit(admin, A, 'LOJAB');
    main = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, null))).id;
    storeA = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, unitA))).id;
    storeB = (await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, A, ACTOR, unitB))).id;
    await adminCompanyScope(admin, A);
    back = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by)
      VALUES ($1, $2, 'FUNDOS', 'Fundos SINTETICO', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    await inTx((tx) => ledger.resolveDefaultSalesLocation(tx, B, ACTOR, null), B);
  });

  afterAll(async () => {
    if (tenantId) {
      // As tabelas da B4 saem antes (apontam os depósitos); o resto é da limpeza comum do estoque.
      await admin.query('BEGIN');
      try {
        await admin.query('ALTER TABLE public.inventory_transfer_items DISABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.inventory_transfers DISABLE TRIGGER USER');
        for (const scope of [A, B]) {
          await adminCompanyScope(admin, scope, true);
          await admin.query('DELETE FROM public.inventory_transfer_items WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
          await admin.query('DELETE FROM public.inventory_transfers WHERE tenant_id = $1 AND company_id = $2', [scope.tenantId, scope.companyId]);
        }
        await admin.query('ALTER TABLE public.inventory_transfers ENABLE TRIGGER USER');
        await admin.query('ALTER TABLE public.inventory_transfer_items ENABLE TRIGGER USER');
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

  /* ------------------------------------------------------------------------------------------------
   * Reserva
   * ---------------------------------------------------------------------------------------------- */

  it('duas reservas simultâneas do mesmo saldo (duas conexões): uma passa, a outra 409 INVENTORY_INSUFFICIENT_STOCK; nunca passa do em mãos', async () => {
    await post([entry(items.p, 10_000, 5_000)]);
    const gate = deferred();
    const reserved = deferred();
    const first = inTx(async (tx) => {
      const result = await reservations.reserve(tx, A, ACTOR, reserveInput(items.p, 7_000));
      reserved.release();
      await gate.promise;
      return result;
    });
    await reserved.promise;
    const second = errorOf(inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.p, 7_000))));
    await pause(300);
    gate.release();
    const [winner, loser] = await Promise.all([first, second]);
    expect(winner).toMatchObject({ replayed: false });
    expect(loser).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 3_000, requestedQtyMilli: 7_000 } });
    expect(await balance(items.p)).toEqual({ onHand: '10.000', reserved: '7.000', blocked: '0.000' });
    // Sem portão: 8 reservas de 2,000 ao mesmo tempo sobre 3,000 livres → só 1 passa; nenhuma impasse.
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.p, 2_000)))));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    for (const result of results) if (result.status === 'rejected') expect((result.reason as Failure).code).toBe('INVENTORY_INSUFFICIENT_STOCK');
    expect(await balance(items.p)).toEqual({ onHand: '10.000', reserved: '9.000', blocked: '0.000' });
  });

  it('a mesma linha do dono reservada em duas conexões ao mesmo tempo: uma grava, a outra repete (mesma reserva)', async () => {
    await post([entry(items.q, 5_000, 1_000)]);
    const owner = { kind: 'ordem_servico' as const, id: `os-${randomUUID()}`, lineId: 'peca-1' };
    const gate = deferred();
    const reserved = deferred();
    const first = inTx(async (tx) => {
      const result = await reservations.reserve(tx, A, ACTOR, reserveInput(items.q, 2_000, owner));
      reserved.release();
      await gate.promise;
      return result;
    });
    await reserved.promise;
    const second = inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.q, 2_000, owner)));
    await pause(300);
    gate.release();
    const [a, b] = await Promise.all([first, second]);
    expect(b).toEqual({ reservationId: a.reservationId, replayed: true });
    expect(await balance(items.q)).toMatchObject({ reserved: '2.000' });
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT 1 FROM public.inventory_reservations WHERE tenant_id = $1 AND company_id = $2 AND owner_id = $3', [A.tenantId, A.companyId, owner.id])).rowCount).toBe(1);
  });

  it('reserva × saída simultânea do mesmo saldo: uma das duas recebe 409; em mãos − reservado − bloqueado nunca fica negativo', async () => {
    await post([entry(items.r, 10_000, 10_000)]);
    for (let round = 0; round < 6; round += 1) {
      const results = await Promise.allSettled([
        inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.r, 6_000))),
        post([sale(items.r, 6_000)]),
      ]);
      const ok = results.filter((result) => result.status === 'fulfilled');
      expect(ok.length, `rodada ${round}`).toBeLessThanOrEqual(1);
      for (const result of results) if (result.status === 'rejected') expect((result.reason as Failure).code).toBe('INVENTORY_INSUFFICIENT_STOCK');
      const now = (await balance(items.r))!;
      expect(Number(now.onHand) - Number(now.reserved) - Number(now.blocked)).toBeGreaterThanOrEqual(0);
      // Desfaz para a próxima rodada: libera as reservas e repõe o que saiu.
      await inTx(async (tx) => {
        const rows = await holds.listReservations(tx, A, { locationIds: [main], productId: items.r, status: 'ativa', limit: 50, offset: 0 });
        for (const row of rows.rows) await reservations.release(tx, A, ACTOR, { kind: row.ownerKind, id: row.ownerId }, 'Fim da rodada');
      });
      const after = (await balance(items.r))!;
      if (Number(after.onHand) < 10) await post([entry(items.r, 10_000 - Math.round(Number(after.onHand) * 1000), 100)]);
    }
    expect(await divergences()).toEqual([]);
  });

  it('consumir a reserva pelo post deixa reserved e on_hand coerentes; a reserva de outro dono reduz o disponível, a do próprio não', async () => {
    await post([entry(items.s, 10_000, 10_000)]);
    const owner = { kind: 'venda' as const, id: `venda-${randomUUID()}`, lineId: 'item-1' };
    await inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.s, 8_000, owner)));
    // Outra venda: só 2,000 disponíveis.
    expect(await errorOf(post([sale(items.s, 3_000)]))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 2_000 } });
    // O próprio dono baixa os 8,000 reservados (+ nada mais) pelo post com consumeReservation.
    const [movement] = await post([sale(items.s, 8_000, { consumeReservation: owner })]);
    expect(movement).toMatchObject({ qtyMilli: 8_000, valueCents: 8_000 });
    expect(await balance(items.s)).toEqual({ onHand: '2.000', reserved: '0.000', blocked: '0.000' });
    await adminCompanyScope(admin, A);
    expect((await admin.query<{ status: string }>('SELECT status FROM public.inventory_reservations WHERE tenant_id = $1 AND company_id = $2 AND owner_id = $3',
      [A.tenantId, A.companyId, owner.id])).rows.map((row) => row.status)).toEqual(['consumida']);
    // Liberar depois de consumida: nada (0), sem devolver.
    expect(await inTx((tx) => reservations.release(tx, A, ACTOR, owner, 'Depois do consumo'))).toBe(0);
    expect(await balance(items.s)).toMatchObject({ reserved: '0.000' });
    expect(await divergences()).toEqual([]);
  });

  it('liberar reserva duas vezes em paralelo não devolve em dobro', async () => {
    await post([entry(items.t, 6_000, 600)]);
    const owner = { kind: 'venda' as const, id: `venda-${randomUUID()}`, lineId: '1' };
    await inTx((tx) => reservations.reserveMany(tx, A, ACTOR, [reserveInput(items.t, 2_000, owner), reserveInput(items.t, 1_000, { ...owner, lineId: '2' })]));
    expect(await balance(items.t)).toMatchObject({ reserved: '3.000' });
    const results = await Promise.all([
      inTx((tx) => reservations.release(tx, A, ACTOR, { kind: 'venda', id: owner.id }, 'Cancelada')),
      inTx((tx) => reservations.release(tx, A, ACTOR, { kind: 'venda', id: owner.id }, 'Cancelada')),
    ]);
    expect(results.sort()).toEqual([0, 2]);
    expect(await balance(items.t)).toMatchObject({ onHand: '6.000', reserved: '0.000' });
    expect(await divergences()).toEqual([]);
  });

  it('reserva expirada é liberada uma vez: a rotina em duas conexões ao mesmo tempo expira cada reserva uma só vez (trilha do sistema)', async () => {
    await post([entry(items.u, 9_000, 900)]);
    const expiring = Array.from({ length: 4 }, (_, index) => reserveInput(items.u, 1_000, { kind: 'venda', id: `venda-exp-${randomUUID()}`, lineId: String(index) }, { expiresAt: '2026-12-13T12:30:00Z' }));
    await inTx((tx) => reservations.reserveMany(tx, A, ACTOR, [...expiring, reserveInput(items.u, 500, { kind: 'venda', id: `venda-viva-${randomUUID()}`, lineId: '1' }, { expiresAt: '2026-12-14T12:00:00Z' })]));
    expect(await balance(items.u)).toMatchObject({ reserved: '4.500' });
    const at = new Date('2026-12-13T13:00:00Z');
    const [one, two] = await Promise.all([
      runExpiredReservations(postgresReservationExpiryRuntime(database, () => at), A, at),
      runExpiredReservations(postgresReservationExpiryRuntime(database, () => at), A, at),
    ]);
    expect(one.failed).toEqual([]);
    expect(two.failed).toEqual([]);
    expect(one.expired + two.expired).toBe(4);
    expect(await balance(items.u)).toMatchObject({ onHand: '9.000', reserved: '0.500' });
    await adminCompanyScope(admin, A);
    const trail = await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.audit_trail WHERE tenant_id = $1 AND company_id = $2
      AND action = 'inventory.reservation.expired' AND actor_id = 'sistema:reservas-expiradas' AND actor_kind = 'system'`, [A.tenantId, A.companyId]);
    expect(trail.rows[0]!.n).toBe('4');
    expect(await runExpiredReservations(postgresReservationExpiryRuntime(database, () => at), A, at)).toMatchObject({ due: 0, expired: 0 });
    expect(await divergences()).toEqual([]);
  });

  it('expiração × consumo da mesma reserva ao mesmo tempo: só um vence (consumida OU expirada), o reservado baixa uma vez', async () => {
    await post([entry(items.x, 4_000, 400)]);
    const owner = { kind: 'venda' as const, id: `venda-${randomUUID()}`, lineId: '1' };
    const { reservationId } = await inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(items.x, 3_000, owner, { expiresAt: '2026-12-13T12:10:00Z' })));
    const gate = deferred();
    const consumed = deferred();
    const consuming = inTx(async (tx) => {
      const result = await ledger.post(tx, A, ACTOR, [{ ...sale(items.x, 3_000), consumeReservation: owner }]);
      consumed.release();
      await gate.promise;
      return result;
    });
    await consumed.promise;
    const at = new Date('2026-12-13T13:00:00Z');
    const expiring = inTx((tx) => reservations.expireOne(tx, A, 'sistema', reservationId, at));
    await pause(300);
    gate.release();
    const [movements, expired] = await Promise.all([consuming, expiring]);
    expect(movements[0]).toMatchObject({ qtyMilli: 3_000 });
    expect(expired).toBe(false);
    expect(await balance(items.x)).toEqual({ onHand: '1.000', reserved: '0.000', blocked: '0.000' });
    expect(await divergences()).toEqual([]);
  });

  it('numeric(15,3) ↔ milésimos: 12,345 reservado volta 12345; leitura determinística (mesmo instante → mesma ordem, id decrescente)', async () => {
    await post([entry(items.p, 20_000, 2_000)]);
    const id = `venda-${randomUUID()}`;
    await inTx((tx) => reservations.reserveMany(tx, A, ACTOR, [
      reserveInput(items.p, 1, { kind: 'venda', id, lineId: 'a' }), reserveInput(items.p, 12_345, { kind: 'venda', id, lineId: 'b' }),
      reserveInput(items.p, 2, { kind: 'venda', id, lineId: 'c' }),
    ]));
    const list = () => inTx((tx) => holds.listReservations(tx, A, { locationIds: [main], ownerId: id, limit: 10, offset: 0 }));
    const first = await list();
    const second = await list();
    expect(first.rows.map((row) => row.id)).toEqual(second.rows.map((row) => row.id));
    expect(first.rows.map((row) => row.id)).toEqual([...first.rows.map((row) => row.id)].sort().reverse());
    expect(new Set(first.rows.map((row) => row.createdAt)).size).toBe(1);
    expect(first.rows.find((row) => row.ownerLineId === 'b')!.qtyMilli).toBe(12_345);
    await inTx((tx) => reservations.release(tx, A, ACTOR, { kind: 'venda', id }, 'Fim do teste'));
  });

  /* ------------------------------------------------------------------------------------------------
   * Bloqueio
   * ---------------------------------------------------------------------------------------------- */

  it('bloqueio reduz o disponível e venda do bloqueado → 409; liberar em paralelo grava uma liberação só', async () => {
    await post([entry(items.q, 10_000, 1_000, back)]);
    const target = { productId: items.q, locationId: back, lotId: null, qtyMilli: 8_000, reason: 'Avaria SINTETICO' };
    const created = await inTx((tx) => blocks.block(tx, A, ACTOR, target, KEY('bloqueio'), () => true));
    expect(await balance(items.q, back)).toEqual({ onHand: '10.000', reserved: '0.000', blocked: '8.000' });
    expect(await errorOf(post([{ ...sale(items.q, 3_000), locationId: back }]))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 2_000 } });
    const key = KEY('libera');
    const [one, two] = await Promise.all([
      inTx((tx) => blocks.release(tx, A, ACTOR, created.block.id, { reason: 'Conferido', idempotencyKey: key }, () => true)),
      inTx((tx) => blocks.release(tx, A, ACTOR, created.block.id, { reason: 'Conferido', idempotencyKey: key }, () => true)),
    ]);
    expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
    expect(await balance(items.q, back)).toMatchObject({ blocked: '0.000' });
    await adminCompanyScope(admin, A);
    expect((await admin.query('SELECT 1 FROM public.inventory_blocks WHERE tenant_id = $1 AND company_id = $2 AND releases_block_id = $3', [A.tenantId, A.companyId, created.block.id])).rowCount).toBe(1);
    const late = await errorOf(inTx((tx) => blocks.release(tx, A, ACTOR, created.block.id, { reason: 'De novo', idempotencyKey: KEY('outra') }, () => true)));
    expect(late).toMatchObject({ code: 'INVENTORY_BLOCK_ALREADY_RELEASED' });
    expect(await divergences()).toEqual([]);
  });

  it('bloqueio com a mesma chave em duas conexões: uma grava, a outra repete; outra quantidade → 409', async () => {
    await post([entry(items.r, 5_000, 500, back)]);
    const key = KEY('bloqueio-corrida');
    const target = { productId: items.r, locationId: back, lotId: null, qtyMilli: 1_000, reason: 'Inspeção SINTETICO' };
    const [a, b] = await Promise.all([
      inTx((tx) => blocks.block(tx, A, ACTOR, target, key, () => true)),
      inTx((tx) => blocks.block(tx, A, ACTOR, target, key, () => true)),
    ]);
    expect(a.block.id).toBe(b.block.id);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect(await errorOf(inTx((tx) => blocks.block(tx, A, ACTOR, { ...target, qtyMilli: 2_000 }, key, () => true)))).toMatchObject({ code: 'INVENTORY_IDEMPOTENCY_CONFLICT' });
    expect(await balance(items.r, back)).toMatchObject({ blocked: '1.000' });
  });

  /* ------------------------------------------------------------------------------------------------
   * Transferência
   * ---------------------------------------------------------------------------------------------- */

  it('transferência tira de D1 e põe em D2 com o mesmo valor, na mesma transação; o custo médio da empresa não muda', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Papel A4' });
    await post([entry(product, 10_000, 10_000), entry(product, 10_000, 12_000)]);
    const before = await company(product);
    expect(before).toEqual({ stock: '20.000', value: '22000' });
    const { transfer } = await draft(main, back, [{ productId: product, qtyMilli: 5_000 }]);
    const done = await completeNow(transfer.id);
    expect(done.transfer).toMatchObject({ status: 'concluida', completedValueCents: 5_500 });
    expect(await company(product)).toEqual(before);
    expect([(await balance(product))!.onHand, (await balance(product, back))!.onHand]).toEqual(['15.000', '5.000']);
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ kind: string; q: string; v: string; xact: string }>(
      `SELECT movement_type AS kind, quantity::text AS q, value_cents::text AS v, ledger_xact_id::text AS xact FROM public.inventory_stock_movements
        WHERE tenant_id = $1 AND company_id = $2 AND origin_kind = 'transferencia' AND origin_id = $3 ORDER BY created_at, id`, [A.tenantId, A.companyId, transfer.id]);
    expect(rows.map((row) => [row.kind, row.q, row.v])).toEqual([['transfer_out', '-5.000', '-5500'], ['transfer_in', '5.000', '5500']]);
    // Saída e entrada gravadas pela MESMA transação (o id da transação de topo, ledger_xact_id da B2).
    expect(new Set(rows.map((row) => row.xact)).size).toBe(1);
    const stored = await admin.query<{ value: string; status: string }>('SELECT completed_value_cents::text AS value, status FROM public.inventory_transfers WHERE tenant_id = $1 AND company_id = $2 AND id = $3',
      [A.tenantId, A.companyId, transfer.id]);
    expect(stored.rows[0]).toEqual({ value: '5500', status: 'concluida' });
    expect(await divergences()).toEqual([]);
  });

  it('lote e validade acompanham (FEFO repartido entra no destino com os mesmos lotes); entre unidades atualiza as duas unidades', async () => {
    await post([entry(items.lotted, 2_000, 2_000, storeA, { code: 'L-CEDO', expiresOn: '2027-01-10' }), entry(items.lotted, 3_000, 3_600, storeA, { code: 'L-TARDE', expiresOn: '2027-06-10' })]);
    await adminCompanyScope(admin, A);
    const lots = (await admin.query<{ id: string; code: string }>('SELECT id::text AS id, code FROM public.inventory_lots WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 ORDER BY code',
      [A.tenantId, A.companyId, items.lotted])).rows;
    lotEarly = lots.find((lot) => lot.code === 'L-CEDO')!.id;
    const lotLate = lots.find((lot) => lot.code === 'L-TARDE')!.id;
    const { transfer } = await draft(storeA, storeB, [{ productId: items.lotted, qtyMilli: 3_000 }]);
    const done = await completeNow(transfer.id);
    expect(done.movements.map((movement) => [movement.kind, movement.lotId, movement.qtyMilli])).toEqual([
      ['transfer_out', lotEarly, 2_000], ['transfer_out', lotLate, 1_000], ['transfer_in', lotEarly, 2_000], ['transfer_in', lotLate, 1_000],
    ]);
    expect((await balance(items.lotted, storeB, lotEarly))!.onHand).toBe('2.000');
    expect((await balance(items.lotted, storeB, lotLate))!.onHand).toBe('1.000');
    const units = await admin.query<{ unit: string; stock: string }>(
      'SELECT business_unit_id::text AS unit, stock::text AS stock FROM public.inventory_stock_balances WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 ORDER BY 1',
      [A.tenantId, A.companyId, items.lotted]);
    expect(Object.fromEntries(units.rows.map((row) => [row.unit, row.stock]))).toEqual({ [unitA]: '2.000', [unitB]: '3.000' });
    expect(await company(items.lotted)).toEqual({ stock: '5.000', value: '5600' });
    expect(await divergences()).toEqual([]);
  });

  it('sem saldo não grava nada (nem a saída); falha DEPOIS do post desfaz tudo — nada fica "em trânsito"', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Fita' });
    const other = await createCatalogProduct(admin, A, { name: 'Tesoura' });
    await post([entry(product, 4_000, 400), entry(other, 1_000, 100)]);
    const count = async () => {
      await adminCompanyScope(admin, A);
      return Number((await admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2
        AND origin_kind = 'transferencia' AND product_id = ANY($3::uuid[])`, [A.tenantId, A.companyId, [product, other]])).rows[0]!.n);
    };
    const short = await draft(main, back, [{ productId: product, qtyMilli: 2_000 }, { productId: other, qtyMilli: 1_001 }]);
    expect(await errorOf(completeNow(short.transfer.id))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { productId: other } });
    expect(await count()).toBe(0);
    const failing = await draft(main, back, [{ productId: product, qtyMilli: 2_000 }]);
    const brokenTrail = ctx(A, async () => { throw new Error('trilha fora do ar (sintético)'); });
    expect(await errorOf(completeNow(failing.transfer.id, KEY('falha'), brokenTrail))).toMatchObject({ message: 'trilha fora do ar (sintético)' });
    expect(await count()).toBe(0);
    expect([(await balance(product))!.onHand, (await balance(product, back))?.onHand ?? '0.000']).toEqual(['4.000', '0.000']);
    expect((await transfers.get(A, failing.transfer.id)).status).toBe('rascunho');
    // Agora conclui de verdade (a mesma transferência).
    expect((await completeNow(failing.transfer.id)).transfer.status).toBe('concluida');
    expect(await count()).toBe(2);
  });

  it('concluída duas vezes em paralelo (mesma chave) → uma; outra chave em paralelo → uma passa e a outra 409; o estoque move uma vez', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Pasta' });
    await post([entry(product, 6_000, 600)]);
    const one = await draft(main, back, [{ productId: product, qtyMilli: 2_000 }]);
    const preview = await transfers.preview(A, one.transfer.id);
    const key = KEY('dupla');
    const same = await Promise.all([1, 2].map(() => transfers.complete(ctx(), one.transfer.id, { previewHash: preview.previewHash, idempotencyKey: key }, SEM_CONFERENCIA_DA_CONTAGEM)));
    expect(same.map((result) => result.replayed).sort()).toEqual([false, true]);
    const two = await draft(main, back, [{ productId: product, qtyMilli: 2_000 }]);
    const hash = (await transfers.preview(A, two.transfer.id)).previewHash;
    const mixed = await Promise.allSettled([KEY('x'), KEY('y')].map((other) => transfers.complete(ctx(), two.transfer.id, { previewHash: hash, idempotencyKey: other }, SEM_CONFERENCIA_DA_CONTAGEM)));
    expect(mixed.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((mixed.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'INVENTORY_TRANSFER_STATE' });
    expect([(await balance(product))!.onHand, (await balance(product, back))!.onHand]).toEqual(['2.000', '4.000']);
    expect(await divergences()).toEqual([]);
  });

  it('duas transferências cruzadas A→B e B→A simultâneas (itens em ordem inversa), 15 rodadas: nenhum impasse, empresa inalterada', async () => {
    const left = await createCatalogProduct(admin, A, { name: 'Envelope' });
    const right = await createCatalogProduct(admin, A, { name: 'Etiqueta' });
    await post([entry(left, 50_000, 5_000), entry(right, 50_000, 7_000), entry(left, 50_000, 5_000, back), entry(right, 50_000, 7_000, back)]);
    const before = [await company(left), await company(right)];
    for (let round = 0; round < 15; round += 1) {
      const there = await draft(main, back, [{ productId: left, qtyMilli: 1_000 }, { productId: right, qtyMilli: 1_000 }]);
      const back2 = await draft(back, main, [{ productId: right, qtyMilli: 1_000 }, { productId: left, qtyMilli: 1_000 }]);
      const hashes = await Promise.all([transfers.preview(A, there.transfer.id), transfers.preview(A, back2.transfer.id)]);
      const results = await Promise.allSettled([
        transfers.complete(ctx(), there.transfer.id, { previewHash: hashes[0].previewHash, idempotencyKey: KEY('ida') }, SEM_CONFERENCIA_DA_CONTAGEM),
        transfers.complete(ctx(), back2.transfer.id, { previewHash: hashes[1].previewHash, idempotencyKey: KEY('volta') }, SEM_CONFERENCIA_DA_CONTAGEM),
      ]);
      expect(results.map((result) => (result.status === 'fulfilled' ? 'ok' : (result.reason as Failure).code)), `rodada ${round}`).toEqual(['ok', 'ok']);
    }
    expect([await company(left), await company(right)]).toEqual(before);
    expect([(await balance(left))!.onHand, (await balance(left, back))!.onHand]).toEqual(['50.000', '50.000']);
    expect(await divergences()).toEqual([]);
  });

  it('depósito inativo: criar recusa; destino desativado depois do rascunho → a conclusão recusa e nada é gravado', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Caderno' });
    await post([entry(product, 3_000, 300)]);
    await adminCompanyScope(admin, A);
    const off = (await admin.query<{ id: string }>(`INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by)
      VALUES ($1, $2, 'DESATIVAR', 'Desativar SINTETICO', 'teste') RETURNING id::text AS id`, [A.tenantId, A.companyId])).rows[0]!.id;
    const { transfer } = await draft(main, off, [{ productId: product, qtyMilli: 1_000 }]);
    const preview = await transfers.preview(A, transfer.id);
    await adminCompanyScope(admin, A);
    await admin.query('UPDATE public.inventory_locations SET active = false WHERE tenant_id = $1 AND company_id = $2 AND id = $3', [A.tenantId, A.companyId, off]);
    expect(await errorOf(transfers.complete(ctx(), transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('inativo') }, SEM_CONFERENCIA_DA_CONTAGEM))).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
    expect(await errorOf(draft(main, off, [{ productId: product, qtyMilli: 1_000 }]))).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
    expect((await balance(product))!.onHand).toBe('3.000');
  });

  it('uma conexão por operação: duas operações (reserva + bloqueio + transferência) seguram as DUAS conexões do pool e terminam', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Marcador' });
    await post([entry(product, 10_000, 1_000), entry(product, 10_000, 1_000, back)]);
    const singleTransfers = new InventoryTransferService<LedgerSqlClient>(postgresTransferBackend(single));
    const ready = await Promise.all([singleTransfers.create(ctx(), { fromLocationId: main, toLocationId: back, items: [{ productId: product, lotId: null, qtyMilli: 1_000 }] }, KEY('uma-a')),
      singleTransfers.create(ctx(), { fromLocationId: back, toLocationId: main, items: [{ productId: product, lotId: null, qtyMilli: 1_000 }] }, KEY('uma-b'))]);
    let reached = 0;
    const both = deferred();
    const operation = (index: 0 | 1) => inTx(async (tx) => {
      const location = index === 0 ? main : back;
      await reservations.reserve(tx, A, ACTOR, { ...reserveInput(product, 500), locationId: location });
      await blocks.block(tx, A, ACTOR, { productId: product, locationId: location, lotId: null, qtyMilli: 500, reason: 'Uma conexão' }, KEY(`uma-${index}`), () => true);
      reached += 1;
      if (reached === 2) both.release();
      await both.promise;
    }, A, single);
    await Promise.all([operation(0), operation(1)]);
    // A transferência abre UMA transação (o razão recebe a mesma): as duas juntas no pool de 2 terminam.
    const hashes = await Promise.all(ready.map((created) => singleTransfers.preview(A, created.transfer.id)));
    await Promise.all(ready.map((created, index) => singleTransfers.complete(ctx(), created.transfer.id, { previewHash: hashes[index]!.previewHash, idempotencyKey: KEY(`uma-ok-${index}`) }, SEM_CONFERENCIA_DA_CONTAGEM)));
    expect(await new PostgresInventoryReconciliationSource(single).snapshot(A).then(findDivergences)).toEqual([]);
  });

  /* ------------------------------------------------------------------------------------------------
   * RLS, só-inserção e guarda
   * ---------------------------------------------------------------------------------------------- */

  it('a empresa B não lê nem grava transferência, linha, reserva ou bloqueio da A', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Clipe RLS' });
    await post([entry(product, 2_000, 200)]);
    const { transfer } = await draft(main, back, [{ productId: product, qtyMilli: 500 }]);
    const seen = await inTx(async (tx) => (await tx.execute(sql`SELECT
        (SELECT count(*) FROM public.inventory_transfers WHERE company_id = ${A.companyId})::int AS transfers,
        (SELECT count(*) FROM public.inventory_transfer_items WHERE company_id = ${A.companyId})::int AS items,
        (SELECT count(*) FROM public.inventory_reservations WHERE company_id = ${A.companyId})::int AS reservations,
        (SELECT count(*) FROM public.inventory_blocks WHERE company_id = ${A.companyId})::int AS blocks`)).rows[0], B);
    expect(seen).toEqual({ transfers: 0, items: 0, reservations: 0, blocks: 0 });
    expect(await errorOf(transfers.get(B, transfer.id))).toMatchObject({ code: 'INVENTORY_TRANSFER_NOT_FOUND' });
    expect(await errorOf(transfers.preview(B, transfer.id))).toMatchObject({ code: 'INVENTORY_TRANSFER_NOT_FOUND' });
    const updated = await inTx(async (tx) => (await tx.execute(sql`UPDATE public.inventory_transfers SET status = 'cancelada', version = version + 1 WHERE id = ${transfer.id}::uuid RETURNING id`)).rows.length, B);
    expect(updated).toBe(0);
    const invade = await errorOf(inTx((tx) => tx.execute(sql`INSERT INTO public.inventory_transfers (tenant_id, company_id, from_location_id, to_location_id, idempotency_key, request_sha256, created_by)
      VALUES (${A.tenantId}, ${A.companyId}, ${main}::uuid, ${back}::uuid, ${KEY('invasao')}, ${'0'.repeat(64)}, 'invasor')`), B));
    expect(invade).not.toBeNull();
    expect((await transfers.get(A, transfer.id)).status).toBe('rascunho');
  });

  it('só-inserção e guarda: linha da transferência recusa UPDATE/DELETE; transferência recusa DELETE e transição inválida; bloqueio recusa UPDATE', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Clipe guarda' });
    await post([entry(product, 2_000, 200)]);
    const { transfer } = await draft(main, back, [{ productId: product, qtyMilli: 500 }]);
    // O Drizzle embrulha o erro do banco em `cause`: confere o código SQLSTATE e a mensagem do Postgres.
    const run = async (statement: ReturnType<typeof sql>) => {
      const failure = await errorOf(inTx((tx) => tx.execute(statement)));
      const cause = (failure as { cause?: { code?: string; message?: string } } | null)?.cause;
      return { code: databaseErrorCode(failure), message: cause?.message ?? failure?.message ?? '' };
    };
    expect(await run(sql`UPDATE public.inventory_transfer_items SET quantity = 9 WHERE transfer_id = ${transfer.id}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`DELETE FROM public.inventory_transfer_items WHERE transfer_id = ${transfer.id}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`DELETE FROM public.inventory_transfers WHERE id = ${transfer.id}::uuid`)).toMatchObject({ code: '42501', message: expect.stringMatching(/permission denied/u) });
    expect(await run(sql`UPDATE public.inventory_transfers SET from_location_id = ${back}::uuid WHERE id = ${transfer.id}::uuid`)).toMatchObject({ code: '42501' });
    expect(await run(sql`UPDATE public.inventory_transfers SET status = 'concluida', version = version + 5 WHERE id = ${transfer.id}::uuid`))
      .toEqual({ code: '23514', message: 'INVENTORY_TRANSFER_TRANSITION_INVALID' });
    expect(await run(sql`UPDATE public.inventory_transfers SET status = 'rascunho', version = version + 1 WHERE id = ${transfer.id}::uuid`))
      .toEqual({ code: '23514', message: 'INVENTORY_TRANSFER_TRANSITION_INVALID' });
    expect(await run(sql`UPDATE public.inventory_blocks SET reason = 'outro' WHERE tenant_id = ${A.tenantId}`)).toMatchObject({ code: '42501' });
    // O dono da tabela também não apaga a transferência (gatilho), nem muda a linha.
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect((await errorOf(admin.query('DELETE FROM public.inventory_transfers WHERE id = $1', [transfer.id])))?.message).toBe('INVENTORY_TRANSFER_NO_DELETE');
    } finally {
      await admin.query('ROLLBACK');
    }
    await admin.query('BEGIN');
    try {
      await adminCompanyScope(admin, A, true);
      expect((await errorOf(admin.query('UPDATE public.inventory_transfer_items SET quantity = 9 WHERE transfer_id = $1', [transfer.id])))?.message).toBe('INVENTORY_TRANSFER_ITEM_APPEND_ONLY');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('FIX-F5-O3 (B5): o CHECK de idempotência do bloqueio exige chave E hash juntos (chave sem hash ou hash sem chave → 23514)', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Bloqueio chave B5' });
    await post([entry(product, 1_000, 100)]);
    for (const [key, sha] of [[KEY('so-chave'), null], [null, 'a'.repeat(64)]] as const) {
      await admin.query('BEGIN');
      try {
        await adminCompanyScope(admin, A, true);
        // Os gatilhos ficam de fora só nesta transação desfeita: o que se prova aqui é o CHECK.
        await admin.query('ALTER TABLE public.inventory_blocks DISABLE TRIGGER USER');
        const failure = await errorOf(admin.query(`INSERT INTO public.inventory_blocks (tenant_id, company_id, location_id, product_id, quantity, reason, idempotency_key, request_sha256, created_by)
          VALUES ($1, $2, $3, $4, 1, 'B5 SINTETICO', $5, $6, 'teste')`, [A.tenantId, A.companyId, main, product, key, sha])) as { code?: string; constraint?: string } | null;
        expect([failure?.code, failure?.constraint], String(key)).toEqual(['23514', 'inventory_blocks_idempotency_check']);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  });

  it('FIX-F5-O3 (B2): página além do fim devolve o TOTAL certo (reservas, bloqueios, transferências, saldos e lotes), não 0', async () => {
    const product = await createCatalogProduct(admin, A, { name: 'Total da página B2' });
    await post([entry(product, 5_000, 500)]);
    const reservations = new InventoryReservationService<LedgerSqlClient>(new PostgresInventoryHoldRepository());
    await inTx((tx) => reservations.reserve(tx, A, ACTOR, reserveInput(product, 1_000)));
    await draft(main, back, [{ productId: product, qtyMilli: 500 }]);
    const holds = new PostgresInventoryHoldRepository();
    const transferRepository = new PostgresTransferRepository();
    const ledgerRepository = new PostgresStockLedgerRepository();
    const lotRepository = new PostgresLotRepository();
    const pages = async (offset: number) => inTx(async (tx) => ({
      reservations: (await holds.listReservations(tx, A, { locationIds: [main], limit: 1, offset })).total,
      blocks: (await holds.listBlocks(tx, A, { locationIds: [main], limit: 1, offset })).total,
      transfers: (await transferRepository.list(tx, A, { locationIds: [main, back], limit: 1, offset })).total,
      balances: (await ledgerRepository.listBalances(tx, A, { locationIds: [main], limit: 1, offset })).total,
      lots: (await lotRepository.listLotBalances(tx, A, { locationIds: [main], limit: 1, offset })).total,
    }));
    const first = await pages(0);
    expect(first.reservations).toBeGreaterThan(0);
    expect(first.transfers).toBeGreaterThan(0);
    expect(first.balances).toBeGreaterThan(0);
    expect(await pages(100_000)).toEqual(first);
  });

  /* ------------------------------------------------------------------------------------------------
   * Migração e conferência final
   * ---------------------------------------------------------------------------------------------- */

  /** Retrato do catálogo do que a migração toca: colunas, restrições, índices, gatilhos, políticas, RLS, ACL e funções. */
  async function catalog(): Promise<string> {
    const { rows } = await admin.query<{ item: string }>(`
      SELECT 'col:' || c.relname || '.' || a.attname || ':' || pg_catalog.format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull || ':' || COALESCE(a.attacl::text, '') AS item
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items') AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT 'con:' || conrelid::regclass::text || ':' || conname || ':' || pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint
       WHERE conrelid::regclass::text IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items')
      UNION ALL SELECT 'idx:' || indexname || ':' || indexdef FROM pg_catalog.pg_indexes WHERE schemaname = 'public' AND tablename IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items')
      UNION ALL SELECT 'trg:' || tgrelid::regclass::text || ':' || tgname || ':' || tgenabled::text FROM pg_catalog.pg_trigger
       WHERE NOT tgisinternal AND tgrelid::regclass::text IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items')
      UNION ALL SELECT 'pol:' || polrelid::regclass::text || ':' || polname || ':' || polcmd::text FROM pg_catalog.pg_policy
       WHERE polrelid::regclass::text IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items')
      UNION ALL SELECT 'rel:' || relname || ':' || relrowsecurity || ':' || relforcerowsecurity || ':' || COALESCE(relacl::text, '') FROM pg_catalog.pg_class
       WHERE relnamespace = 'public'::regnamespace AND relname IN ('inventory_blocks', 'inventory_transfers', 'inventory_transfer_items')
      UNION ALL SELECT 'fn:' || p.oid::regprocedure::text || ':' || p.prosecdef || ':' || COALESCE(p.proconfig::text, '') || ':' || COALESCE(p.proacl::text, '') || ':' || md5(p.prosrc)
        FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'dz23_private'::regnamespace AND p.proname LIKE 'f5_inventory_transfer%'
      ORDER BY 1`);
    return rows.map((row) => row.item).join('\n');
  }

  it('migração: o down recusa fora de transação e com dado; ciclo up → down → up (numa transação desfeita no fim) volta o catálogo letra por letra', async () => {
    // psql sem BEGIN (cada comando na sua transação): recusa antes de mudar qualquer coisa.
    expect((await runDownStatementByStatement(admin, downSql)).message).toBe('DZ23_F5_TRANSFERENCIAS_DOWN_NOT_IN_TRANSACTION');
    // O arquivo inteiro numa mensagem só é uma transação só: passa da guarda e para na recusa de dado (nada muda).
    expect((await runDownInSingleMessage(admin, downSql))?.message).toMatch(/^DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_transfers:/u);
    const before = await catalog();
    expect(before).toContain('col:inventory_blocks.idempotency_key:text');
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      expect((await errorOf(admin.query(downSql)))?.message).toMatch(/^DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_transfers:/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      // Dentro desta transação (desfeita no fim) os dados que o down recusaria saem antes.
      await admin.query('ALTER TABLE public.inventory_transfer_items DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.inventory_transfers DISABLE TRIGGER USER');
      await admin.query('DELETE FROM public.inventory_transfer_items');
      await admin.query('DELETE FROM public.inventory_transfers');
      await admin.query('ALTER TABLE public.inventory_transfers ENABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.inventory_transfer_items ENABLE TRIGGER USER');
      await admin.query('SAVEPOINT bloqueio');
      expect((await errorOf(admin.query(downSql)))?.message).toMatch(/^DZ23_F5_TRANSFERENCIAS_DOWN_HAS_ROWS:inventory_blocks:/u);
      await admin.query('ROLLBACK TO SAVEPOINT bloqueio');
      await admin.query('ALTER TABLE public.inventory_blocks DISABLE TRIGGER trg_inventory_blocks_append_only');
      await admin.query('DELETE FROM public.inventory_blocks WHERE idempotency_key IS NOT NULL');
      await admin.query('ALTER TABLE public.inventory_blocks ENABLE TRIGGER trg_inventory_blocks_append_only');
      await admin.query(downSql);
      const gone = await admin.query<{ t: string | null; c: string | null; fn: string | null }>(`SELECT to_regclass('public.inventory_transfers')::text AS t,
        (SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'inventory_blocks' AND column_name = 'idempotency_key') AS c,
        to_regprocedure('dz23_private.f5_inventory_transfers_guard()')::text AS fn`);
      expect(gone.rows[0]).toEqual({ t: null, c: null, fn: null });
      // Depois do down, o bloqueio volta a ser o da F5-B1 (nenhuma sobra da B4 no catálogo).
      const afterDown = await catalog();
      expect(afterDown).not.toMatch(/idempotency_key|request_sha256|inventory_transfer|f5_inventory_transfer/u);
      await admin.query(upSql);
      expect(await catalog()).toBe(before);
      const back2 = await admin.query<{ t: string | null; c: string | null; rls: boolean }>(`SELECT to_regclass('public.inventory_transfers')::text AS t,
        (SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'inventory_blocks' AND column_name = 'idempotency_key') AS c,
        (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.inventory_transfers'::regclass) AS rls`);
      expect(back2.rows[0]).toEqual({ t: 'inventory_transfers', c: 'idempotency_key', rls: true });
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await admin.query<{ t: string | null }>("SELECT to_regclass('public.inventory_transfers')::text AS t")).rows[0]!.t).toBe('inventory_transfers');
  });

  it('a conferência dos saldos (7 fórmulas, inclusive reservado e bloqueado) acha zero divergência no fim', async () => {
    expect(await divergences(A)).toEqual([]);
    expect(await divergences(B)).toEqual([]);
  });
});
