import { describe, expect, it } from 'vitest';

import { FinanceJobDegradedError } from '../api/src/scheduler/finance-job-degraded.js';
import {
  InMemoryInventoryHoldRepository, InventoryBlockService, InventoryReservationService, createExpiredReservationsJob, manualReservationOwner, runExpiredReservations,
} from '../api/src/inventory/reservations/index.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceJobContext } from '../api/src/scheduler/finance-worker.runtime.js';
import type { ReservationExpiryRuntime, ReserveInput } from '../api/src/inventory/reservations/index.js';

/*
 * F5-B4 (ADR-0007 §2.8): reserva e bloqueio em memória — disponível = em mãos − reservado − bloqueado, nunca negativo;
 * reservar a mesma linha do dono devolve a mesma reserva; liberar duas vezes não devolve em dobro; reserva expirada é
 * liberada uma vez (rotina idempotente, erro isolado por reserva, saúde degradada sem laço); bloqueio só-inserção
 * (liberar é linha nova, uma vez só). A interação com o `post` do razão (consumo, saída do bloqueado, corrida de duas
 * conexões) está em f5-transferencias.integration.test.ts (Postgres real). Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-b4', companyId: 'empresa-a' };
const other = { tenantId: 'tenant-b4', companyId: 'empresa-b' };
const P = '10000000-0000-4000-8000-0000000000b1';
const LOTTED = '10000000-0000-4000-8000-0000000000b2';
const SERVICE = '10000000-0000-4000-8000-0000000000b3';
const MAIN = '20000000-0000-4000-8000-0000000000b1';
const BACK = '20000000-0000-4000-8000-0000000000b2';
const LOT = '30000000-0000-4000-8000-0000000000b1';
const OLD_LOT = '30000000-0000-4000-8000-0000000000b2';
const ACTOR = 'user-estoque';
const NOW = new Date('2026-12-13T12:00:00.000Z');

function fixture(clock = { at: NOW }) {
  const memory = new InMemoryInventoryHoldRepository();
  for (const target of [scope, other]) {
    memory.seedProduct(target, { productId: P, name: 'Caneta azul' });
    memory.seedProduct(target, { productId: LOTTED, name: 'Iogurte', tracksLots: true, tracksExpiry: true });
    memory.seedProduct(target, { productId: SERVICE, name: 'Instalação', type: 'servico' });
    memory.seedLocation(target, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
    memory.seedLocation(target, { id: BACK, code: 'FUNDOS' });
    memory.seedLot(target, { id: LOT, productId: LOTTED, code: 'L-OK', expiresOn: '2027-03-01' });
    memory.seedLot(target, { id: OLD_LOT, productId: LOTTED, code: 'L-VENCIDO', expiresOn: '2026-12-01' });
  }
  memory.seedOnHand(scope, { locationId: MAIN, productId: P, lotId: null }, 10_000);
  memory.seedOnHand(scope, { locationId: MAIN, productId: LOTTED, lotId: LOT }, 4_000);
  memory.seedOnHand(scope, { locationId: MAIN, productId: LOTTED, lotId: OLD_LOT }, 2_000);
  const now = () => clock.at;
  const reservations = new InventoryReservationService<unknown>(memory, { now, today: () => '2026-12-13' });
  const blocks = new InventoryBlockService<unknown>(memory, { now });
  const events: AuditEvent[] = [];
  const audit = { audit: async (event: AuditEvent) => { events.push(event); } };
  const tx = <T>(work: (handle: unknown) => Promise<T>) => memory.transaction(work);
  const balance = (locationId = MAIN, productId = P, lotId: string | null = null) =>
    memory.balanceRows(scope).find((row) => row.locationId === locationId && row.productId === productId && row.lotId === lotId);
  return { memory, reservations, blocks, events, audit, tx, balance, clock };
}

const sale = (overrides: Partial<ReserveInput> = {}): ReserveInput => ({
  owner: { kind: 'venda', id: 'venda-0001', lineId: 'linha-1' }, productId: P, locationId: MAIN, lotId: null, qtyMilli: 3_000, expiresAt: null, ...overrides,
});
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; message: string; statusCode?: number; details?: Record<string, unknown> });
const visibleAll = () => true;
const KEY = (label: string) => `chave-b4-${label}-0123456789`;

describe('F5-B4: reserva (ReservationPort)', () => {
  it('reservar mais que o disponível → 409 INVENTORY_INSUFFICIENT_STOCK com o disponível, em português; nada gravado', async () => {
    const { reservations, tx, balance, memory } = fixture();
    const error = await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ qtyMilli: 10_001 }))));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { availableQtyMilli: 10_000, requestedQtyMilli: 10_001 } });
    expect(error!.message).toMatch(/^Disponível insuficiente para reservar Caneta azul no depósito PRINCIPAL: disponível 10,000, pedido 10,001\./u);
    expect(balance()).toMatchObject({ onHandMilli: 10_000, reservedMilli: 0, blockedMilli: 0 });
    expect(memory.reservationRows(scope)).toEqual([]);
  });

  it('disponível = em mãos − reservado − bloqueado: reserva e bloqueio somados nunca passam do em mãos', async () => {
    const { reservations, blocks, tx, balance } = fixture();
    await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ qtyMilli: 6_000 })));
    await tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 3_000, reason: 'Avaria SINTETICO' }, KEY('bloqueio'), visibleAll));
    expect(balance()).toMatchObject({ onHandMilli: 10_000, reservedMilli: 6_000, blockedMilli: 3_000 });
    const second = await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'ordem_servico', id: 'os-1', lineId: 'peca-1' }, qtyMilli: 1_001 }))));
    expect(second).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 1_000 } });
    const block = await errorOf(tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_001, reason: 'Avaria' }, KEY('bloqueio-2'), visibleAll)));
    expect(block).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 1_000 } });
    await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'ordem_servico', id: 'os-1', lineId: 'peca-1' }, qtyMilli: 1_000 })));
    expect(balance()).toMatchObject({ onHandMilli: 10_000, reservedMilli: 7_000, blockedMilli: 3_000 });
  });

  it('reservar duas vezes a mesma linha do dono devolve a mesma reserva; com outra quantidade → 409 INVENTORY_RESERVATION_CONFLICT', async () => {
    const { reservations, tx, balance, events, audit } = fixture();
    const first = await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale(), audit));
    const again = await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ reason: 'outro texto', expiresAt: '2026-12-20T12:00:00Z' }), audit));
    expect(first).toMatchObject({ replayed: false });
    expect(again).toEqual({ reservationId: first.reservationId, replayed: true });
    expect(balance()!.reservedMilli).toBe(3_000);
    expect(events.filter((event) => event.action === 'inventory.reservation.create')).toHaveLength(1);
    const conflict = await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ qtyMilli: 2_000 }))));
    expect(conflict).toMatchObject({ code: 'INVENTORY_RESERVATION_CONFLICT', statusCode: 409 });
  });

  it('várias linhas numa chamada: aplica na ordem, soma o reservado e falha inteira se uma linha não couber (nada fica)', async () => {
    const { reservations, tx, balance, memory } = fixture();
    const lines = [sale({ owner: { kind: 'venda', id: 'v-2', lineId: '1' }, qtyMilli: 4_000 }), sale({ owner: { kind: 'venda', id: 'v-2', lineId: '2' }, qtyMilli: 7_000 })];
    expect(await errorOf(tx((handle) => reservations.reserveMany(handle, scope, ACTOR, lines)))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 6_000 } });
    expect(memory.reservationRows(scope)).toEqual([]);
    expect(balance()!.reservedMilli).toBe(0);
    const ok = await tx((handle) => reservations.reserveMany(handle, scope, ACTOR, [lines[0]!, { ...lines[1]!, qtyMilli: 6_000 }]));
    expect(ok.map((result) => result.replayed)).toEqual([false, false]);
    expect(balance()!.reservedMilli).toBe(10_000);
  });

  it('liberar reserva duas vezes não devolve em dobro (o dono libera todas as linhas ou uma)', async () => {
    const { reservations, tx, balance, events, audit } = fixture();
    await tx((handle) => reservations.reserveMany(handle, scope, ACTOR, [
      sale({ owner: { kind: 'venda', id: 'v-3', lineId: '1' }, qtyMilli: 2_000 }), sale({ owner: { kind: 'venda', id: 'v-3', lineId: '2' }, qtyMilli: 1_000 }),
    ]));
    expect(await tx((handle) => reservations.release(handle, scope, ACTOR, { kind: 'venda', id: 'v-3', lineId: '2' }, 'Item removido', audit))).toBe(1);
    expect(balance()!.reservedMilli).toBe(2_000);
    expect(await tx((handle) => reservations.release(handle, scope, ACTOR, { kind: 'venda', id: 'v-3' }, 'Venda cancelada', audit))).toBe(1);
    expect(await tx((handle) => reservations.release(handle, scope, ACTOR, { kind: 'venda', id: 'v-3' }, 'Venda cancelada', audit))).toBe(0);
    expect(balance()!.reservedMilli).toBe(0);
    expect(events.filter((event) => event.action === 'inventory.reservation.release')).toHaveLength(2);
    // Liberada, a linha do dono pode reservar de novo (reserva nova).
    expect(await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 'v-3', lineId: '1' }, qtyMilli: 2_000 })))).toMatchObject({ replayed: false });
  });

  it('reserva manual pela rota: liberar por id duas vezes devolve a mesma sem baixar de novo; reserva de venda não se libera por id', async () => {
    const { reservations, tx, balance, memory } = fixture();
    const owner = manualReservationOwner(ACTOR, KEY('manual'));
    const { reservationId } = await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner, qtyMilli: 1_500 })));
    const first = await tx((handle) => reservations.releaseById(handle, scope, ACTOR, reservationId, 'Não precisa mais', visibleAll));
    const second = await tx((handle) => reservations.releaseById(handle, scope, ACTOR, reservationId, 'Não precisa mais', visibleAll));
    expect([first.released, second.released]).toEqual([true, false]);
    expect(second.reservation).toMatchObject({ id: reservationId, status: 'liberada' });
    expect(balance()!.reservedMilli).toBe(0);
    const { reservationId: saleId } = await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale()));
    expect(await errorOf(tx((handle) => reservations.releaseById(handle, scope, ACTOR, saleId, 'Tentativa', visibleAll)))).toMatchObject({ code: 'INVENTORY_RESERVATION_OWNED_BY_DOCUMENT' });
    // Unidade fora do alcance ou id de outra empresa: a mesma resposta do inexistente.
    expect(await errorOf(tx((handle) => reservations.releaseById(handle, scope, ACTOR, saleId, 'x', () => false)))).toMatchObject({ code: 'INVENTORY_RESERVATION_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(tx((handle) => reservations.releaseById(handle, other, ACTOR, saleId, 'x', visibleAll)))).toMatchObject({ code: 'INVENTORY_RESERVATION_NOT_FOUND', statusCode: 404 });
    expect(memory.reservationRows(other)).toEqual([]);
  });

  it('produto com lote exige o lote; lote vencido não se reserva; serviço e depósito inativo recusados; validade no passado → 422', async () => {
    const { reservations, tx, memory } = fixture();
    expect(await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ productId: LOTTED }))))).toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', statusCode: 422 });
    expect(await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ productId: LOTTED, lotId: OLD_LOT, qtyMilli: 1_000 }))))).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED' });
    expect(await tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ productId: LOTTED, lotId: LOT, qtyMilli: 1_000 })))).toMatchObject({ replayed: false });
    expect(await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 's', lineId: '1' }, productId: SERVICE }))))).toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_STOCKABLE' });
    expect(await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 'p', lineId: '1' }, expiresAt: '2026-12-13T11:59:59Z' })))))
      .toMatchObject({ code: 'INVENTORY_RESERVATION_EXPIRY_INVALID', statusCode: 422 });
    memory.deactivateLocation(scope, MAIN);
    expect(await errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 'i', lineId: '1' } }))))).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
  });

  it('mensagens em português (nenhuma palavra da lista em inglês)', async () => {
    const { reservations, blocks, tx } = fixture();
    const messages = (await Promise.all([
      errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ qtyMilli: 99_000 })))),
      errorOf(tx((handle) => reservations.reserve(handle, scope, ACTOR, sale({ productId: LOTTED })))),
      errorOf(tx((handle) => blocks.release(handle, scope, ACTOR, MAIN, { reason: 'x', idempotencyKey: KEY('nada') }, visibleAll))),
      errorOf(tx((handle) => reservations.release(handle, scope, ACTOR, { kind: 'pedido', id: 'x' }, 'x'))),
    ])).map((error) => error!.message);
    for (const message of messages) expect(message).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/iu);
  });
});

describe('F5-B4: bloqueio', () => {
  it('bloqueio reduz o disponível; liberar é linha nova, uma vez só (mesma chave repete; outra → 409); só-inserção', async () => {
    const { blocks, tx, balance, memory, events, audit } = fixture();
    const created = await tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 4_000, reason: 'Avaria SINTETICO' }, KEY('b1'), visibleAll, audit));
    expect(created).toMatchObject({ replayed: false, block: { qtyMilli: 4_000, release: null } });
    expect(balance()!.blockedMilli).toBe(4_000);
    const again = await tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 4_000, reason: 'outro texto' }, KEY('b1'), visibleAll));
    expect(again).toMatchObject({ replayed: true, block: { id: created.block.id } });
    expect(await errorOf(tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, reason: 'x' }, KEY('b1'), visibleAll))))
      .toMatchObject({ code: 'INVENTORY_IDEMPOTENCY_CONFLICT' });
    const released = await tx((handle) => blocks.release(handle, scope, ACTOR, created.block.id, { reason: 'Conferido', idempotencyKey: KEY('l1') }, visibleAll, audit));
    expect(released).toMatchObject({ replayed: false, block: { id: created.block.id, release: { reason: 'Conferido' } } });
    expect(balance()!.blockedMilli).toBe(0);
    const repeat = await tx((handle) => blocks.release(handle, scope, ACTOR, created.block.id, { reason: 'Conferido', idempotencyKey: KEY('l1') }, visibleAll));
    expect(repeat).toMatchObject({ replayed: true });
    expect(await errorOf(tx((handle) => blocks.release(handle, scope, ACTOR, created.block.id, { reason: 'De novo', idempotencyKey: KEY('l2') }, visibleAll))))
      .toMatchObject({ code: 'INVENTORY_BLOCK_ALREADY_RELEASED', statusCode: 409 });
    expect(balance()!.blockedMilli).toBe(0);
    const rows = memory.blockRows(scope);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.releasesBlockId === created.block.id)).toMatchObject({ qtyMilli: 4_000, idempotencyKey: KEY('l1') });
    expect(events.map((event) => event.action)).toEqual(['inventory.block.create', 'inventory.block.release']);
    // A liberação não é um bloqueio (não se libera a liberação).
    const releaseRow = rows.find((row) => row.releasesBlockId !== null)!;
    expect(await errorOf(tx((handle) => blocks.release(handle, scope, ACTOR, releaseRow.id, { reason: 'x', idempotencyKey: KEY('l3') }, visibleAll)))).toMatchObject({ code: 'INVENTORY_BLOCK_NOT_FOUND' });
  });

  it('lote vencido pode ser bloqueado (descarte); depósito de unidade fora do alcance → 404 igual ao inexistente', async () => {
    const { blocks, tx, balance } = fixture();
    await tx((handle) => blocks.block(handle, scope, ACTOR, { productId: LOTTED, locationId: MAIN, lotId: OLD_LOT, qtyMilli: 2_000, reason: 'Vencido, para descarte' }, KEY('venc'), visibleAll));
    expect(balance(MAIN, LOTTED, OLD_LOT)).toMatchObject({ onHandMilli: 2_000, blockedMilli: 2_000 });
    expect(await errorOf(tx((handle) => blocks.block(handle, scope, ACTOR, { productId: P, locationId: MAIN, lotId: null, qtyMilli: 1, reason: 'x' }, KEY('fora'), () => false))))
      .toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
  });
});

describe('F5-B4: rotina reservas-expiradas', () => {
  /** O serviço de verdade, com uma falha sintética nas reservas escolhidas (erro isolado por reserva). */
  class FailingReservations extends InventoryReservationService<unknown> {
    constructor(fx: ReturnType<typeof fixture>, private readonly failOn: Set<string>) {
      super(fx.memory, { now: () => fx.clock.at, today: () => '2026-12-13' });
    }

    override async expireOne(...args: Parameters<InventoryReservationService<unknown>['expireOne']>): Promise<boolean> {
      if (this.failOn.has(args[3])) throw Object.assign(new Error('falha sintética'), { code: 'FALHA_SINTETICA' });
      return super.expireOne(...args);
    }
  }

  function runtimeOf(fx: ReturnType<typeof fixture>, failOn: Set<string> = new Set()): ReservationExpiryRuntime<unknown> {
    return {
      repository: fx.memory,
      service: new FailingReservations(fx, failOn),
      runInScope: (_scope, work) => fx.memory.transaction(work),
      audit: () => async (event) => { fx.events.push(event); },
    };
  }

  it('reserva expirada é liberada uma vez (rotina repetida não devolve em dobro; relógio injetado)', async () => {
    const fx = fixture();
    const { reservationId } = await fx.tx((handle) => fx.reservations.reserve(handle, scope, ACTOR, sale({ qtyMilli: 2_500, expiresAt: '2026-12-13T13:00:00Z' })));
    await fx.tx((handle) => fx.reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 'v-sem', lineId: '1' }, qtyMilli: 500 })));
    expect(await runExpiredReservations(runtimeOf(fx), scope, new Date('2026-12-13T12:59:59Z'))).toMatchObject({ due: 0, expired: 0 });
    const report = await runExpiredReservations(runtimeOf(fx), scope, new Date('2026-12-13T13:00:01Z'));
    expect(report).toMatchObject({ due: 1, expired: 1, skipped: 0, failed: [], more: false });
    expect(fx.balance()!.reservedMilli).toBe(500);
    expect(fx.memory.reservationRows(scope).find((row) => row.id === reservationId)).toMatchObject({ status: 'expirada', releasedAt: '2026-12-13T13:00:01.000Z' });
    expect(await runExpiredReservations(runtimeOf(fx), scope, new Date('2026-12-13T14:00:00Z'))).toMatchObject({ due: 0, expired: 0 });
    // Chamada direta repetida (corrida com outra rodada): nada muda.
    expect(await fx.tx((handle) => fx.reservations.expireOne(handle, scope, 'sistema', reservationId, new Date('2026-12-13T14:00:00Z')))).toBe(false);
    expect(fx.balance()!.reservedMilli).toBe(500);
    expect(fx.events.filter((event) => event.action === 'inventory.reservation.expired')).toHaveLength(1);
  });

  it('erro de uma reserva não para as outras; a rotina degrada a saúde (FinanceJobDegradedError) sem laço', async () => {
    const fx = fixture();
    const ids: string[] = [];
    for (const line of ['1', '2', '3']) {
      ids.push((await fx.tx((handle) => fx.reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'venda', id: 'v-exp', lineId: line }, qtyMilli: 1_000, expiresAt: '2026-12-13T12:30:00Z' })))).reservationId);
    }
    const failing = new Set([ids[1]!]);
    const report = await runExpiredReservations(runtimeOf(fx, failing), scope, new Date('2026-12-13T13:00:00Z'));
    expect(report).toMatchObject({ due: 3, expired: 2, failed: [{ reservationId: ids[1], code: 'FALHA_SINTETICA' }] });
    expect(fx.balance()!.reservedMilli).toBe(1_000);
    const job = createExpiredReservationsJob(() => runtimeOf(fx, failing));
    const ctx = { now: new Date('2026-12-13T13:00:00Z'), scope: { ...scope }, timeZone: 'America/Sao_Paulo', today: '2026-12-13' } as unknown as FinanceJobContext;
    const error = await job.run(ctx).then(() => null, (failure: unknown) => failure);
    expect(error).toBeInstanceOf(FinanceJobDegradedError);
    expect(error).toMatchObject({ code: 'INVENTORY_RESERVATION_EXPIRY_DEGRADED' });
    // Sem a falha, a próxima rodada termina e expira a que faltou.
    expect(await createExpiredReservationsJob(() => runtimeOf(fx)).run(ctx)).toEqual({ processed: 1, failed: 0 });
    expect(fx.balance()!.reservedMilli).toBe(0);
  });

  it('teto por rodada: só `limit` reservas; o resto fica para a próxima (more = true)', async () => {
    const fx = fixture();
    for (const line of ['1', '2', '3']) {
      await fx.tx((handle) => fx.reservations.reserve(handle, scope, ACTOR, sale({ owner: { kind: 'manual', id: 'm', lineId: line }, qtyMilli: 100, expiresAt: '2026-12-13T12:10:00Z' })));
    }
    expect(await runExpiredReservations(runtimeOf(fx), scope, new Date('2026-12-13T13:00:00Z'), 2)).toMatchObject({ due: 2, expired: 2, more: true });
    expect(await runExpiredReservations(runtimeOf(fx), scope, new Date('2026-12-13T13:00:00Z'), 2)).toMatchObject({ due: 1, expired: 1, more: false });
  });
});
