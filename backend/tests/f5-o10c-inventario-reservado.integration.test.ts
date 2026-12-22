import { randomUUID } from 'node:crypto';

import { Client } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryCountService, postgresCountBackend } from '../api/src/inventory/counts/index.js';
import { PostgresStockLedgerRepository, StockLedgerService, findDivergences, PostgresInventoryReconciliationSource } from '../api/src/inventory/ledger/index.js';
import { InventoryBlockService } from '../api/src/inventory/reservations/block.service.js';
import { postgresBlindCounts } from '../api/src/plugins/inventory-v2.js';
import { PostgresInventoryHoldRepository } from '../api/src/inventory/reservations/reservation.repository.js';
import { InventoryReservationService } from '../api/src/inventory/reservations/reservation.service.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { TODA_A_EMPRESA } from './helpers/inventory-access.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { LedgerSqlClient, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * FIX-O10C (revisão 1B-M-02; ADR-0007 §2.8, linhas ~340-342) no Postgres real (banco descartável dz23_o10c, dz23_app com RLS):
 *   - RESERVADO: 10 em mãos, 8 reservados por uma OS, a contagem acha 5 (falta 5, disponível 2). A revisão avisa ANTES de
 *     aprovar, apontando a linha (disponível, reservado e quanto da falta cai na reserva); aprovar recusa com 409
 *     INVENTORY_COUNT_SHORTAGE_RESERVED dizendo quem reservou — nada lançado, saldo intacto, nunca negativo. Liberada a
 *     reserva, o mesmo inventário aprova e o saldo fica 5.
 *   - BLOQUEADO: "descartar mercadoria bloqueada = liberar e lançar o ajuste na mesma operação". 10 em mãos, 10 bloqueadas
 *     (avaria), contagem 0 → a aprovação libera o bloqueio e lança a falta numa transação; 10 em mãos, 6 bloqueadas, contagem
 *     2 → falta 8 (4 do disponível + 4 do bloqueado): libera o bloqueio de 6 e bloqueia de novo os 2 que sobraram avariados.
 *   - No fim a conferência dos saldos não acha divergência (em mãos ≥ reservado + bloqueado; empresa = Σ depósitos).
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const COUNTER = 'estoquista-o10c';
const APPROVER = 'gerente-o10c';
const KEY = (label: string) => `chave-o10c-inv-${label}-${randomUUID()}`;
type Failure = { code?: string; statusCode?: number; message: string; details?: Record<string, unknown> };
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as Failure);

describeWithDatabase('FIX-O10C 1B-M-02: inventário com falta sobre reservado ou bloqueado (PostgreSQL)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  const ledger = new StockLedgerService<LedgerSqlClient>(new PostgresStockLedgerRepository(), { today: () => '2026-12-13' });
  const holdRepository = new PostgresInventoryHoldRepository();
  const reservations = new InventoryReservationService<LedgerSqlClient>(holdRepository, { now: () => new Date('2026-12-13T12:00:00.000Z') });
  const blocks = new InventoryBlockService<LedgerSqlClient>(holdRepository, { now: () => new Date('2026-12-13T12:00:00.000Z') });
  let counts: InventoryCountService<LedgerSqlClient>;
  let A: EstoqueScope;
  let main = '';
  const events: AuditEvent[] = [];

  const inTx = <T>(work: (tx: LedgerSqlClient) => Promise<T>) => database.withTenantScope(A, work);
  const entry = (productId: string, qtyMilli: number, valueCents: number): StockMovementRequest => {
    const key = `e:${randomUUID()}`;
    return { kind: 'purchase_receipt', productId, locationId: main, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO' };
  };
  const ctx = (actorId: string): InventoryActorContext => ({ scope: A, actorId, audit: async (event) => { events.push(event); } });
  async function balance(productId: string) {
    await adminCompanyScope(admin, A);
    const { rows } = await admin.query<{ on_hand: string; reserved: string; blocked: string }>(
      `SELECT on_hand::text AS on_hand, reserved::text AS reserved, blocked::text AS blocked FROM public.inventory_location_balances
        WHERE tenant_id = $1 AND company_id = $2 AND location_id = $3::uuid AND product_id = $4::uuid AND lot_id IS NULL`, [A.tenantId, A.companyId, main, productId]);
    const row = rows[0]!;
    return { onHand: Number(row.on_hand), reserved: Number(row.reserved), blocked: Number(row.blocked) };
  }
  async function stocked(name: string, qtyMilli: number) {
    const productId = await createCatalogProduct(admin, A, { name });
    await inTx((tx) => ledger.post(tx, A, 'semeio', [entry(productId, qtyMilli, qtyMilli)]));
    return productId;
  }
  async function countAndClose(productId: string, qtyMilli: number) {
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [productId] }, KEY('abre'), TODA_A_EMPRESA);
    await counts.recordCount(ctx(COUNTER), count.id, [{ productId, lotId: null, qtyMilli }], TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    return count.id;
  }

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000' })));
    counts = new InventoryCountService<LedgerSqlClient>(postgresCountBackend(database));
    const created = await createTenantWithCompanies(admin, 'o10c-inventario', 1);
    [A] = created.scopes as [EstoqueScope];
  }, 120_000);

  // Um depósito por cenário (um inventário ativo por depósito: um cenário que falhe não trava o próximo).
  beforeEach(async () => {
    await adminCompanyScope(admin, A);
    main = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O10C', 'teste:o10c') RETURNING id::text AS id",
      [A.tenantId, A.companyId, `INV-${randomUUID().slice(0, 6).toUpperCase()}`])).rows[0]!.id;
  });

  afterAll(async () => {
    await database?.shutdown();
    await admin.end();
  });

  it('10 em mãos, 8 reservados por OS, contagem 5: a revisão avisa a linha; aprovar → 409 com quem reservou; liberada a reserva, aprova', async () => {
    const productId = await stocked('Peça SINTETICO reservada', 10_000);
    const orderId = randomUUID();
    await inTx((tx) => reservations.reserveMany(tx, A, 'tecnico-1', [{
      owner: { kind: 'ordem_servico', id: orderId, lineId: 'item-1' }, productId, locationId: main, lotId: null, qtyMilli: 8000, expiresAt: null, reason: 'OS SINTETICO',
    }]));
    const id = await countAndClose(productId, 5000);

    const review = await counts.review(A, id, TODA_A_EMPRESA);
    const line = review.lines.find((candidate) => candidate.productId === productId)!;
    expect(line).toMatchObject({ differenceMilli: -5000, direction: 'out' });
    expect(line.holds).toEqual({ availableQtyMilli: 2000, reservedQtyMilli: 8000, blockedQtyMilli: 0, releasesBlockedQtyMilli: 0, shortageOnReservedQtyMilli: 3000 });
    expect(review.reservedShortageLineIds).toEqual([line.lineId]);

    const refused = await errorOf(counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova'), approverCount: 2 }, TODA_A_EMPRESA));
    expect(refused).toMatchObject({ code: 'INVENTORY_COUNT_SHORTAGE_RESERVED', statusCode: 409 });
    expect(refused!.details).toMatchObject({ lines: [{ lineId: line.lineId, productId, shortageQtyMilli: 5000, availableQtyMilli: 2000, reservedQtyMilli: 8000,
      reservations: [{ ownerKind: 'ordem_servico', ownerId: orderId, qtyMilli: 8000 }] }] });
    // Nada lançado, nada negativo; o inventário continua em revisão.
    expect(await balance(productId)).toEqual({ onHand: 10, reserved: 8, blocked: 0 });
    expect((await counts.get(A, id, TODA_A_EMPRESA)).status).toBe('em_revisao');

    // O dono da reserva libera (a OS mudou a peça, por exemplo): o MESMO inventário aprova (a prévia não mudou).
    await inTx((tx) => reservations.release(tx, A, 'tecnico-1', { kind: 'ordem_servico', id: orderId }, 'Peça não será usada SINTETICO'));
    const approved = await counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova-2'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements.map((movement) => [movement.direction, movement.qtyMilli])).toEqual([['out', 5000]]);
    expect(await balance(productId)).toEqual({ onHand: 5, reserved: 0, blocked: 0 });
  });

  it('10 em mãos, 10 bloqueadas (avaria), contagem 0: aprovar libera o bloqueio e lança a falta na mesma transação', async () => {
    const productId = await stocked('Peça SINTETICO avariada', 10_000);
    const { block } = await inTx((tx) => blocks.block(tx, A, 'gerente-o10c', { productId, locationId: main, lotId: null, qtyMilli: 10_000, reason: 'Avaria SINTETICO' },
      KEY('bloqueia'), () => true));
    const id = await countAndClose(productId, 0);
    const review = await counts.review(A, id, TODA_A_EMPRESA);
    const line = review.lines.find((candidate) => candidate.productId === productId)!;
    expect(line.holds).toEqual({ availableQtyMilli: 0, reservedQtyMilli: 0, blockedQtyMilli: 10_000, releasesBlockedQtyMilli: 10_000, shortageOnReservedQtyMilli: 0 });
    expect(review.reservedShortageLineIds).toEqual([]);
    events.length = 0;
    const approved = await counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements.map((movement) => [movement.direction, movement.qtyMilli])).toEqual([['out', 10_000]]);
    expect(await balance(productId)).toEqual({ onHand: 0, reserved: 0, blocked: 0 });
    // O bloqueio ganhou a linha de liberação (só-inserção), com a trilha na mesma transação da aprovação.
    const released = await inTx((tx) => holdRepository.findRelease(tx, A, block.id));
    expect(released).toMatchObject({ releasesBlockId: block.id, qtyMilli: 10_000 });
    expect(events.map((event) => event.action)).toEqual(['inventory.block.release', 'inventory.count.approve']);
  });

  it('10 em mãos, 6 bloqueadas, contagem 2: falta 8 = 4 do disponível + 4 do bloqueado; os 2 avariados que sobram continuam bloqueados', async () => {
    const productId = await stocked('Peça SINTETICO parcialmente avariada', 10_000);
    await inTx((tx) => blocks.block(tx, A, 'gerente-o10c', { productId, locationId: main, lotId: null, qtyMilli: 6000, reason: 'Avaria SINTETICO' }, KEY('bloqueia'), () => true));
    const id = await countAndClose(productId, 2000);
    const review = await counts.review(A, id, TODA_A_EMPRESA);
    expect(review.lines.find((candidate) => candidate.productId === productId)!.holds)
      .toEqual({ availableQtyMilli: 4000, reservedQtyMilli: 0, blockedQtyMilli: 6000, releasesBlockedQtyMilli: 4000, shortageOnReservedQtyMilli: 0 });
    events.length = 0;
    await counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(await balance(productId)).toEqual({ onHand: 2, reserved: 0, blocked: 2 });
    expect(events.map((event) => event.action)).toEqual(['inventory.block.release', 'inventory.block.create', 'inventory.count.approve']);
    const open = await inTx((tx) => holdRepository.listBlocks(tx, A, { locationIds: [main], productId, openOnly: true, limit: 10, offset: 0 }));
    expect(open.rows.map((row) => row.qtyMilli)).toEqual([2000]);
  });

  it('falta que cabe no disponível não mexe em reserva nem bloqueio (holds só informa)', async () => {
    const productId = await stocked('Peça SINTETICO comum', 10_000);
    await inTx((tx) => reservations.reserveMany(tx, A, 'tecnico-1', [{
      owner: { kind: 'manual', id: randomUUID(), lineId: 'l1' }, productId, locationId: main, lotId: null, qtyMilli: 3000, expiresAt: null, reason: 'Reserva SINTETICO',
    }]));
    const id = await countAndClose(productId, 8000);
    const review = await counts.review(A, id, TODA_A_EMPRESA);
    expect(review.lines.find((candidate) => candidate.productId === productId)!.holds)
      .toEqual({ availableQtyMilli: 7000, reservedQtyMilli: 3000, blockedQtyMilli: 0, releasesBlockedQtyMilli: 0, shortageOnReservedQtyMilli: 0 });
    await counts.approve(ctx(APPROVER), id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(await balance(productId)).toEqual({ onHand: 8, reserved: 3, blocked: 0 });
  });

  it('1B-B-04: a leitura das contagens cegas ativas (Postgres) acha a do depósito enquanto aberta e some depois de cancelada', async () => {
    const productId = await stocked('Peça SINTETICO contagem cega', 1000);
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [productId] }, KEY('abre-cega'), TODA_A_EMPRESA);
    expect(await inTx((tx) => postgresBlindCounts(tx, A, [main]))).toEqual([{ locationId: main, productIds: [productId] }]);
    await counts.cancel(ctx(APPROVER), count.id, 'Teste SINTETICO', TODA_A_EMPRESA);
    expect(await inTx((tx) => postgresBlindCounts(tx, A, [main]))).toEqual([]);
  });

  // JUNCAO-O11 (triagem O10, T2): a aprovação com falta sobre bloqueado cria os lotes novos das sobras (T2) ANTES de travar as
  // linhas de saldo das faltas (T5), na ordem da ADR-0007 §2.9 (T2 → T3 → T4 → T5). Antes o T2 vinha depois do T5.
  it('falta sobre bloqueado + sobra com lote novo: o lote novo (T2) é gravado antes da trava das linhas de saldo (T5)', async () => {
    const order: string[] = [];
    class SpyLedgerRepository extends PostgresStockLedgerRepository {
      override async insertLots(...args: Parameters<PostgresStockLedgerRepository['insertLots']>) { order.push('T2:insertLots'); return super.insertLots(...args); }
    }
    class SpyHoldRepository extends PostgresInventoryHoldRepository {
      override async lockBalances(...args: Parameters<PostgresInventoryHoldRepository['lockBalances']>) { order.push('T5:lockBalances'); return super.lockBalances(...args); }
    }
    const spied = new InventoryCountService<LedgerSqlClient>({ ...postgresCountBackend(database), ledgerRepository: new SpyLedgerRepository(), holds: new SpyHoldRepository() });
    const damaged = await stocked('Peça SINTETICO avariada T2', 10_000);
    await inTx((tx) => blocks.block(tx, A, 'gerente-o10c', { productId: damaged, locationId: main, lotId: null, qtyMilli: 10_000, reason: 'Avaria SINTETICO' }, KEY('bloqueia-t2'), () => true));
    const lotted = await createCatalogProduct(admin, A, { name: 'Peça SINTETICO com lote T2', tracksLots: true });
    const { count } = await counts.open(ctx(COUNTER), { locationId: main, blind: true, productIds: [damaged, lotted] }, KEY('abre-t2'), TODA_A_EMPRESA);
    await counts.recordCount(ctx(COUNTER), count.id, [{ productId: damaged, lotId: null, qtyMilli: 0 }, { productId: lotted, newLot: { code: 'NOVO-T2' }, qtyMilli: 1000 }], TODA_A_EMPRESA);
    await counts.close(ctx(COUNTER), count.id, TODA_A_EMPRESA);
    const review = await spied.review(A, count.id, TODA_A_EMPRESA);
    const approved = await spied.approve(ctx(APPROVER), count.id, { previewHash: review.previewHash, idempotencyKey: KEY('aprova-t2'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(approved.movements.map((movement) => [movement.direction, movement.qtyMilli]).sort()).toEqual([['in', 1000], ['out', 10_000]]);
    expect(order[0]).toBe('T2:insertLots');
    expect(order.indexOf('T2:insertLots')).toBeLessThan(order.indexOf('T5:lockBalances'));
    expect(await balance(damaged)).toEqual({ onHand: 0, reserved: 0, blocked: 0 });
  });

  // JUNCAO-O11 (triagem O10, T3): bloqueios e reservas lidos até esgotar (página forçada em 2 por injeção), e o 409 diz o total.
  it('3 bloqueios com página de 2: a aprovação libera os 3; 3 reservas com página de 2: o 409 lista as 3 e diz o total', async () => {
    const paged = new InventoryCountService<LedgerSqlClient>({ ...postgresCountBackend(database), holdsPageSize: 2 });
    const damaged = await stocked('Peça SINTETICO três bloqueios', 10_000);
    for (const label of ['b1', 'b2', 'b3']) {
      await inTx((tx) => blocks.block(tx, A, 'gerente-o10c', { productId: damaged, locationId: main, lotId: null, qtyMilli: 2000, reason: 'Avaria SINTETICO' }, KEY(label), () => true));
    }
    const blockedCount = await countAndClose(damaged, 0);
    const blockedReview = await paged.review(A, blockedCount, TODA_A_EMPRESA);
    await paged.approve(ctx(APPROVER), blockedCount, { previewHash: blockedReview.previewHash, idempotencyKey: KEY('aprova-t3a'), approverCount: 2 }, TODA_A_EMPRESA);
    expect(await balance(damaged)).toEqual({ onHand: 0, reserved: 0, blocked: 0 });

    // Outro depósito para o segundo cenário (um inventário ativo por depósito).
    await adminCompanyScope(admin, A);
    main = (await admin.query<{ id: string }>(
      "INSERT INTO public.inventory_locations (tenant_id, company_id, code, name, created_by) VALUES ($1, $2, $3, 'Depósito SINTETICO O10C T3', 'teste:o10c') RETURNING id::text AS id",
      [A.tenantId, A.companyId, `INV-${randomUUID().slice(0, 6).toUpperCase()}`])).rows[0]!.id;
    const reservedProduct = await stocked('Peça SINTETICO três reservas', 9000);
    const owners = [randomUUID(), randomUUID(), randomUUID()];
    for (const owner of owners) {
      await inTx((tx) => reservations.reserveMany(tx, A, 'tecnico-1', [{
        owner: { kind: 'ordem_servico', id: owner, lineId: 'item-1' }, productId: reservedProduct, locationId: main, lotId: null, qtyMilli: 3000, expiresAt: null, reason: 'OS SINTETICO',
      }]));
    }
    const reservedCount = await countAndClose(reservedProduct, 0);
    const reservedReview = await paged.review(A, reservedCount, TODA_A_EMPRESA);
    const refused = await errorOf(paged.approve(ctx(APPROVER), reservedCount, { previewHash: reservedReview.previewHash, idempotencyKey: KEY('aprova-t3b'), approverCount: 2 }, TODA_A_EMPRESA));
    expect(refused).toMatchObject({ code: 'INVENTORY_COUNT_SHORTAGE_RESERVED', statusCode: 409 });
    const line = (refused!.details as { lines: Array<{ reservations: Array<{ ownerId: string }>; reservationsTotal: number }> }).lines[0]!;
    expect(line.reservationsTotal).toBe(3);
    expect(line.reservations.map((reservation) => reservation.ownerId).sort()).toEqual([...owners].sort());
  });
  it('no fim, a conferência dos saldos não acha divergência', async () => {    expect(findDivergences(await new PostgresInventoryReconciliationSource(database).snapshot(A))).toEqual([]);
  });
});
