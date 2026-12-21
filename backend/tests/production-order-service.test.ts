import { describe, expect, it } from 'vitest';

import { averageUnitCostDisplay } from '../shared/src/inventory-math.js';
import { multiplyQty } from '../shared/src/quantity.js';
import { InMemoryStockLedgerRepository } from '../api/src/inventory/ledger/index.js';
import {
  InMemoryProductionRepository, InventoryBomService, InventoryProductionService, inMemoryProductionBackend, productionPreviewHash,
} from '../api/src/inventory/production/index.js';
import { TODA_A_EMPRESA, TODA_A_EMPRESA_SEM_CONFERENCIA } from './helpers/inventory-access.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { InventoryActorContext } from '../api/src/inventory/locations/index.js';
import type { StockMovementRequest } from '../api/src/inventory/ledger/index.js';

/*
 * F5-B6 (ADR-0007 §2.2, §2.5 (5), §2.9 (f), §2.10): ordem de produção sobre o razão em memória da B2.
 *   - consumo = multiplyQty(quantidade, fator4) por componente, NBR 5891 em 3 casas; 0,000 = sem movimento + trilha
 *     inventory.component.rounded_to_zero;
 *   - consumos e acabado num ÚNICO post (mesma chamada): acabado = Σ consumos (custo médio) + custo adicional, ao centavo;
 *   - sem saldo de um componente → 409 e NADA gravado; FEFO nos componentes com lote (vencido não sai); acabado com lote;
 *   - prévia com custo ESTIMADO fora do previewHash (que cobre o custo adicional informado);
 *   - concluir duas vezes produz uma vez; estorno pelo valor exato, uma vez; depósito fora do alcance → 404 igual ao
 *     inexistente. Dados SINTETICOS.
 */
const scope = { tenantId: 'inquilino-b6', companyId: 'empresa-b6' };
const P = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const L = (n: number) => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACABADO = P(1);
const X = P(2);
const Y = P(3);
const PITADA = P(4);
const LOTADO = P(5);
const IOGURTE = P(6);
const MAIN = L(1);
const STORE = L(2);
const UNIT = '33333333-3333-4333-8333-333333333333';
const KEY = (label: string) => `chave-b6-producao-${label}-0123456789`;
const TODAY = '2026-12-13';

function fixture(memory = new InMemoryStockLedgerRepository()) {
  const backend = inMemoryProductionBackend(memory, () => TODAY);
  for (const [productId, name] of [[ACABADO, 'Bolo'], [X, 'Farinha'], [Y, 'Leite'], [PITADA, 'Sal']] as const) memory.seedProduct(scope, { productId, name: `${name} SINTETICO` });
  memory.seedProduct(scope, { productId: LOTADO, name: 'Fermento SINTETICO', tracksLots: true, tracksExpiry: true });
  memory.seedProduct(scope, { productId: IOGURTE, name: 'Iogurte SINTETICO', tracksLots: true, tracksExpiry: true });
  memory.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  memory.seedBusinessUnit(scope, { id: UNIT, code: 'LOJA1', name: 'Loja 1 SINTETICO' });
  memory.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT, isDefaultForSales: true });
  const events: AuditEvent[] = [];
  const ctx: InventoryActorContext = { scope, actorId: 'estoquista-1', audit: async (event) => { events.push(event); } };
  const post = (requests: StockMovementRequest[]) => backend.transaction(scope, (tx) => backend.ledger.post(tx, scope, 'semeio', requests));
  const receive = (productId: string, qtyMilli: number, valueCents: number, extra: Partial<StockMovementRequest> = {}, locationId = MAIN) => {
    const key = `compra:${productId}:${qtyMilli}:${valueCents}:${Math.random()}`;
    return post([{ kind: 'purchase_receipt', productId, locationId, lotId: null, qtyMilli, valueCents, origin: { kind: 'teste', id: key }, effectKey: key, reason: 'Compra SINTETICO', ...extra }]);
  };
  return {
    backend, memory, events, ctx, receive, post,
    boms: new InventoryBomService<unknown>(backend),
    production: new InventoryProductionService<unknown>(backend),
  };
}

type Fixture = ReturnType<typeof fixture>;

async function recipe(f: Fixture, items: Array<{ productId: string; factor4: number }>, productId = ACABADO) {
  return (await f.boms.createVersion(f.ctx, productId, items, TODAY, { idempotencyKey: KEY(`ficha-${productId}-${items.length}`) })).bom;
}

async function produce(f: Fixture, qtyMilli: number, extraCostCents = 0, options: { key?: string; locationId?: string; productId?: string; outputLot?: { code: string; expiresOn?: string } } = {}) {
  const { order } = await f.production.create(f.ctx, {
    productId: options.productId ?? ACABADO, locationId: options.locationId ?? MAIN, qtyMilli, ...(options.outputLot ? { outputLot: options.outputLot } : {}),
  }, KEY(`ordem-${options.key ?? qtyMilli}`), TODA_A_EMPRESA);
  const preview = await f.production.preview(scope, order.id, { extraCostCents }, TODA_A_EMPRESA);
  return { order, preview, complete: (key = KEY(`conclui-${options.key ?? qtyMilli}`)) => f.production.complete(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: key, extraCostCents }, TODA_A_EMPRESA_SEM_CONFERENCIA) };
}

describe('F5-B6: ordem de produção', () => {
  it('produzir 10 unidades consome componentes × 10 e entra o acabado com a soma dos custos (um único post, mesma origem)', async () => {
    const f = fixture();
    await f.receive(X, 100_000, 40_000);
    await f.receive(Y, 50_000, 5_000);
    await recipe(f, [{ productId: X, factor4: 2_500 }, { productId: Y, factor4: 10_000 }]);
    const { order, preview, complete } = await produce(f, 10_000, 500);
    expect(order.items.map((item) => [item.productId, item.factor4, item.qtyMilli, item.roundedToZero])).toEqual([[X, 2_500, 2_500, false], [Y, 10_000, 10_000, false]]);
    // Prévia: custo ESTIMADO ao custo médio (X 40000 × 2,5 / 100 = 1000; Y 5000 × 10 / 50 = 1000) + adicional 500.
    expect(preview).toMatchObject({ extraCostCents: 500, estimatedConsumedValueCents: 2_000, estimatedOutputValueCents: 2_500, sufficient: true });
    expect(preview.lines.map((line) => [line.qtyMilli, line.availableQtyMilli, line.estimatedValueCents])).toEqual([[2_500, 100_000, 1_000], [10_000, 50_000, 1_000]]);
    const before = f.memory.movements(scope).length;
    const done = await complete();
    expect(done.replayed).toBe(false);
    expect(done.movements.map((movement) => [movement.kind, movement.productId, movement.qtyMilli, movement.valueCents])).toEqual([
      ['production_consume', X, 2_500, 1_000], ['production_consume', Y, 10_000, 1_000], ['production_output', ACABADO, 10_000, 2_500],
    ]);
    expect(done.order).toMatchObject({ status: 'concluida', version: 2, extraCostCents: 500, consumedValueCents: 2_000, outputValueCents: 2_500 });
    // Os três movimentos da mesma origem (a ordem), gravados de uma vez.
    const fresh = f.memory.movements(scope).slice(before);
    expect(fresh).toHaveLength(3);
    expect(new Set(fresh.map((row) => `${row.originKind}|${row.originId}`))).toEqual(new Set([`producao|${order.id}`]));
    expect(fresh.map((row) => row.valueCents)).toEqual([-1_000, -1_000, 2_500]);
    // Custo médio conferido com números: X 39000 / 97,500 = R$ 4,0000; Y 4000 / 40,000 = R$ 1,0000; acabado 2500 / 10,000 = R$ 2,5000.
    expect(f.memory.companyRow(scope, X)).toMatchObject({ qtyMilli: 97_500, valueCents: 39_000 });
    expect(f.memory.companyRow(scope, Y)).toMatchObject({ qtyMilli: 40_000, valueCents: 4_000 });
    expect(f.memory.companyRow(scope, ACABADO)).toMatchObject({ qtyMilli: 10_000, valueCents: 2_500 });
    expect(averageUnitCostDisplay({ qtyMilli: 97_500, valueCents: 39_000 })).toBe('4.0000');
    expect(averageUnitCostDisplay({ qtyMilli: 10_000, valueCents: 2_500 })).toBe('2.5000');
    expect(f.events.map((event) => event.action)).toEqual(['inventory.bom.create', 'inventory.production.create', 'inventory.production.complete']);
  });

  it('nenhum centavo some: consumo com arredondamento NBR 5891 (333 + 500) e o acabado recebe exatamente a soma (833 + adicional)', async () => {
    const f = fixture();
    await f.receive(X, 3_000, 1_000);
    await f.receive(Y, 3_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }, { productId: Y, factor4: 15_000 }]);
    const done = await (await produce(f, 1_000, 7)).complete();
    expect(done.movements.map((movement) => movement.valueCents)).toEqual([333, 500, 840]);
    expect(done.order).toMatchObject({ consumedValueCents: 833, outputValueCents: 840 });
    const total = (productId: string) => f.memory.movements(scope).filter((row) => row.productId === productId).reduce((sum, row) => sum + row.valueCents, 0);
    for (const productId of [X, Y, ACABADO]) expect(f.memory.companyRow(scope, productId)!.valueCents).toBe(total(productId));
    expect(f.memory.companyRow(scope, X)).toMatchObject({ qtyMilli: 2_000, valueCents: 667 });
  });

  it('componente com fator pequeno que arredonda para 0,000 não gera movimento e grava a trilha rounded_to_zero (NBR 5891: 0,4 → 0; 0,5 → 0; 1,5 → 2)', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000);
    await f.receive(PITADA, 10_000, 1_000);
    await f.receive(Y, 10_000, 1_000);
    expect([multiplyQty(1_000, 4), multiplyQty(1_000, 5), multiplyQty(1_000, 15)]).toEqual([0, 0, 2]);
    await recipe(f, [{ productId: X, factor4: 15 }, { productId: PITADA, factor4: 4 }, { productId: Y, factor4: 5 }]);
    const { order, complete } = await produce(f, 1_000);
    expect(order.items.map((item) => [item.productId, item.qtyMilli, item.roundedToZero])).toEqual([[X, 2, false], [PITADA, 0, true], [Y, 0, true]]);
    const done = await complete();
    expect(done.movements.map((movement) => [movement.kind, movement.productId, movement.qtyMilli])).toEqual([['production_consume', X, 2], ['production_output', ACABADO, 1_000]]);
    const trail = f.events.filter((event) => event.action === 'inventory.component.rounded_to_zero');
    expect(trail.map((event) => event.after)).toEqual([
      expect.objectContaining({ kitProductId: ACABADO, componentProductId: PITADA, qtyMilli: 1_000, factor4: 4, exactQuantity: '0.0004000' }),
      expect.objectContaining({ kitProductId: ACABADO, componentProductId: Y, qtyMilli: 1_000, factor4: 5, exactQuantity: '0.0005000' }),
    ]);
    expect(f.memory.companyRow(scope, PITADA)).toMatchObject({ qtyMilli: 10_000, valueCents: 1_000 });
  });

  it('falta de componente não grava nada: 409 INVENTORY_INSUFFICIENT_STOCK, ordem continua rascunho, saldos e razão intactos', async () => {
    const f = fixture();
    await f.receive(X, 100_000, 40_000);
    await f.receive(Y, 5_000, 500);
    await recipe(f, [{ productId: X, factor4: 2_500 }, { productId: Y, factor4: 10_000 }]);
    const { order, preview, complete } = await produce(f, 10_000);
    expect(preview.sufficient).toBe(false);
    expect(preview.lines[1]).toMatchObject({ availableQtyMilli: 5_000, sufficient: false, estimatedValueCents: null });
    const before = f.memory.movements(scope).length;
    await expect(complete()).rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { availableQtyMilli: 5_000, requestedQtyMilli: 10_000 } });
    expect(f.memory.movements(scope)).toHaveLength(before);
    expect(f.memory.companyRow(scope, X)).toMatchObject({ qtyMilli: 100_000, valueCents: 40_000 });
    expect(f.memory.companyRow(scope, ACABADO)?.qtyMilli ?? 0).toBe(0);
    expect((await f.production.get(scope, order.id, TODA_A_EMPRESA)).status).toBe('rascunho');
  });

  it('concluir duas vezes produz uma vez: mesma chave e corpo → repetida; mesma chave e outro custo → 409; outra chave → 409 estado', async () => {
    const f = fixture();
    await f.receive(X, 100_000, 40_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const { order, preview, complete } = await produce(f, 5_000, 100);
    expect((await complete(KEY('uma'))).replayed).toBe(false);
    const moves = f.memory.movements(scope).length;
    expect(await complete(KEY('uma'))).toMatchObject({ replayed: true, movements: [], order: { status: 'concluida' } });
    await expect(f.production.complete(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('uma'), extraCostCents: 101 }, TODA_A_EMPRESA_SEM_CONFERENCIA))
      .rejects.toMatchObject({ code: 'PRODUCTION_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(complete(KEY('outra'))).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_STATE', statusCode: 409 });
    expect(f.memory.movements(scope)).toHaveLength(moves);
    expect(f.memory.companyRow(scope, ACABADO)).toMatchObject({ qtyMilli: 5_000, valueCents: 2_100 });
  });

  it('prévia: o custo estimado fica FORA do hash (uma compra no meio não invalida; a conclusão devolve o real); o custo adicional fica DENTRO', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const { order, preview } = await produce(f, 5_000, 50);
    expect(preview.estimatedConsumedValueCents).toBe(500);
    expect(productionPreviewHash(order, 50)).toBe(preview.previewHash);
    expect(productionPreviewHash(order, 51)).not.toBe(preview.previewHash);
    await expect(f.production.complete(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('adicional'), extraCostCents: 60 }, TODA_A_EMPRESA_SEM_CONFERENCIA))
      .rejects.toMatchObject({ code: 'INVENTORY_PREVIEW_STALE', statusCode: 409 });
    await f.receive(X, 10_000, 3_000);
    expect((await f.production.preview(scope, order.id, { extraCostCents: 50 }, TODA_A_EMPRESA)).previewHash).toBe(preview.previewHash);
    const done = await f.production.complete(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('real'), extraCostCents: 50 }, TODA_A_EMPRESA_SEM_CONFERENCIA);
    // Real: (1000 + 3000) × 5 / 20 = 1000 (o estimado era 500); acabado = 1000 + 50.
    expect(done.order).toMatchObject({ consumedValueCents: 1_000, outputValueCents: 1_050 });
  });

  it('FEFO no componente com lote: sai do lote que vence primeiro e reparte; lote vencido não consome (nem sozinho)', async () => {
    const f = fixture();
    await f.receive(LOTADO, 1_000, 100, { newLot: { code: 'VENCIDO', expiresOn: '2026-12-01' } });
    await f.receive(LOTADO, 2_000, 400, { newLot: { code: 'LONGE', expiresOn: '2027-03-01' } });
    await f.receive(LOTADO, 1_000, 300, { newLot: { code: 'PERTO', expiresOn: '2026-12-20' } });
    await recipe(f, [{ productId: LOTADO, factor4: 10_000 }]);
    const done = await (await produce(f, 2_500)).complete();
    const lots = new Map(f.memory.lotRows(scope).map((lot) => [lot.id, lot.code]));
    expect(done.movements.filter((movement) => movement.kind === 'production_consume').map((movement) => [lots.get(movement.lotId!), movement.qtyMilli]))
      .toEqual([['PERTO', 1_000], ['LONGE', 1_500]]);
    // Sobrou 0,500 no LONGE e 1,000 no VENCIDO: pedir 1,000 → só 0,500 fora do vencido → 409 (o razão diz que o resto está vencido), nada gravado.
    const { order, complete } = await produce(f, 1_000, 0, { key: 'vencido' });
    await expect(complete()).rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRED', statusCode: 409, details: { availableQtyMilli: 500 } });
    expect((await f.production.get(scope, order.id, TODA_A_EMPRESA)).status).toBe('rascunho');
  });

  it('acabado que controla lote e validade: sem lote → 422; com lote → entra no lote novo com a validade', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 1_000 }], IOGURTE);
    await expect(f.production.create(f.ctx, { productId: IOGURTE, locationId: MAIN, qtyMilli: 1_000 }, KEY('sem-lote'), TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', statusCode: 422 });
    await expect(f.production.create(f.ctx, { productId: IOGURTE, locationId: MAIN, qtyMilli: 1_000, outputLot: { code: 'L1' } }, KEY('sem-validade'), TODA_A_EMPRESA))
      .rejects.toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_REQUIRED', statusCode: 422 });
    await expect(f.production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 1_000, outputLot: { code: 'L1' } }, KEY('nao-controla'), TODA_A_EMPRESA))
      .rejects.toMatchObject({ code: 'INVENTORY_LOT_NOT_TRACKED', statusCode: 422 });
    const done = await (await produce(f, 1_000, 0, { productId: IOGURTE, outputLot: { code: 'lote-b6 ', expiresOn: '2027-01-15' } })).complete();
    const output = done.movements.find((movement) => movement.kind === 'production_output')!;
    expect(f.memory.lotRows(scope).find((lot) => lot.id === output.lotId)).toMatchObject({ code: 'LOTE-B6', expiresOn: '2027-01-15', productId: IOGURTE });
    expect(done.order.outputLot).toEqual({ code: 'LOTE-B6', expiresOn: '2027-01-15', manufacturedOn: null });
  });

  it('estorno da produção pelo valor exato, uma vez: acabado sai pela entrada, componentes voltam pelo consumo (mesmo com o custo médio mudado)', async () => {
    const f = fixture();
    await f.receive(X, 100_000, 40_000);
    await f.receive(Y, 50_000, 5_000);
    await recipe(f, [{ productId: X, factor4: 2_500 }, { productId: Y, factor4: 10_000 }]);
    const { order, complete } = await produce(f, 10_000, 500);
    await complete();
    // Uma compra muda o custo médio de X depois da produção: o estorno NÃO usa o médio do dia.
    await f.receive(X, 2_500, 9_999);
    const preview = await f.production.reversePreview(scope, order.id, TODA_A_EMPRESA);
    expect(preview).toMatchObject({ sufficient: true, outputAvailableQtyMilli: 10_000 });
    expect(preview.movements.map((movement) => [movement.kind, movement.valueCents])).toEqual([['production_consume', 1_000], ['production_consume', 1_000], ['production_output', 2_500]]);
    const reversed = await f.production.reverse(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno'), reason: 'Lote errado SINTETICO' }, TODA_A_EMPRESA);
    expect(reversed.movements.map((movement) => [movement.productId, movement.valueCents])).toEqual([[ACABADO, 2_500], [X, 1_000], [Y, 1_000]]);
    expect(reversed.order).toMatchObject({ status: 'estornada', version: 3, reversedOutputValueCents: 2_500, reversedConsumedValueCents: 2_000, reverseCostDifferenceCents: 0 });
    expect(f.memory.companyRow(scope, ACABADO)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    expect(f.memory.companyRow(scope, X)).toMatchObject({ qtyMilli: 102_500, valueCents: 49_999 });
    expect(f.memory.companyRow(scope, Y)).toMatchObject({ qtyMilli: 50_000, valueCents: 5_000 });
    const moves = f.memory.movements(scope).length;
    // FIX-F5-O4 (B3): o motivo entra na impressão do estorno — a mesma chave com o MESMO corpo repete; com outro motivo → 409.
    expect(await f.production.reverse(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno'), reason: 'Lote errado SINTETICO' }, TODA_A_EMPRESA)).toMatchObject({ replayed: true });
    await expect(f.production.reverse(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno'), reason: 'outro texto' }, TODA_A_EMPRESA))
      .rejects.toMatchObject({ code: 'PRODUCTION_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    await expect(f.production.reverse(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('estorno-2'), reason: 'De novo' }, TODA_A_EMPRESA))
      .rejects.toMatchObject({ code: 'PRODUCTION_ORDER_STATE' });
    expect(f.memory.movements(scope)).toHaveLength(moves);
    expect(f.events.at(-1)?.action).toBe('inventory.production.reverse');
  });

  it('R-F5-17: o razão só estorna production_* por adjustment com reversesMovementId e a MESMA origem (tipo e id) da ordem; origem de OUTRA ordem → 409', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const a = await (await produce(f, 1_000, 0, { key: 'ordem-a' })).complete();
    const b = await (await produce(f, 1_000, 0, { key: 'ordem-b' })).complete();
    const outputA = a.movements.find((movement) => movement.kind === 'production_output')!;
    const consumeA = a.movements.find((movement) => movement.kind === 'production_consume')!;
    const reversal = (movement: typeof outputA, origin: { kind: string; id: string }, key: string): StockMovementRequest => ({
      kind: 'adjustment', productId: movement.productId, locationId: movement.locationId, lotId: movement.lotId, qtyMilli: movement.qtyMilli, reversesMovementId: movement.id,
      origin: { ...origin, lineId: `estorno:${movement.id}` }, effectKey: key, reason: 'Estorno SINTETICO',
    });
    const moves = f.memory.movements(scope).length;
    for (const [movement, origin, key] of [
      [outputA, { kind: 'producao', id: b.order.id }, 'outra-ordem-acabado'],
      [consumeA, { kind: 'producao', id: b.order.id }, 'outra-ordem-consumo'],
      [outputA, { kind: 'estorno_manual', id: a.order.id }, 'outro-tipo'],
      [outputA, { kind: 'teste', id: a.order.id }, 'origem-qualquer'],
    ] as const) {
      await expect(f.post([reversal(movement, origin, key)]), key).rejects.toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE', statusCode: 409 });
    }
    // Saída que não é adjustment (ex.: output) não estorna produção.
    await expect(f.post([{ ...reversal(outputA, { kind: 'producao', id: a.order.id }, 'tipo-output'), kind: 'output' }])).rejects.toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE' });
    expect(f.memory.movements(scope)).toHaveLength(moves);
    // Com a MESMA origem, o razão aceita (é o caminho do serviço) — e uma segunda vez com outra chave é recusada.
    await f.post([reversal(outputA, { kind: 'producao', id: a.order.id }, 'mesma-ordem')]);
    await expect(f.post([reversal(outputA, { kind: 'producao', id: a.order.id }, 'mesma-ordem-2')])).rejects.toMatchObject({ code: 'INVENTORY_MOVEMENT_ALREADY_REVERSED' });
  });

  it('estorno com o acabado já vendido em parte → 409 INVENTORY_INSUFFICIENT_STOCK e nada volta', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const { order, complete } = await produce(f, 4_000);
    await complete();
    await f.post([{ kind: 'sale_output', productId: ACABADO, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: { kind: 'venda', id: 'v1' }, effectKey: 'venda-b6-1', reason: 'Venda SINTETICO' }]);
    const preview = await f.production.reversePreview(scope, order.id, TODA_A_EMPRESA);
    expect(preview).toMatchObject({ sufficient: false, outputAvailableQtyMilli: 3_000 });
    const moves = f.memory.movements(scope).length;
    await expect(f.production.reverse(f.ctx, order.id, { previewHash: preview.previewHash, idempotencyKey: KEY('vendido'), reason: 'Tentativa' }, TODA_A_EMPRESA))
      .rejects.toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
    expect(f.memory.movements(scope)).toHaveLength(moves);
    expect((await f.production.get(scope, order.id, TODA_A_EMPRESA)).status).toBe('concluida');
  });

  it('sem ficha vigente → 409 PRODUCTION_BOM_MISSING; cancelar rascunho (repetir devolve a mesma); concluída não cancela', async () => {
    const f = fixture();
    await expect(f.production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 1_000 }, KEY('sem-ficha'), TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'PRODUCTION_BOM_MISSING', statusCode: 409 });
    await f.receive(X, 10_000, 1_000);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const { order } = await produce(f, 1_000);
    const cancelled = await f.production.cancel(f.ctx, order.id, 'Desisti SINTETICO', TODA_A_EMPRESA);
    expect(cancelled).toMatchObject({ replayed: false, order: { status: 'cancelada', cancelReason: 'Desisti SINTETICO' } });
    expect((await f.production.cancel(f.ctx, order.id, 'Desisti SINTETICO', TODA_A_EMPRESA)).replayed).toBe(true);
    await expect(f.production.preview(scope, order.id, { extraCostCents: 0 }, TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_STATE' });
    const second = await produce(f, 1_000, 0, { key: 'concluida' });
    await second.complete();
    await expect(f.production.cancel(f.ctx, second.order.id, 'Tarde', TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_STATE' });
  });

  it('criar: mesma chave e corpo → a mesma; outro corpo → 409; depósito fora do alcance → 404 igual ao inexistente; ordem fora do alcance → 404', async () => {
    const f = fixture();
    await f.receive(X, 10_000, 1_000, {}, STORE);
    await recipe(f, [{ productId: X, factor4: 10_000 }]);
    const body = { productId: ACABADO, locationId: STORE, qtyMilli: 1_000 };
    const first = await f.production.create(f.ctx, body, KEY('rep'), TODA_A_EMPRESA);
    expect(await f.production.create(f.ctx, { ...body, reason: 'outro texto' }, KEY('rep'), TODA_A_EMPRESA)).toMatchObject({ replayed: true, order: { id: first.order.id } });
    await expect(f.production.create(f.ctx, { ...body, qtyMilli: 2_000 }, KEY('rep'), TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'PRODUCTION_IDEMPOTENCY_CONFLICT' });
    const onlyMain = { visible: (locationId: string) => locationId === MAIN };
    const hidden = await f.production.create(f.ctx, body, KEY('fora'), onlyMain).catch((error: Error & { code: string }) => error);
    const missing = await f.production.create(f.ctx, { ...body, locationId: L(99) }, KEY('inexistente'), TODA_A_EMPRESA).catch((error: Error & { code: string }) => error);
    expect([hidden.code, hidden.message]).toEqual([missing.code, missing.message]);
    expect(hidden.code).toBe('INVENTORY_LOCATION_NOT_FOUND');
    for (const attempt of [
      () => f.production.get(scope, first.order.id, onlyMain),
      () => f.production.preview(scope, first.order.id, { extraCostCents: 0 }, onlyMain),
      () => f.production.cancel(f.ctx, first.order.id, 'x', onlyMain),
      () => f.production.reversePreview(scope, first.order.id, onlyMain),
    ]) await expect(attempt()).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_NOT_FOUND', statusCode: 404 });
    await expect(f.production.get(scope, P(888), TODA_A_EMPRESA)).rejects.toMatchObject({ code: 'PRODUCTION_ORDER_NOT_FOUND', statusCode: 404 });
    expect((await f.production.list(scope, { locationIds: [MAIN], limit: 10, offset: 0 })).items).toEqual([]);
    expect((await f.production.list(scope, { locationIds: [], limit: 10, offset: 0 })).items).toEqual([]);
    expect((await f.production.list(scope, { locationIds: [MAIN, STORE], limit: 10, offset: 0 })).items.map((order) => order.id)).toEqual([first.order.id]);
  });

  it('lista determinística: duas ordens no mesmo instante voltam sempre na mesma ordem (created_at DESC, id DESC)', async () => {
    const f = fixture();
    const backend = inMemoryProductionBackend(f.memory, () => TODAY);
    // Relógio parado: as duas ordens nascem no MESMO instante.
    const frozen = new InMemoryProductionRepository({ now: () => '2026-12-13T13:00:00.000Z' });
    const stopped = { ...backend, repository: frozen, production: frozen };
    const boms = new InventoryBomService<unknown>(stopped);
    const production = new InventoryProductionService<unknown>(stopped);
    await f.receive(X, 10_000, 1_000);
    await boms.createVersion(f.ctx, ACABADO, [{ productId: X, factor4: 10_000 }], TODAY, { idempotencyKey: KEY('ficha-relogio') });
    const a = await production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 1_000 }, KEY('mesmo-a'), TODA_A_EMPRESA);
    const b = await production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 1_000 }, KEY('mesmo-b'), TODA_A_EMPRESA);
    expect(a.order.createdAt).toBe(b.order.createdAt);
    const expected = [a.order.id, b.order.id].sort().reverse();
    for (let round = 0; round < 5; round += 1) {
      expect((await production.list(scope, { locationIds: [MAIN], limit: 10, offset: 0 })).items.map((order) => order.id)).toEqual(expected);
    }
  });

  it('mensagens em português (nenhuma palavra da lista em inglês)', async () => {
    const f = fixture();
    const messages: string[] = [];
    for (const attempt of [
      f.production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 1_000 }, KEY('m1'), TODA_A_EMPRESA),
      f.production.create(f.ctx, { productId: ACABADO, locationId: MAIN, qtyMilli: 0 }, KEY('m2'), TODA_A_EMPRESA),
      f.production.get(scope, P(555), TODA_A_EMPRESA),
      f.production.complete(f.ctx, P(555), { previewHash: '0'.repeat(64), idempotencyKey: KEY('m3'), extraCostCents: -1 }, TODA_A_EMPRESA_SEM_CONFERENCIA),
    ]) messages.push(await attempt.then(() => '', (error: Error) => error.message));
    for (const message of messages) {
      expect(message).not.toBe('');
      expect(message.toLowerCase()).not.toMatch(/\b(the|is|was|not|already|required|invalid)\b/u);
    }
  });
});
