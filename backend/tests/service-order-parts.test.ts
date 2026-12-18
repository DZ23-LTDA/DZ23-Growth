import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import { InventoryLedgerError } from '../api/src/inventory/ledger/index.js';
import { ServiceOrderError, pieceSignature } from '../api/src/service-orders/index.js';
import { createExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';
import { syntheticPng } from './helpers/service-order-sintetico.js';

import type { ServiceOrderInput, ServiceOrderItemInput } from '../api/src/service-orders/index.js';
import type { ExecucaoMemoria } from './helpers/service-order-execucao-memoria.js';

/*
 * F5-E3 (REQ-F5-086; ADR-0007 §2.5, §2.8, §2.9): peças da OS no estoque, com o razão REAL da B2 em memória (a conta do
 * custo médio é a de produção) e a porta de reservas (dublê da B4 no mesmo estado). Valores fechados à mão:
 *   - 10,000 a R$ 100,00 + 10,000 a R$ 120,00 → posição 20,000 / 22000; a OS consome 5,000 → 22000 × 5 / 20 = 5500;
 *   - cancelar depois de concluir → +5500 (valor exato) e a posição volta a 20,000 / 22000;
 *   - 3,000 a R$ 10,00 consumidos (1000); devoluções de 1,000 → 333 + 333 + 334 (a última leva o resto).
 */
const scope = { tenantId: 'inquilino-e3', companyId: 'empresa-e3' };
const customer = randomUUID();
const location = randomUUID();
let env: ExecucaoMemoria;
let seq = 0;
const key = (label: string) => `chave-e3-pecas-${label}-${String(++seq).padStart(4, '0')}`;

async function errorOf(promise: Promise<unknown>): Promise<{ code?: string; status?: number; details?: Record<string, unknown> }> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceOrderError || error instanceof InventoryLedgerError) return { code: error.code, status: error.statusCode, details: error.details };
    throw error;
  }
  return { code: 'NO_ERROR' };
}

const piece = (productId: string, qtyMilli: number, extra: Partial<ServiceOrderItemInput> = {}) => ({
  kind: 'peca' as const, productId, description: 'Peça SINTETICO', qtyMilli, unitPriceCents: 2500, locationId: location, ...extra,
});

async function openOrder(items: ServiceOrderInput['items']) {
  return (await env.module.orders.open(env.ctx(), { customerPartyId: customer, technicianMemberId: 'tecnico-1', reportedIssue: 'Não liga SINTETICO', items }, key('abrir'))).order;
}

const company = (productId: string) => env.ledgerRepository.companyRow(scope, productId);
const balance = (productId: string, lotId: string | null = null) =>
  env.ledgerRepository.balanceRows(scope).find((row) => row.productId === productId && row.locationId === location && row.lotId === lotId);
const consumeMovements = (orderId: string) => env.ledgerRepository.movements(scope).filter((row) => row.originId === orderId);

async function toExecution(orderId: string) {
  return (await env.module.orders.transition(env.ctx(), orderId, 'em_execucao')).order;
}

async function conclude(orderId: string) {
  await env.module.orders.transition(env.ctx(), orderId, 'aguardando_aceite');
  return (await env.module.orders.transition(env.ctx(), orderId, 'concluida')).order;
}

describe('F5-E3: peças da OS no estoque (reserva, consumo, estorno e devolução)', () => {
  let product: string;

  beforeEach(async () => {
    env = createExecucaoMemoria(scope);
    env.addCustomer(customer);
    env.addLocation({ id: location, code: 'PRINCIPAL', isDefaultForSales: true });
    product = randomUUID();
    env.addProduct({ productId: product, name: 'Rolamento SINTETICO' });
    await env.seedStock({ productId: product, locationId: location, qtyMilli: 10_000, valueCents: 10_000 });
    await env.seedStock({ productId: product, locationId: location, qtyMilli: 10_000, valueCents: 12_000 });
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: false });
  });

  it('em execução reserva as peças; sem saldo → 409 com o produto e a OS continua aberta', async () => {
    const order = await openOrder([piece(product, 2000)]);
    const running = await toExecution(order.id);
    expect(running.status).toBe('em_execucao');
    const [reservation] = env.reservations.active(scope, order.id);
    expect(reservation).toMatchObject({ ownerKind: 'ordem_servico', ownerId: order.id, productId: product, locationId: location, lotId: null, qtyMilli: 2000 });
    expect(reservation!.ownerLineId).toBe(`${order.items[0]!.id}:${pieceSignature(product, location, 2000)}`);
    expect(balance(product)).toMatchObject({ onHandMilli: 20_000, reservedMilli: 2000 });

    const greedy = await openOrder([piece(product, 18_001)]);
    const refused = await errorOf(env.module.orders.transition(env.ctx(), greedy.id, 'em_execucao'));
    expect(refused).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', status: 409 });
    expect(refused.details).toMatchObject({ productId: product, availableQtyMilli: 18_000, requestedQtyMilli: 18_001 });
    expect((await env.module.orders.get(env.ctx(), greedy.id)).status).toBe('aberta');
    expect(env.reservations.active(scope, greedy.id)).toEqual([]);
  });

  it('concluir consome as peças pelo custo médio, consumindo a reserva dentro do post, e liga o movimento ao item', async () => {
    const order = await openOrder([piece(product, 5000)]);
    await toExecution(order.id);
    const done = await conclude(order.id);
    expect(done.status).toBe('concluida');
    const [consumed] = consumeMovements(order.id);
    expect(consumed).toMatchObject({ kind: 'service_order_consume', qtyMilli: -5000, valueCents: -5500, originKind: 'ordem_servico', originLineId: order.items[0]!.id });
    expect(consumed!.effectKey).toBe(`os-consume:${order.id}:${order.items[0]!.id}`);
    expect(company(product)).toMatchObject({ qtyMilli: 15_000, valueCents: 16_500 });
    expect(balance(product)).toMatchObject({ onHandMilli: 15_000, reservedMilli: 0 });
    expect(env.reservations.active(scope, order.id)).toEqual([]);
    const summary = await env.execution.parts.list(env.ctx(), order.id, true);
    expect(summary.movements).toEqual([expect.objectContaining({ itemId: order.items[0]!.id, movementId: consumed!.id, kind: 'consumo', qtyMilli: 5000, valueCents: 5500 })]);
    // Quem não vê custo (R-F5-08) recebe a quantidade sem o valor.
    expect((await env.execution.parts.list(env.ctx(), order.id, false)).movements[0]).not.toHaveProperty('valueCents');
  });

  it('o aceite do cliente também conclui e consome (a conclusão pelo aceite passa pelo mesmo gancho)', async () => {
    await env.module.orders.updateSettings(env.ctx(), { acceptanceRequired: true });
    const order = await openOrder([piece(product, 1000)]);
    await toExecution(order.id);
    await env.module.orders.transition(env.ctx(), order.id, 'aguardando_aceite');
    const preview = await env.module.acceptance.preview(env.ctx(), order.id);
    const accepted = await env.module.acceptance.accept(env.ctx(), order.id, { signerName: 'Cliente SINTETICO', signaturePng: syntheticPng('e3'), contentSha256: preview.contentSha256 });
    expect(accepted.order.status).toBe('concluida');
    expect(consumeMovements(order.id).map((row) => [row.kind, row.qtyMilli, row.valueCents])).toEqual([['service_order_consume', -1000, -1100]]);
  });

  it('cancelar depois de concluir estorna pelo valor exato, uma vez só', async () => {
    const order = await openOrder([piece(product, 5000)]);
    await toExecution(order.id);
    await conclude(order.id);
    const cancelled = await env.module.orders.cancel(env.ctx(), order.id, { reason: 'Cliente desistiu SINTETICO' });
    expect(cancelled.order.status).toBe('cancelada');
    const [consumed, reversal] = consumeMovements(order.id);
    expect(reversal).toMatchObject({ kind: 'service_order_reversal', qtyMilli: 5000, valueCents: 5500, reversesMovementId: consumed!.id });
    expect(company(product)).toMatchObject({ qtyMilli: 20_000, valueCents: 22_000 });
    expect((await env.execution.parts.list(env.ctx(), order.id, true)).movements.map((row) => [row.kind, row.valueCents])).toEqual([['consumo', 5500], ['estorno', 5500]]);
    // A OS cancelada é final: não há segundo estorno.
    expect((await errorOf(env.module.orders.cancel(env.ctx(), order.id, { reason: 'De novo SINTETICO' }))).code).toBe('SERVICE_ORDER_INVALID_TRANSITION');
    expect(consumeMovements(order.id)).toHaveLength(2);
  });

  it('devolução parcial de peça volta pelo valor proporcional da saída (333 + 333 + 334); depois, o cancelamento não estorna o que já voltou', async () => {
    const small = randomUUID();
    env.addProduct({ productId: small, name: 'Parafuso SINTETICO' });
    await env.seedStock({ productId: small, locationId: location, qtyMilli: 3000, valueCents: 1000 });
    const order = await openOrder([piece(small, 3000)]);
    await toExecution(order.id);
    await conclude(order.id);
    const itemId = order.items[0]!.id;
    const values: number[] = [];
    for (const label of ['a', 'b', 'c']) {
      const returned = await env.execution.parts.returnPart(env.ctx(), order.id, { itemId, qtyMilli: 1000, reason: 'Peça não usada SINTETICO', idempotencyKey: key(`dev-${label}`) }, true);
      values.push(returned.movement.valueCents!);
    }
    expect(values).toEqual([333, 333, 334]);
    expect(company(small)).toMatchObject({ qtyMilli: 3000, valueCents: 1000 });
    // Mais do que saiu → 409 do razão; nada gravado.
    expect((await errorOf(env.execution.parts.returnPart(env.ctx(), order.id, { itemId, qtyMilli: 1, reason: 'Sobra SINTETICO', idempotencyKey: key('dev-d') }, true))).code)
      .toBe('INVENTORY_RETURN_EXCEEDS_ORIGINAL');
    await env.module.orders.cancel(env.ctx(), order.id, { reason: 'Cancelada SINTETICO' });
    expect(consumeMovements(order.id).filter((row) => row.reversesMovementId !== null)).toEqual([]);
  });

  it('devolução: mesma chave e mesmo corpo → a mesma devolução (replayed); outro corpo → 409; OS não concluída → 409', async () => {
    const order = await openOrder([piece(product, 4000)]);
    await toExecution(order.id);
    const itemId = order.items[0]!.id;
    expect((await errorOf(env.execution.parts.returnPart(env.ctx(), order.id, { itemId, qtyMilli: 1000, reason: 'Cedo SINTETICO', idempotencyKey: key('cedo') }, true))).code)
      .toBe('SERVICE_ORDER_PART_RETURN_NOT_ALLOWED');
    await conclude(order.id);
    const body = { itemId, qtyMilli: 1000, reason: 'Sobrou SINTETICO', idempotencyKey: key('repete') };
    const first = await env.execution.parts.returnPart(env.ctx(), order.id, body, true);
    const again = await env.execution.parts.returnPart(env.ctx(), order.id, body, true);
    expect(again).toMatchObject({ replayed: true, movement: { movementId: first.movement.movementId } });
    expect((await errorOf(env.execution.parts.returnPart(env.ctx(), order.id, { ...body, qtyMilli: 2000 }, true))).code).toBe('SERVICE_ORDER_IDEMPOTENCY_CONFLICT');
    expect(consumeMovements(order.id).filter((row) => row.returnedMovementId !== null)).toHaveLength(1);
  });

  it('remover a peça libera a reserva; trocar a quantidade troca a reserva (mesmo produto e depósito: libera a antiga antes de reservar a nova)', async () => {
    const other = randomUUID();
    env.addProduct({ productId: other, name: 'Correia SINTETICO' });
    await env.seedStock({ productId: other, locationId: location, qtyMilli: 5000, valueCents: 5000 });
    const order = await openOrder([piece(product, 2000), piece(other, 1000)]);
    const running = await toExecution(order.id);
    expect(balance(product)!.reservedMilli).toBe(2000);
    const [first, second] = order.items;
    const changed = await env.module.orders.update(env.ctx(), order.id, {
      items: [{ id: first!.id, kind: 'peca', productId: product, description: 'Peça SINTETICO', qtyMilli: 3000, unitPriceCents: 2500, locationId: location }],
    }, running.version);
    expect(changed.items).toHaveLength(1);
    expect(balance(product)!.reservedMilli).toBe(3000);
    expect(balance(other)!.reservedMilli).toBe(0);
    expect(env.reservations.active(scope, order.id).map((row) => [row.productId, row.qtyMilli])).toEqual([[product, 3000]]);
    expect(second).toBeDefined();
  });

  it('reduzir e aumentar a quantidade da peça com o estoque todo reservado por ela: troca a reserva sem 409', async () => {
    // FIX-O5 E-17: saldo 5, a peça reserva os 5 (disponível 0). Trocar a quantidade libera a reserva antiga do MESMO
    // produto e depósito ANTES de reservar a nova; antes da correção a reserva nova de 3 (e depois a de 5) dava 409.
    const tight = randomUUID();
    env.addProduct({ productId: tight, name: 'Bucha SINTETICO' });
    await env.seedStock({ productId: tight, locationId: location, qtyMilli: 5000, valueCents: 5000 });
    const order = await openOrder([piece(tight, 5000)]);
    const running = await toExecution(order.id);
    expect(balance(tight)).toMatchObject({ onHandMilli: 5000, reservedMilli: 5000 });
    const itemId = order.items[0]!.id;
    const edit = (qtyMilli: number) => ({ items: [{ id: itemId, kind: 'peca' as const, productId: tight, description: 'Peça SINTETICO', qtyMilli, unitPriceCents: 2500, locationId: location }] });

    const reduced = await env.module.orders.update(env.ctx(), order.id, edit(3000), running.version);
    expect(env.reservations.active(scope, order.id).map((row) => [row.productId, row.qtyMilli, row.ownerLineId]))
      .toEqual([[tight, 3000, `${itemId}:${pieceSignature(tight, location, 3000)}`]]);
    expect(balance(tight)).toMatchObject({ onHandMilli: 5000, reservedMilli: 3000 });

    await env.module.orders.update(env.ctx(), order.id, edit(5000), reduced.version);
    expect(env.reservations.active(scope, order.id).map((row) => [row.productId, row.qtyMilli])).toEqual([[tight, 5000]]);
    expect(balance(tight)).toMatchObject({ onHandMilli: 5000, reservedMilli: 5000 });

    // Aumentar além do saldo continua recusado (409) e a reserva de 5 fica como estava.
    const current = await env.module.orders.get(env.ctx(), order.id);
    const refused = await errorOf(env.module.orders.update(env.ctx(), order.id, edit(5001), current.version));
    expect(refused).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', status: 409 });
    expect(env.reservations.active(scope, order.id).map((row) => row.qtyMilli)).toEqual([5000]);
  });

  it('peça com lote e o estoque todo reservado por ela: trocar a quantidade refaz o FEFO sem 409', async () => {
    const lotted = randomUUID();
    env.addProduct({ productId: lotted, name: 'Vela SINTETICO', tracksLots: true, tracksExpiry: true });
    const early = randomUUID();
    const late = randomUUID();
    env.ledgerRepository.seedLot(scope, { id: early, productId: lotted, code: 'L-CEDO', expiresOn: '2027-01-31' });
    env.ledgerRepository.seedLot(scope, { id: late, productId: lotted, code: 'L-TARDE', expiresOn: '2027-06-30' });
    await env.seedStock({ productId: lotted, locationId: location, qtyMilli: 1000, valueCents: 1000, lot: { id: early, code: 'L-CEDO', expiresOn: '2027-01-31' } });
    await env.seedStock({ productId: lotted, locationId: location, qtyMilli: 2000, valueCents: 2000, lot: { id: late, code: 'L-TARDE', expiresOn: '2027-06-30' } });
    const order = await openOrder([piece(lotted, 3000)]);
    const running = await toExecution(order.id);
    expect(env.reservations.active(scope, order.id).map((row) => [row.lotId, row.qtyMilli])).toEqual([[early, 1000], [late, 2000]]);
    const itemId = order.items[0]!.id;
    await env.module.orders.update(env.ctx(), order.id, {
      items: [{ id: itemId, kind: 'peca', productId: lotted, description: 'Peça SINTETICO', qtyMilli: 1500, unitPriceCents: 2500, locationId: location }],
    }, running.version);
    expect(env.reservations.active(scope, order.id).map((row) => [row.lotId, row.qtyMilli])).toEqual([[early, 1000], [late, 500]]);
    expect(balance(lotted, early)).toMatchObject({ onHandMilli: 1000, reservedMilli: 1000 });
    expect(balance(lotted, late)).toMatchObject({ onHandMilli: 2000, reservedMilli: 500 });
  });

  it('trocar o produto da peça com o outro sem saldo: 409 e a reserva antiga continua (reserva primeiro, libera depois)', async () => {
    const empty = randomUUID();
    env.addProduct({ productId: empty, name: 'Junta SINTETICO' });
    const order = await openOrder([piece(product, 2000)]);
    const running = await toExecution(order.id);
    const refused = await errorOf(env.module.orders.update(env.ctx(), order.id, {
      items: [{ id: order.items[0]!.id, kind: 'peca', productId: empty, description: 'Peça SINTETICO', qtyMilli: 1000, unitPriceCents: 2500, locationId: location }],
    }, running.version));
    expect(refused).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', status: 409 });
    expect(env.reservations.active(scope, order.id).map((row) => [row.productId, row.qtyMilli])).toEqual([[product, 2000]]);
    expect(balance(product)!.reservedMilli).toBe(2000);
  });

  it('cancelar antes de concluir libera as reservas da OS', async () => {
    const order = await openOrder([piece(product, 2000)]);
    await toExecution(order.id);
    await env.module.orders.cancel(env.ctx(), order.id, { reason: 'Sem peça SINTETICO' });
    expect(balance(product)!.reservedMilli).toBe(0);
    expect(env.reservations.active(scope, order.id)).toEqual([]);
    expect(consumeMovements(order.id)).toEqual([]);
  });

  it('peça com lote: reserva pelo FEFO (vence primeiro) e consome o lote reservado', async () => {
    const lotted = randomUUID();
    env.addProduct({ productId: lotted, name: 'Filtro SINTETICO', tracksLots: true, tracksExpiry: true });
    const early = randomUUID();
    const late = randomUUID();
    env.ledgerRepository.seedLot(scope, { id: late, productId: lotted, code: 'L-TARDE', expiresOn: '2027-06-30' });
    env.ledgerRepository.seedLot(scope, { id: early, productId: lotted, code: 'L-CEDO', expiresOn: '2027-01-31' });
    await env.seedStock({ productId: lotted, locationId: location, qtyMilli: 2000, valueCents: 2000, lot: { id: late, code: 'L-TARDE', expiresOn: '2027-06-30' } });
    await env.seedStock({ productId: lotted, locationId: location, qtyMilli: 1000, valueCents: 1000, lot: { id: early, code: 'L-CEDO', expiresOn: '2027-01-31' } });
    const order = await openOrder([piece(lotted, 1500)]);
    await toExecution(order.id);
    expect(env.reservations.active(scope, order.id).map((row) => [row.lotId, row.qtyMilli])).toEqual([[early, 1000], [late, 500]]);
    await conclude(order.id);
    expect(consumeMovements(order.id).map((row) => [row.lotId, row.qtyMilli])).toEqual([[early, -1000], [late, -500]]);
    expect(balance(lotted, early)).toMatchObject({ onHandMilli: 0, reservedMilli: 0 });
    expect(balance(lotted, late)).toMatchObject({ onHandMilli: 1500, reservedMilli: 0 });
  });

  it('depósito de unidade fora do alcance da sessão responde como o inexistente (e lista vazia = só sem unidade)', async () => {
    const unitLocation = randomUUID();
    env.addLocation({ id: unitLocation, code: 'UN-SUL', businessUnitId: randomUUID() });
    const order = await openOrder([{ ...piece(product, 1000), locationId: unitLocation }]);
    const refused = await errorOf(env.module.orders.transition(env.ctx('tecnico-1', { unitIds: [] }), order.id, 'em_execucao'));
    expect(refused.code).toBe('SERVICE_ORDER_LOCATION_NOT_FOUND');
    expect((await env.module.orders.get(env.ctx(), order.id)).status).toBe('aberta');
  });

  it('OS fechada (aguardando aceite em diante) não aceita mudança de peça', async () => {
    const order = await openOrder([piece(product, 1000)]);
    await toExecution(order.id);
    const waiting = (await env.module.orders.transition(env.ctx(), order.id, 'aguardando_aceite')).order;
    const refused = await errorOf(env.module.orders.update(env.ctx(), order.id, { items: [] }, waiting.version));
    expect(refused.code).toBe('SERVICE_ORDER_NOT_EDITABLE');
    expect(balance(product)!.reservedMilli).toBe(1000);
  });

  it('trilha: reserva, consumo e devolução gravam na transação da OS', async () => {
    const order = await openOrder([piece(product, 1000)]);
    await toExecution(order.id);
    await conclude(order.id);
    await env.execution.parts.returnPart(env.ctx(), order.id, { itemId: order.items[0]!.id, qtyMilli: 500, reason: 'Sobrou SINTETICO', idempotencyKey: key('trilha') }, true);
    const actions = env.audits.map((audit) => audit.event.action);
    expect(actions).toEqual(expect.arrayContaining(['inventory.reservation.create', 'service_orders.status_changed', 'service_orders.part_returned']));
    expect(env.audits.every((audit) => audit.inTransaction)).toBe(true);
  });
});
