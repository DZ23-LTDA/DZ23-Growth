import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import { InventoryTransferService, inMemoryTransferBackend, transferMovementRequests, transferPreviewHash } from '../api/src/inventory/transfers/index.js';
import { SEM_CONFERENCIA_DA_CONTAGEM } from './helpers/inventory-access.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * F5-B4 (ADR-0007 §2.4 caso 11, §2.9 (e), §2.10): transferência sobre o razão em memória (F5-B2). Saída e entrada pela
 * MESMA chamada ao `post`, pareadas por linha; valor transferido = valor que saiu; custo médio da empresa inalterado; lote
 * e validade acompanham; origem = destino recusado; depósito inativo recusado; sem saldo nada é gravado (nem a saída);
 * prévia com valor ESTIMADO fora do hash (uma venda no meio não invalida); idempotência da criação e da conclusão;
 * transferência entre unidades atualiza as duas. A corrida de duas conexões e a atomicidade no banco estão em
 * f5-transferencias.integration.test.ts. Dados SINTETICOS.
 */
const scope = { tenantId: 'tenant-b4', companyId: 'empresa-a' };
const P = '10000000-0000-4000-8000-0000000000c1';
const Q = '10000000-0000-4000-8000-0000000000c2';
const LOTTED = '10000000-0000-4000-8000-0000000000c3';
const D1 = '20000000-0000-4000-8000-0000000000c1';
const D2 = '20000000-0000-4000-8000-0000000000c2';
const STORE_A = '20000000-0000-4000-8000-0000000000c3';
const STORE_B = '20000000-0000-4000-8000-0000000000c4';
const OFF = '20000000-0000-4000-8000-0000000000c5';
const UNIT_A = '11111111-1111-4111-8111-1111111111c1';
const UNIT_B = '11111111-1111-4111-8111-1111111111c2';
const LOT_EARLY = '30000000-0000-4000-8000-0000000000c1';
const LOT_LATE = '30000000-0000-4000-8000-0000000000c2';
const ACTOR = 'user-estoque';
const KEY = (label: string) => `chave-b4-transf-${label}-0123456789`;

function fixture() {
  const memory = new InMemoryStockLedgerRepository();
  memory.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  memory.seedProduct(scope, { productId: Q, name: 'Lápis' });
  memory.seedProduct(scope, { productId: LOTTED, name: 'Iogurte', tracksLots: true, tracksExpiry: true });
  memory.seedBusinessUnit(scope, { id: UNIT_A, code: 'LOJA-A', name: 'Loja A' });
  memory.seedBusinessUnit(scope, { id: UNIT_B, code: 'LOJA-B', name: 'Loja B' });
  memory.seedLocation(scope, { id: D1, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedLocation(scope, { id: D2, code: 'FUNDOS' });
  memory.seedLocation(scope, { id: STORE_A, code: 'UN-LOJA-A', businessUnitId: UNIT_A, isDefaultForSales: true });
  memory.seedLocation(scope, { id: STORE_B, code: 'UN-LOJA-B', businessUnitId: UNIT_B, isDefaultForSales: true });
  memory.seedLocation(scope, { id: OFF, code: 'DESATIVADO', active: false });
  memory.seedLot(scope, { id: LOT_EARLY, productId: LOTTED, code: 'L-CEDO', expiresOn: '2027-01-10' });
  memory.seedLot(scope, { id: LOT_LATE, productId: LOTTED, code: 'L-TARDE', expiresOn: '2027-06-10' });
  const backend = inMemoryTransferBackend(memory);
  const service = new InventoryTransferService<unknown>(backend);
  const events: AuditEvent[] = [];
  const ctx: InventoryActorContext = { scope, actorId: ACTOR, audit: async (event) => { events.push(event); } };
  const post = (requests: StockMovementRequest[]) => backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, ACTOR, requests));
  const entry = (productId: string, qtyMilli: number, valueCents: number, locationId = D1, lot: { lotId?: string } = {}): StockMovementRequest => ({
    kind: 'purchase_receipt', productId, locationId, lotId: lot.lotId ?? null, qtyMilli, valueCents, origin: { kind: 'teste', id: `e-${productId}-${locationId}-${qtyMilli}-${valueCents}` },
    effectKey: `e:${productId}:${locationId}:${lot.lotId ?? ''}:${qtyMilli}:${valueCents}`, reason: 'Compra SINTETICO',
  });
  const onHand = (locationId: string, productId: string, lotId: string | null = null) =>
    memory.balanceRows(scope).find((row) => row.locationId === locationId && row.productId === productId && row.lotId === lotId)?.onHandMilli ?? 0;
  return { memory, backend, service, events, ctx, post, entry, onHand };
}

const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as { code?: string; statusCode?: number; message: string; details?: Record<string, unknown> });

describe('F5-B4: transferência entre depósitos (razão em memória)', () => {
  it('transferência tira de D1 e põe em D2 com o mesmo valor e não muda o custo médio (caso 11 da ADR-0007)', async () => {
    const { service, ctx, post, entry, onHand, memory, events } = fixture();
    await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const before = memory.companyRow(scope, P)!;
    expect(before).toMatchObject({ qtyMilli: 20_000, valueCents: 22_000 });
    const { transfer } = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 5_000 }] }, KEY('caso11'));
    const preview = await service.preview(scope, transfer.id);
    expect(preview).toMatchObject({ estimatedValueCents: 5_500, lines: [{ qtyMilli: 5_000, availableQtyMilli: 20_000, sufficient: true, estimatedValueCents: 5_500 }] });
    const done = await service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('caso11-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(done.transfer).toMatchObject({ status: 'concluida', version: 2, completedValueCents: 5_500 });
    expect(done.movements.map((movement) => [movement.kind, movement.locationId, movement.qtyMilli, movement.valueCents])).toEqual([
      ['transfer_out', D1, 5_000, 5_500], ['transfer_in', D2, 5_000, 5_500],
    ]);
    // Empresa idêntica (quantidade, valor e custo médio); D1 perde 5,000 e D2 ganha 5,000.
    expect(memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 20_000, valueCents: 22_000 });
    expect([onHand(D1, P), onHand(D2, P)]).toEqual([15_000, 5_000]);
    const ledger = memory.movements(scope).filter((movement) => movement.originId === transfer.id);
    expect(ledger.map((movement) => [movement.kind, movement.qtyMilli, movement.valueCents, movement.effectKey])).toEqual([
      ['transfer_out', -5_000, -5_500, `transfer:${transfer.id}:${transfer.items[0]!.id}:out`],
      ['transfer_in', 5_000, 5_500, `transfer:${transfer.id}:${transfer.items[0]!.id}:in`],
    ]);
    expect(ledger.every((movement) => movement.originLineId === transfer.items[0]!.id && movement.originKind === 'transferencia')).toBe(true);
    expect(events.map((event) => event.action)).toEqual(['inventory.transfer.create', 'inventory.transfer.complete']);
  });

  it('prévia mostra valor estimado e uma venda no meio não invalida o hash; a conclusão grava o valor REAL', async () => {
    const { service, ctx, post, entry, backend } = fixture();
    await post([entry(P, 3_000, 1_000)]);
    const { transfer } = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] }, KEY('estimado'));
    const preview = await service.preview(scope, transfer.id);
    expect(preview.estimatedValueCents).toBe(333);
    expect(preview.previewHash).toBe(transferPreviewHash(transfer));
    // Venda no meio (outro produto não importa: aqui o mesmo produto muda a posição e o arredondamento).
    await post([{ kind: 'sale_output', productId: P, locationId: D1, lotId: null, qtyMilli: 1_000, origin: { kind: 'venda', id: 'v1' }, effectKey: 'venda:v1:1', reason: 'Venda SINTETICO' }]);
    const after = await service.preview(scope, transfer.id);
    expect(after.previewHash).toBe(preview.previewHash);
    expect(after.estimatedValueCents).toBe(334);
    const done = await service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estimado-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(done.transfer.completedValueCents).toBe(334);
    expect(backend.memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 2_000, valueCents: 667 });
  });

  it('transferência sem saldo não grava nada (nem a saída), também quando só a 2ª linha falta; o rascunho continua', async () => {
    const { service, ctx, post, entry, onHand, memory } = fixture();
    await post([entry(P, 5_000, 5_000), entry(Q, 1_000, 200)]);
    const { transfer } = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 5_000 }, { productId: Q, lotId: null, qtyMilli: 1_001 }] }, KEY('sem-saldo'));
    const preview = await service.preview(scope, transfer.id);
    expect(preview.lines.map((line) => line.sufficient)).toEqual([true, false]);
    const before = memory.movements(scope).length;
    const error = await errorOf(service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('sem-saldo-ok') }, SEM_CONFERENCIA_DA_CONTAGEM));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { productId: Q, availableQtyMilli: 1_000, requestedQtyMilli: 1_001 } });
    expect(memory.movements(scope)).toHaveLength(before);
    expect([onHand(D1, P), onHand(D2, P), onHand(D1, Q)]).toEqual([5_000, 0, 1_000]);
    expect((await service.get(scope, transfer.id)).status).toBe('rascunho');
  });

  it('lote e validade acompanham: lote informado e FEFO repartido em dois lotes entram no destino com os mesmos lotes', async () => {
    const { service, ctx, post, entry, onHand } = fixture();
    await post([entry(LOTTED, 2_000, 2_000, D1, { lotId: LOT_EARLY }), entry(LOTTED, 3_000, 3_600, D1, { lotId: LOT_LATE })]);
    const fixed = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: LOTTED, lotId: LOT_LATE, qtyMilli: 1_000 }] }, KEY('lote'));
    await service.complete(ctx, fixed.transfer.id, { previewHash: (await service.preview(scope, fixed.transfer.id)).previewHash, idempotencyKey: KEY('lote-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect([onHand(D1, LOTTED, LOT_LATE), onHand(D2, LOTTED, LOT_LATE)]).toEqual([2_000, 1_000]);
    const fefo = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: LOTTED, lotId: null, qtyMilli: 3_000 }] }, KEY('fefo'));
    const done = await service.complete(ctx, fefo.transfer.id, { previewHash: (await service.preview(scope, fefo.transfer.id)).previewHash, idempotencyKey: KEY('fefo-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(done.movements.map((movement) => [movement.kind, movement.lotId, movement.qtyMilli])).toEqual([
      ['transfer_out', LOT_EARLY, 2_000], ['transfer_out', LOT_LATE, 1_000], ['transfer_in', LOT_EARLY, 2_000], ['transfer_in', LOT_LATE, 1_000],
    ]);
    expect([onHand(D1, LOTTED, LOT_EARLY), onHand(D2, LOTTED, LOT_EARLY), onHand(D1, LOTTED, LOT_LATE), onHand(D2, LOTTED, LOT_LATE)]).toEqual([0, 2_000, 1_000, 2_000]);
  });

  it('transferência entre unidades atualiza as duas unidades (e a empresa não muda)', async () => {
    const { service, ctx, post, entry, memory } = fixture();
    await post([entry(P, 8_000, 4_000, STORE_A)]);
    const { transfer } = await service.create(ctx, { fromLocationId: STORE_A, toLocationId: STORE_B, items: [{ productId: P, lotId: null, qtyMilli: 3_000 }] }, KEY('unidades'));
    await service.complete(ctx, transfer.id, { previewHash: (await service.preview(scope, transfer.id)).previewHash, idempotencyKey: KEY('unidades-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect([memory.unitBalance(scope, UNIT_A, P), memory.unitBalance(scope, UNIT_B, P)]).toEqual([5_000, 3_000]);
    expect(memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 8_000, valueCents: 4_000 });
  });

  it('origem = destino recusado (422); depósito inativo recusado (409); linha repetida e quantidade inválida recusadas', async () => {
    const { service, ctx, post, entry } = fixture();
    await post([entry(P, 1_000, 100)]);
    expect(await errorOf(service.create(ctx, { fromLocationId: D1, toLocationId: D1, items: [{ productId: P, lotId: null, qtyMilli: 1 }] }, KEY('mesmo'))))
      .toMatchObject({ code: 'INVENTORY_TRANSFER_SAME_LOCATION', statusCode: 422 });
    expect(await errorOf(service.create(ctx, { fromLocationId: D1, toLocationId: OFF, items: [{ productId: P, lotId: null, qtyMilli: 1 }] }, KEY('inativo'))))
      .toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE', statusCode: 409 });
    expect(await errorOf(service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 1 }, { productId: P, lotId: null, qtyMilli: 2 }] }, KEY('repetida'))))
      .toMatchObject({ code: 'INVENTORY_TRANSFER_INVALID', statusCode: 422 });
    expect(await errorOf(service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 0 }] }, KEY('zero'))))
      .toMatchObject({ code: 'INVENTORY_TRANSFER_INVALID' });
    expect(await errorOf(service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: Q, lotId: null, qtyMilli: 1 }] }, KEY('nunca-teve'))))
      .toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
  });

  it('depósito desativado depois do rascunho: a conclusão recusa (409 INVENTORY_LOCATION_INACTIVE) e nada é gravado', async () => {
    const { service, ctx, post, entry, memory } = fixture();
    await post([entry(P, 1_000, 100)]);
    const { transfer } = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 500 }] }, KEY('desativa'));
    const preview = await service.preview(scope, transfer.id);
    memory.deactivateLocation(scope, D2);
    const before = memory.movements(scope).length;
    expect(await errorOf(service.complete(ctx, transfer.id, { previewHash: preview.previewHash, idempotencyKey: KEY('desativa-ok') }, SEM_CONFERENCIA_DA_CONTAGEM))).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE' });
    expect(memory.movements(scope)).toHaveLength(before);
  });

  it('idempotência: mesma chave e corpo → a mesma; outro corpo → 409; concluir de novo com a mesma chave → a mesma; outra chave → 409', async () => {
    const { service, ctx, post, entry, memory } = fixture();
    await post([entry(P, 4_000, 400)]);
    const body = { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] };
    const first = await service.create(ctx, body, KEY('idem'));
    const again = await service.create(ctx, { ...body, reason: 'outro texto' }, KEY('idem'));
    expect(again).toMatchObject({ replayed: true, transfer: { id: first.transfer.id } });
    expect(await errorOf(service.create(ctx, { ...body, items: [{ productId: P, lotId: null, qtyMilli: 2_000 }] }, KEY('idem')))).toMatchObject({ code: 'INVENTORY_TRANSFER_IDEMPOTENCY_CONFLICT' });
    const hash = (await service.preview(scope, first.transfer.id)).previewHash;
    const done = await service.complete(ctx, first.transfer.id, { previewHash: hash, idempotencyKey: KEY('idem-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    const repeat = await service.complete(ctx, first.transfer.id, { previewHash: hash, idempotencyKey: KEY('idem-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(repeat).toMatchObject({ replayed: true, movements: [], transfer: { status: 'concluida', completedValueCents: done.transfer.completedValueCents } });
    expect(await errorOf(service.complete(ctx, first.transfer.id, { previewHash: hash, idempotencyKey: KEY('idem-outra') }, SEM_CONFERENCIA_DA_CONTAGEM))).toMatchObject({ code: 'INVENTORY_TRANSFER_STATE' });
    expect(memory.movements(scope).filter((movement) => movement.originId === first.transfer.id)).toHaveLength(2);
    expect(memory.companyRow(scope, P)).toMatchObject({ qtyMilli: 4_000, valueCents: 400 });
  });

  it('prévia velha (outra transferência) → 409 INVENTORY_PREVIEW_STALE; cancelar só rascunho (repetir devolve a mesma)', async () => {
    const { service, ctx, post, entry } = fixture();
    await post([entry(P, 4_000, 400)]);
    const one = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] }, KEY('a'));
    const two = await service.create(ctx, { fromLocationId: D1, toLocationId: D2, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] }, KEY('b'));
    const hashOfTwo = (await service.preview(scope, two.transfer.id)).previewHash;
    expect(await errorOf(service.complete(ctx, one.transfer.id, { previewHash: hashOfTwo, idempotencyKey: KEY('a-ok') }, SEM_CONFERENCIA_DA_CONTAGEM))).toMatchObject({ code: 'INVENTORY_PREVIEW_STALE' });
    const cancelled = await service.cancel(ctx, one.transfer.id, 'Pedido errado');
    expect(cancelled).toMatchObject({ replayed: false, transfer: { status: 'cancelada', version: 2, cancelReason: 'Pedido errado' } });
    expect(await service.cancel(ctx, one.transfer.id, 'Pedido errado')).toMatchObject({ replayed: true });
    expect(await errorOf(service.complete(ctx, one.transfer.id, { previewHash: transferPreviewHash(one.transfer), idempotencyKey: KEY('a-ok2') }, SEM_CONFERENCIA_DA_CONTAGEM))).toMatchObject({ code: 'INVENTORY_TRANSFER_STATE' });
    await service.complete(ctx, two.transfer.id, { previewHash: hashOfTwo, idempotencyKey: KEY('b-ok') }, SEM_CONFERENCIA_DA_CONTAGEM);
    expect(await errorOf(service.cancel(ctx, two.transfer.id, 'Tarde demais'))).toMatchObject({ code: 'INVENTORY_TRANSFER_STATE' });
  });

  it('unidade fora do alcance: criar, ver, prévia, concluir e cancelar respondem como o inexistente (404)', async () => {
    const { service, ctx, post, entry } = fixture();
    await post([entry(P, 4_000, 400, STORE_A)]);
    const onlyA = { visible: (id: string) => id !== STORE_B };
    expect(await errorOf(service.create(ctx, { fromLocationId: STORE_A, toLocationId: STORE_B, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] }, KEY('fora'), onlyA)))
      .toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
    const { transfer } = await service.create(ctx, { fromLocationId: STORE_A, toLocationId: STORE_B, items: [{ productId: P, lotId: null, qtyMilli: 1_000 }] }, KEY('dentro'));
    const missing = await errorOf(service.get(scope, '99999999-9999-4999-8999-999999999999'));
    for (const work of [service.get(scope, transfer.id, onlyA), service.preview(scope, transfer.id, onlyA),
      service.complete(ctx, transfer.id, { previewHash: transferPreviewHash(transfer), idempotencyKey: KEY('fora-ok') }, { ...onlyA, ...SEM_CONFERENCIA_DA_CONTAGEM }), service.cancel(ctx, transfer.id, 'x', onlyA),
      service.get({ ...scope, companyId: 'empresa-b' }, transfer.id)]) {
      const error = await errorOf(work);
      expect(error).toMatchObject({ code: 'INVENTORY_TRANSFER_NOT_FOUND', statusCode: 404 });
      expect(error!.message).toBe(missing!.message);
    }
  });

  it('pedidos ao razão: por linha, transfer_out e logo depois transfer_in com a mesma origem e linha (sem valor informado)', () => {
    const requests = transferMovementRequests({ id: 't-1', fromLocationId: D1, toLocationId: D2, reason: null, items: [
      { id: 'i-2', lineNo: 2, productId: Q, lotId: null, qtyMilli: 2 }, { id: 'i-1', lineNo: 1, productId: P, lotId: null, qtyMilli: 1 },
    ] });
    expect(requests.map((request) => [request.kind, request.origin.lineId, request.effectKey, request.valueCents])).toEqual([
      ['transfer_out', 'i-1', 'transfer:t-1:i-1:out', undefined], ['transfer_in', 'i-1', 'transfer:t-1:i-1:in', undefined],
      ['transfer_out', 'i-2', 'transfer:t-1:i-2:out', undefined], ['transfer_in', 'i-2', 'transfer:t-1:i-2:in', undefined],
    ]);
  });
});
