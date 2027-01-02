import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryStockLedgerRepository, InventoryLedgerError, StockLedgerService, canViewInventoryCost, expandKitComponents, numericToFactor4, stockRequestFingerprint,
  surplusValueCents, withoutCostFields,
} from '../api/src/inventory/ledger/index.js';

import type { InventoryAccountingPort, PostedMovement, StockMovementRequest } from '../api/src/inventory/ledger/index.js';
import type { AccessAction, AccessGrant, AccessResource } from '../shared/src/access-control.js';

/*
 * F5-B2 — serviço do razão de estoque (ADR-0007 §2.1, §2.3–§2.11), sobre o razão em memória (mesmas regras de escrita).
 * As provas no Postgres real (travas, duas conexões, precisão, savepoint) estão nos .integration.test.ts da B2.
 */
const scope = { tenantId: 'tenant-b2', companyId: 'empresa-b2' };
const ACTOR = 'user-estoque';
const P = '10000000-0000-4000-8000-000000000001';
const Q = '10000000-0000-4000-8000-000000000002';
const L = '10000000-0000-4000-8000-000000000003';
const KIT = '10000000-0000-4000-8000-000000000004';
const MAIN = '20000000-0000-4000-8000-000000000001';
const STORE = '20000000-0000-4000-8000-000000000002';
const BACK = '20000000-0000-4000-8000-000000000003';
const UNIT = '30000000-0000-4000-8000-000000000001';
const LOT_A = '40000000-0000-4000-8000-00000000000a';
const LOT_B = '40000000-0000-4000-8000-00000000000b';
const LOT_X = '40000000-0000-4000-8000-00000000000c';

function setup(options: { today?: string; accounting?: InventoryAccountingPort<unknown> } = {}) {
  const repository = new InMemoryStockLedgerRepository();
  repository.seedProduct(scope, { productId: P, name: 'Caneta azul' });
  repository.seedProduct(scope, { productId: Q, name: 'Lápis' });
  repository.seedProduct(scope, { productId: L, name: 'Leite', tracksLots: true, tracksExpiry: true });
  repository.seedProduct(scope, { productId: KIT, name: 'Kit escolar', type: 'kit' });
  repository.seedBusinessUnit(scope, { id: UNIT, code: 'LOJA1', name: 'Loja 1' });
  repository.seedLocation(scope, { id: MAIN, code: 'PRINCIPAL', isDefaultForSales: true });
  repository.seedLocation(scope, { id: STORE, code: 'UN-LOJA1', businessUnitId: UNIT, isDefaultForSales: true });
  repository.seedLocation(scope, { id: BACK, code: 'FUNDOS' });
  const service = new StockLedgerService(repository, { today: () => options.today ?? '2026-12-13', ...(options.accounting ? { accounting: options.accounting } : {}) });
  const post = (requests: StockMovementRequest[], extra: Parameters<typeof service.post>[4] = {}) => repository.transaction((tx) => service.post(tx, scope, ACTOR, requests, extra));
  return { repository, service, post };
}

let sequence = 0;
const key = (label: string) => `teste:${label}:${(sequence += 1)}`;
const origin = (id = 'doc-1', lineId?: string) => ({ kind: 'teste', id, ...(lineId ? { lineId } : {}) });
function entry(productId: string, qtyMilli: number, valueCents: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest {
  return { kind: 'purchase_receipt', productId, locationId: MAIN, lotId: null, qtyMilli, valueCents, origin: origin(), effectKey: key('entrada'), reason: 'Compra SINTETICO', ...extra };
}
function sale(productId: string, qtyMilli: number, extra: Partial<StockMovementRequest> = {}): StockMovementRequest {
  return { kind: 'sale_output', productId, locationId: MAIN, lotId: null, qtyMilli, origin: origin('venda-1'), effectKey: key('venda'), reason: 'Venda SINTETICO', ...extra };
}
const errorOf = async (work: Promise<unknown>) => work.then(() => null, (error: unknown) => error as InventoryLedgerError);
const PORTUGUESE_FORBIDDEN = /\b(the|is|was|not|already|required|invalid)\b/iu;

describe('StockLedgerService.post — custo médio, três saldos e valor (ADR-0007 §2.3)', () => {
  it('entrada de compra soma quantidade e valor nos três saldos', async () => {
    const { repository, post } = setup();
    const [movement] = await post([entry(P, 10_000, 10_000, { locationId: STORE })]);
    expect(movement).toMatchObject({ kind: 'purchase_receipt', qtyMilli: 10_000, valueCents: 10_000, replayed: false, resulting: { companyQtyMilli: 10_000, companyValueCents: 10_000, locationOnHandMilli: 10_000 } });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 10_000, valueCents: 10_000, costUnknown: false });
    expect(repository.unitBalance(scope, UNIT, P)).toBe(10_000);
    expect(repository.balanceRows(scope).find((row) => row.locationId === STORE)).toMatchObject({ onHandMilli: 10_000 });
    const [stored] = repository.movements(scope);
    expect(stored).toMatchObject({ qtyMilli: 10_000, valueCents: 10_000, businessUnitId: UNIT, locationId: STORE, resultingStockMilli: 10_000, resultingValueCents: 10_000 });
  });

  it('saída de venda leva o custo médio NBR 5891 e a saída que zera leva o resto (casos 5 e 6)', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 1_000)]);
    const [first] = await post([sale(P, 1_000)]);
    expect(first).toMatchObject({ valueCents: 333, resulting: { companyQtyMilli: 2_000, companyValueCents: 667 } });
    const [last] = await post([sale(P, 2_000)]);
    expect(last).toMatchObject({ valueCents: 667, resulting: { companyQtyMilli: 0, companyValueCents: 0 } });
    expect(repository.movements(scope).map((row) => row.valueCents)).toEqual([1_000, -333, -667]);
  });

  it.each([
    ['1: entra 10,000 a R$ 100,00', (s: Setup) => s.post([entry(P, 10_000, 10_000)]), { qtyMilli: 10_000, valueCents: 10_000 }, 10_000],
    ['2: + entra 10,000 a R$ 120,00', async (s: Setup) => { await s.post([entry(P, 10_000, 10_000)]); return s.post([entry(P, 10_000, 12_000)]); }, { qtyMilli: 20_000, valueCents: 22_000 }, 12_000],
    ['3: + sai 5,000', async (s: Setup) => { await s.post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]); return s.post([sale(P, 5_000)]); }, { qtyMilli: 15_000, valueCents: 16_500 }, -5_500],
    ['7: entra 3,000 a R$ 10,00; sai 1,500', async (s: Setup) => { await s.post([entry(P, 3_000, 1_000)]); return s.post([sale(P, 1_500)]); }, { qtyMilli: 1_500, valueCents: 500 }, -500],
    ['8: entra 0,005 a R$ 0,01; sai 0,001', async (s: Setup) => { await s.post([entry(P, 5, 1)]); return s.post([sale(P, 1)]); }, { qtyMilli: 4, valueCents: 1 }, 0],
  ] as const)('caso %s da ADR-0007 §2.4 pelo razão', async (_label, run, expected, lastValue) => {
    const s = setup();
    await run(s);
    expect(s.repository.companyRow(scope, P)).toMatchObject(expected);
    const movements = s.repository.movements(scope);
    expect(movements[movements.length - 1]!.valueCents).toBe(lastValue);
  });

  it('cancelar a venda devolve o valor exato da saída (caso 4)', async () => {
    const { repository, post } = setup();
    await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const [out] = await post([sale(P, 5_000)]);
    const [back] = await post([{ ...sale(P, 5_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('estorno') }]);
    expect(back).toMatchObject({ kind: 'sale_reversal', qtyMilli: 5_000, valueCents: 5_500, resulting: { companyQtyMilli: 20_000, companyValueCents: 22_000 } });
    expect(repository.movements(scope).at(-1)).toMatchObject({ reversesMovementId: out!.id, qtyMilli: 5_000, valueCents: 5_500 });
  });

  it('caso 9: devolução de compra de 5,000 da entrada de R$ 120,00 sai por 6000', async () => {
    const { repository, post } = setup();
    const [, receipt] = await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const [back] = await post([{ kind: 'purchase_return', productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, returnsMovementId: receipt!.id, origin: origin('dev-1'), effectKey: key('devcompra'), reason: 'Devolução SINTETICO' }]);
    expect(back).toMatchObject({ valueCents: 6_000, costDifferenceCents: 0 });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 15_000, valueCents: 16_000 });
  });

  it('caso 10: devolução parcial de venda de 2,000 da saída de 5,000 volta 2200', async () => {
    const { repository, post } = setup();
    await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const [out] = await post([sale(P, 5_000)]);
    const [part] = await post([{ ...sale(P, 2_000), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('devparcial') }]);
    expect(part).toMatchObject({ valueCents: 2_200 });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 17_000, valueCents: 18_700 });
  });

  it('caso 11: transferência copia o valor da saída pareada (empresa não muda; D1 −5,000, D2 +5,000)', async () => {
    const { repository, post } = setup();
    await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const moved = await post([
      { kind: 'transfer_out', productId: P, locationId: MAIN, lotId: null, qtyMilli: 5_000, origin: origin('transf-1', 'linha-1'), effectKey: 'transfer:transf-1:linha-1:out', reason: 'Transferência' },
      { kind: 'transfer_in', productId: P, locationId: BACK, lotId: null, qtyMilli: 5_000, origin: origin('transf-1', 'linha-1'), effectKey: 'transfer:transf-1:linha-1:in', reason: 'Transferência' },
    ]);
    expect(moved.map((movement) => [movement.kind, movement.valueCents])).toEqual([['transfer_out', 5_500], ['transfer_in', 5_500]]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 20_000, valueCents: 22_000 });
    expect(repository.balanceRows(scope).map((row) => [row.locationId, row.onHandMilli]).sort()).toEqual([[BACK, 5_000], [MAIN, 15_000]].sort());
  });

  it('caso 12: falta de inventário de 2,000 sai pelo custo médio (2200)', async () => {
    const { repository, post } = setup();
    await post([entry(P, 10_000, 10_000), entry(P, 10_000, 12_000)]);
    const [missing] = await post([{ kind: 'count_adjustment', direction: 'out', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: origin('contagem-1'), effectKey: key('falta'), reason: 'Contagem' }]);
    expect(missing).toMatchObject({ valueCents: 2_200 });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 18_000, valueCents: 19_800 });
  });

  it('propriedade: 500 sequências aleatórias (semente fixa) mantêm valor = Σ razão, valor ≥ 0 e qtd 0 ⇒ valor 0', async () => {
    let state = 20261213 >>> 0;
    const random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const between = (min: number, max: number) => min + Math.floor(random() * (max - min + 1));
    for (let run = 0; run < 500; run += 1) {
      const { repository, post } = setup();
      const outs: PostedMovement[] = [];
      for (let step = 0; step < 6; step += 1) {
        const position = repository.companyRow(scope, P) ?? { qtyMilli: 0, valueCents: 0 };
        const choice = between(0, 3);
        if (choice === 0 || position.qtyMilli === 0) {
          await post([entry(P, between(1, 5_000), between(0, 90_000))]);
        } else if (choice === 1) {
          const [out] = await post([sale(P, between(1, position.qtyMilli))]);
          outs.push(out!);
        } else if (choice === 2 && outs.length > 0) {
          const original = outs.shift()!;
          await post([{ ...sale(P, original.qtyMilli), kind: 'sale_reversal', reversesMovementId: original.id, effectKey: key('estorno') }]);
        } else {
          await post([{ kind: 'adjustment', direction: 'in', productId: P, locationId: MAIN, lotId: null, qtyMilli: between(1, 2_000), origin: origin(), effectKey: key('sobra'), reason: 'Sobra' }]);
        }
        const now = repository.companyRow(scope, P)!;
        const movements = repository.movements(scope);
        expect(now.valueCents).toBe(movements.reduce((sum, row) => sum + row.valueCents, 0));
        expect(now.qtyMilli).toBe(movements.reduce((sum, row) => sum + row.qtyMilli, 0));
        expect(now.valueCents).toBeGreaterThanOrEqual(0);
        if (now.qtyMilli === 0) expect(now.valueCents).toBe(0);
      }
    }
  });
});

type Setup = ReturnType<typeof setup>;

describe('idempotência (ADR-0007 §2.10)', () => {
  it('mesmo effectKey e mesmo corpo devolve replayed', async () => {
    const { repository, post } = setup();
    const request = entry(P, 2_000, 500);
    const [first] = await post([request]);
    const [again] = await post([{ ...request, reason: 'outro texto de exibição (fora do fingerprint)' }]);
    expect(again).toMatchObject({ id: first!.id, replayed: true, qtyMilli: 2_000, valueCents: 500 });
    expect(repository.movements(scope)).toHaveLength(1);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 2_000, valueCents: 500 });
  });

  it('mesmo effectKey com outro corpo → 409 INVENTORY_IDEMPOTENCY_CONFLICT', async () => {
    const { repository, post } = setup();
    const request = entry(P, 2_000, 500);
    await post([request]);
    const error = await errorOf(post([{ ...request, qtyMilli: 3_000 }]));
    expect(error).toMatchObject({ code: 'INVENTORY_IDEMPOTENCY_CONFLICT', statusCode: 409 });
    expect(repository.movements(scope)).toHaveLength(1);
  });

  it('o fingerprint ignora reason e posSaleId e muda com origem, lote e quantidade', () => {
    const base = sale(P, 1_000);
    expect(stockRequestFingerprint({ ...base, reason: 'x' })).toBe(stockRequestFingerprint(base));
    expect(stockRequestFingerprint({ ...base, origin: origin('outra') })).not.toBe(stockRequestFingerprint(base));
    expect(stockRequestFingerprint({ ...base, qtyMilli: 2_000 })).not.toBe(stockRequestFingerprint(base));
    expect(stockRequestFingerprint(base)).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe('nunca saldo negativo, disponível, reserva e bloqueio (ADR-0007 §2.8, §2.11)', () => {
  it('saída acima do disponível → 409 com availableQtyMilli e mensagem em português', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 900)]);
    const error = await errorOf(post([sale(P, 5_000)]));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', statusCode: 409, details: { productId: P, locationId: MAIN, lotId: null, availableQtyMilli: 3_000, requestedQtyMilli: 5_000 } });
    expect(error!.message).toContain('Estoque insuficiente de Caneta azul no depósito PRINCIPAL: disponível 3,000');
    expect(error!.message).toMatch(/Lance uma entrada, transfira de outro depósito ou reduza a quantidade/u);
    expect(repository.movements(scope)).toHaveLength(1);
  });

  it('dois pedidos do mesmo produto na mesma chamada somam a necessidade e nada é gravado se o segundo faltar', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 900)]);
    const error = await errorOf(post([sale(P, 2_000), sale(P, 2_000)]));
    expect(error).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 1_000 } });
    expect(repository.movements(scope)).toHaveLength(1);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 3_000 });
  });

  it('reserva de outro dono reduz o disponível; a do próprio não', async () => {
    const { repository, post } = setup();
    await post([entry(P, 5_000, 5_000)]);
    repository.seedReservation(scope, { locationId: MAIN, productId: P, lotId: null, qtyMilli: 4_000, ownerKind: 'venda', ownerId: 'venda-A', ownerLineId: 'l1' });
    const other = await errorOf(post([sale(P, 2_000)]));
    expect(other).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 1_000 } });
    const [own] = await post([sale(P, 4_000, { consumeReservation: { kind: 'venda', id: 'venda-A', lineId: 'l1' } })]);
    expect(own).toMatchObject({ qtyMilli: 4_000 });
  });

  it('consumir a reserva do próprio dono e baixar na mesma chamada', async () => {
    const { repository, post } = setup();
    await post([entry(P, 5_000, 5_000)]);
    const reservation = repository.seedReservation(scope, { locationId: MAIN, productId: P, lotId: null, qtyMilli: 3_000, ownerKind: 'ordem_servico', ownerId: 'os-1', ownerLineId: 'peca-1' });
    await post([{ ...sale(P, 3_000, { consumeReservation: { kind: 'ordem_servico', id: 'os-1', lineId: 'peca-1' } }), kind: 'service_order_consume' }]);
    expect(repository.reservationRow(scope, reservation)).toMatchObject({ status: 'consumida' });
    expect(repository.balanceRows(scope).find((row) => row.locationId === MAIN)).toMatchObject({ onHandMilli: 2_000, reservedMilli: 0 });
    const again = await errorOf(post([sale(P, 1_000, { consumeReservation: { kind: 'ordem_servico', id: 'os-1', lineId: 'peca-1' } })]));
    expect(again).toMatchObject({ code: 'INVENTORY_RESERVATION_NOT_FOUND' });
  });

  it('bloqueado nunca sai', async () => {
    const { repository, post } = setup();
    await post([entry(P, 5_000, 5_000)]);
    repository.seedBlocked(scope, { locationId: MAIN, productId: P, lotId: null }, 4_500);
    expect(await errorOf(post([sale(P, 1_000)]))).toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 500 } });
  });
});

describe('estorno e devolução (ADR-0007 §2.5)', () => {
  it('estorno de estorno é recusado', async () => {
    const { post } = setup();
    await post([entry(P, 5_000, 5_000)]);
    const [out] = await post([sale(P, 1_000)]);
    const [back] = await post([{ ...sale(P, 1_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('estorno') }]);
    const error = await errorOf(post([{ ...sale(P, 1_000), kind: 'sale_reversal', reversesMovementId: back!.id, effectKey: key('estorno2') }]));
    expect(error).toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE', statusCode: 409 });
    const twice = await errorOf(post([{ ...sale(P, 1_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('estorno3') }]));
    expect(twice).toMatchObject({ code: 'INVENTORY_MOVEMENT_ALREADY_REVERSED' });
  });

  it('devolução parcial: três de 1,000 de uma saída de 3,000 por R$ 10,00 = 333 + 333 + 334', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 1_000)]);
    const [out] = await post([sale(P, 3_000)]);
    const parts: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const [part] = await post([{ ...sale(P, 1_000), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('parte') }]);
      parts.push(part!.valueCents);
    }
    expect(parts).toEqual([333, 333, 334]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 3_000, valueCents: 1_000 });
  });

  it('PEND-328: a volta de uma devolução cancelada sai pelo valor exato, uma vez só, também com lote vencido e custo médio já outro; depois, a saída pode ser devolvida de novo', async () => {
    const { repository, post } = setup({ today: '2026-12-13' });
    repository.seedLot(scope, { id: LOT_X, productId: L, code: 'LX', expiresOn: '2026-12-20' });
    await post([entry(L, 3_000, 1_000, { lotId: LOT_X })]);
    const [out] = await post([sale(L, 2_000, { lotId: LOT_X })]);
    const back = (label: string) => post([{ ...sale(L, 1_000, { lotId: LOT_X }), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key(label) }]);
    const [returned] = await back('volta');
    await post([entry(L, 3_000, 9_000, { lotId: LOT_X })]);
    const before = repository.companyRow(scope, L)!;
    const undo = (extra: Partial<StockMovementRequest> = {}) => service.post([sale(L, 1_000, { lotId: LOT_X, reversesMovementId: returned!.id, effectKey: key('desfeita'), ...extra })]);
    // O lote venceu entre a volta e o cancelamento: a mercadoria já está com o cliente.
    const service = { post: (requests: StockMovementRequest[]) => repository.transaction((tx) => new StockLedgerService(repository, { today: () => '2026-12-27' }).post(tx, scope, ACTOR, requests, {})) };
    for (const wrong of [{ qtyMilli: 500 }, { origin: origin('venda-2') }]) expect((await errorOf(undo(wrong)))?.code).toMatch(/^INVENTORY_/u);
    const [gone] = await undo();
    expect(gone).toMatchObject({ kind: 'sale_output', qtyMilli: 1_000, valueCents: returned!.valueCents });
    expect(repository.companyRow(scope, L)).toMatchObject({ qtyMilli: before.qtyMilli - 1_000, valueCents: before.valueCents - returned!.valueCents });
    expect(await errorOf(undo())).toMatchObject({ code: 'INVENTORY_MOVEMENT_ALREADY_REVERSED' });
    await back('volta');
    await back('volta');
    expect(await errorOf(back('volta'))).toMatchObject({ code: 'INVENTORY_RETURN_EXCEEDS_ORIGINAL' });
  });

  it('PEND-328: só a volta de uma devolução se desfaz por saída: compra, saída e estorno de venda cancelada não', async () => {
    const { post } = setup();
    const [receipt] = await post([entry(P, 5_000, 5_000)]);
    const [out] = await post([sale(P, 1_000)]);
    const [cancelled] = await post([{ ...sale(P, 1_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('estorno') }]);
    for (const movement of [receipt!, out!, cancelled!]) expect(await errorOf(post([sale(P, movement.qtyMilli, { reversesMovementId: movement.id })])), movement.kind).toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE' });
  });

  it('devolver mais que a saída → INVENTORY_RETURN_EXCEEDS_ORIGINAL', async () => {
    const { post } = setup();
    await post([entry(P, 3_000, 1_000)]);
    const [out] = await post([sale(P, 2_000)]);
    await post([{ ...sale(P, 1_500), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('parte') }]);
    const error = await errorOf(post([{ ...sale(P, 1_000), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('parte') }]));
    expect(error).toMatchObject({ code: 'INVENTORY_RETURN_EXCEEDS_ORIGINAL', statusCode: 409 });
  });

  it('estorno total depois de devolução parcial devolve só o que falta', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 1_000)]);
    const [out] = await post([sale(P, 3_000)]);
    await post([{ ...sale(P, 1_000), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('parte') }]);
    const [rest] = await post([{ ...sale(P, 3_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('resto') }]);
    expect(rest).toMatchObject({ qtyMilli: 2_000, valueCents: 667 });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 3_000, valueCents: 1_000 });
  });

  it('estorno total quando as devoluções já somam a saída → 409 INVENTORY_MOVEMENT_FULLY_RETURNED e nada gravado', async () => {
    const { repository, post } = setup();
    await post([entry(P, 2_000, 1_000)]);
    const [out] = await post([sale(P, 2_000)]);
    await post([{ ...sale(P, 2_000), kind: 'sale_reversal', returnsMovementId: out!.id, effectKey: key('tudo') }]);
    const count = repository.movements(scope).length;
    expect(await errorOf(post([{ ...sale(P, 2_000), kind: 'sale_reversal', reversesMovementId: out!.id, effectKey: key('estorno') }])))
      .toMatchObject({ code: 'INVENTORY_MOVEMENT_FULLY_RETURNED', message: 'Esta saída já voltou por inteiro pelas devoluções; não há o que estornar.' });
    expect(repository.movements(scope)).toHaveLength(count);
  });

  it('devolução de compra limitada ao valor em estoque devolve costDifferenceCents', async () => {
    const { repository, post } = setup();
    const [first] = await post([entry(P, 10_000, 10_000)]);
    await post([entry(P, 10_000, 30_000)]);
    // Vende quase tudo pelo médio (2,00/u): ficam 1,000 / 2000. A devolução de 1,000 da entrada de R$ 100,00 deseja 1000.
    await post([sale(P, 19_000)]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 1_000, valueCents: 2_000 });
    const [cheap] = await post([{ kind: 'purchase_return', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, returnsMovementId: first!.id, origin: origin('dev-1'), effectKey: key('devcompra'), reason: 'Devolução' }]);
    // Zera a quantidade: leva TODO o valor da posição (2000); diferença = desejado (1000) − efetivo (2000) = −1000.
    expect(cheap).toMatchObject({ valueCents: 2_000, costDifferenceCents: -1_000, resulting: { companyQtyMilli: 0, companyValueCents: 0 } });
    // Posição menor que o desejado: sai o valor da posição e a diferença fica positiva.
    const s = setup();
    const [receipt] = await s.post([entry(P, 10_000, 12_000)]);
    await s.post([entry(P, 10_000, 0)]);
    await s.post([sale(P, 15_000)]);
    const [limited] = await s.post([{ kind: 'purchase_return', productId: P, locationId: MAIN, lotId: null, qtyMilli: 4_000, returnsMovementId: receipt!.id, origin: origin('dev-2'), effectKey: key('devcompra'), reason: 'Devolução' }]);
    // Posição 5,000 / 3000; desejado 12000 × 4 / 10 = 4800 > 3000 → sai 3000 e a diferença de custo é 1800 (fora do razão).
    expect(limited).toMatchObject({ valueCents: 3_000, costDifferenceCents: 1_800, resulting: { companyQtyMilli: 1_000, companyValueCents: 0 } });
  });

  it('devolução de compra de quantidade que já saiu → 409 INVENTORY_INSUFFICIENT_STOCK', async () => {
    const { post } = setup();
    const [receipt] = await post([entry(P, 5_000, 5_000)]);
    await post([sale(P, 4_000)]);
    expect(await errorOf(post([{ kind: 'purchase_return', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, returnsMovementId: receipt!.id, origin: origin('dev'), effectKey: key('dev'), reason: 'Devolução' }])))
      .toMatchObject({ code: 'INVENTORY_INSUFFICIENT_STOCK' });
  });

  it('estorno manual de entrada sai pelo valor da entrada (não pelo médio) e de saída volta pelo valor exato', async () => {
    const { repository, post } = setup();
    const [manual] = await post([{ kind: 'entry', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, valueCents: 1_000, origin: origin('manual'), effectKey: key('manual'), reason: 'Entrada' }]);
    await post([entry(P, 2_000, 3_000)]);
    const [undo] = await post([{ kind: 'adjustment', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, reversesMovementId: manual!.id, origin: origin('estorno'), effectKey: key('estorno'), reason: 'Estorno' }]);
    expect(undo).toMatchObject({ valueCents: 1_000, costDifferenceCents: 0 });
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 2_000, valueCents: 3_000 });
  });

  it('não se estornam por movimento: abertura, transferência, contagem, produção e recebimento', async () => {
    const { post } = setup();
    const [receipt] = await post([entry(P, 2_000, 1_000)]);
    expect(await errorOf(post([{ kind: 'adjustment', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, reversesMovementId: receipt!.id, origin: origin(), effectKey: key('x'), reason: 'x' }])))
      .toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE' });
    expect(await errorOf(post([{ ...sale(P, 1_000), reversesMovementId: receipt!.id }]))).toMatchObject({ code: 'INVENTORY_MOVEMENT_NOT_REVERSIBLE' });
  });
});

describe('depósito inativo e empresa × depósitos (auditoria das ondas 0+1)', () => {
  it('depósito desativado não movimenta (nem entrada, nem saída), com mensagem em português', async () => {
    const { repository, post } = setup();
    await post([entry(P, 1_000, 100, { locationId: BACK })]);
    await post([{ ...sale(P, 1_000), locationId: BACK }]);
    repository.deactivateLocation(scope, BACK);
    for (const request of [entry(P, 1_000, 100, { locationId: BACK }), { ...sale(P, 1), locationId: BACK }]) {
      const error = await errorOf(post([request]));
      expect(error).toMatchObject({ code: 'INVENTORY_LOCATION_INACTIVE', statusCode: 409 });
      expect(error!.message).toContain('O depósito FUNDOS está desativado');
    }
  });

  it('empresa ≠ Σ depósitos (gravação pelo caminho antigo depois da abertura) → 409 INVENTORY_LEDGER_INCONSISTENT e nada gravado', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 3_000)]);
    repository.seedLegacyMovement(scope, { productId: P, kind: 'pos_sale', qtyMilli: -3_000, effectKey: 'pdv-antigo' });
    const count = repository.movements(scope).length;
    // Sem a recusa, a entrada nova herdaria valor 3000 com quantidade 0 + 1,000 e inflaria o custo médio.
    expect(await errorOf(post([entry(P, 1_000, 100)]))).toMatchObject({ code: 'INVENTORY_LEDGER_INCONSISTENT', details: { companyQtyMilli: 0, locationsQtyMilli: 3_000 } });
    expect(repository.movements(scope)).toHaveLength(count);
  });
});

describe('pedidos recusados antes de travar', () => {
  it('valueCents em saída é recusado', async () => {
    const { repository, post } = setup();
    await post([entry(P, 2_000, 1_000)]);
    for (const kind of ['sale_output', 'transfer_in', 'sale_reversal', 'adjustment', 'purchase_return'] as const) {
      expect(await errorOf(post([{ ...sale(P, 1_000), kind, valueCents: 10 }]))).toMatchObject({ code: 'INVENTORY_VALUE_NOT_ALLOWED', statusCode: 422 });
    }
    expect(repository.movements(scope)).toHaveLength(1);
  });

  it('transfer_in sem par → 422', async () => {
    const { post } = setup();
    await post([entry(P, 2_000, 1_000)]);
    const error = await errorOf(post([{ kind: 'transfer_in', productId: P, locationId: BACK, lotId: null, qtyMilli: 1_000, origin: origin('t', 'l'), effectKey: key('in'), reason: 'x' }]));
    expect(error).toMatchObject({ code: 'INVENTORY_TRANSFER_UNPAIRED', statusCode: 422 });
  });

  it('serviço e kit não têm estoque; depósito e produto de fora → 404; chave com # → 422; reversão e devolução juntas → 422', async () => {
    const { post } = setup();
    expect(await errorOf(post([entry(KIT, 1_000, 1)]))).toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_STOCKABLE' });
    expect(await errorOf(post([entry('10000000-0000-4000-8000-0000000000ff', 1_000, 1)]))).toMatchObject({ code: 'INVENTORY_PRODUCT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(post([entry(P, 1_000, 1, { locationId: '20000000-0000-4000-8000-0000000000ff' })]))).toMatchObject({ code: 'INVENTORY_LOCATION_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(post([entry(P, 1_000, 1, { effectKey: 'a#1' })]))).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID' });
    expect(await errorOf(post([{ ...sale(P, 1), kind: 'sale_reversal', reversesMovementId: P, returnsMovementId: Q }]))).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID' });
    expect(await errorOf(post([{ ...sale(P, 1_000), kind: 'adjustment' }]))).toMatchObject({ code: 'INVENTORY_REQUEST_INVALID' });
    expect(await errorOf(post([entry(P, 0, 1)]))).toMatchObject({ code: 'INVENTORY_QUANTITY_INVALID' });
  });
});

describe('produção, sobra e custo desconhecido (ADR-0007 §2.6, §2.9 (f))', () => {
  it('produção: acabado = Σ consumos + custo adicional', async () => {
    const { repository, post } = setup();
    await post([entry(P, 10_000, 5_000), entry(Q, 4_000, 2_000)]);
    const made = await post([
      { kind: 'production_consume', productId: P, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: origin('op-1'), effectKey: 'op-1:p', reason: 'Produção' },
      { kind: 'production_consume', productId: Q, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('op-1'), effectKey: 'op-1:q', reason: 'Produção' },
      { kind: 'production_output', productId: L, locationId: MAIN, lotId: null, newLot: { code: 'OP1', expiresOn: '2027-06-01' }, qtyMilli: 1_000, valueCents: 300, origin: origin('op-1'), effectKey: 'op-1:acabado', reason: 'Produção' },
    ]);
    expect(made.map((movement) => movement.valueCents)).toEqual([1_000, 500, 1_800]);
    expect(repository.companyRow(scope, L)).toMatchObject({ qtyMilli: 1_000, valueCents: 1_800, costUnknown: false });
  });

  it('sobra com saldo zero entra pelo último custo médio (333,5 → 334, empate par)', async () => {
    const { repository, post } = setup();
    await post([entry(P, 3_000, 1_000)]);
    await post([sale(P, 1_000)]);
    await post([sale(P, 2_000)]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 0, valueCents: 0 });
    const [surplus] = await post([{ kind: 'count_adjustment', direction: 'in', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('contagem'), effectKey: key('sobra'), reason: 'Contagem' }]);
    expect(surplus).toMatchObject({ valueCents: 334 });
    expect(surplusValueCents({ qtyMilli: 20_000, valueCents: 22_000 }, 30_000)).toBe(33_000);
    expect(surplusValueCents({ qtyMilli: 3_000, valueCents: 1_000 }, 1_000)).toBe(333);
  });

  it('entrada com valor limpa cost_unknown (e sem valor marca; produto nunca valorado → sobra marca)', async () => {
    const { repository, post } = setup();
    await post([{ kind: 'count_adjustment', direction: 'in', productId: P, locationId: MAIN, lotId: null, qtyMilli: 1_000, origin: origin('c'), effectKey: key('sobra'), reason: 'Contagem' }]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 1_000, valueCents: 0, costUnknown: true });
    await post([entry(P, 1_000, 0)]);
    expect(repository.companyRow(scope, P)).toMatchObject({ costUnknown: true });
    await post([entry(P, 1_000, 900)]);
    expect(repository.companyRow(scope, P)).toMatchObject({ qtyMilli: 3_000, valueCents: 900, costUnknown: false });
  });
});

describe('lote, validade e FEFO dentro do post (ADR-0007 §2.7)', () => {
  function withLots(today = '2027-01-11') {
    const s = setup({ today });
    s.repository.seedLot(scope, { id: LOT_A, productId: L, code: 'A', expiresOn: '2027-01-10' });
    s.repository.seedLot(scope, { id: LOT_B, productId: L, code: 'B', expiresOn: '2027-02-01' });
    s.repository.seedLot(scope, { id: LOT_X, productId: L, code: 'X', expiresOn: '2027-03-01' });
    return s;
  }

  it('FEFO dentro do post reparte em dois lotes com effect_key #1 e #2', async () => {
    const s = withLots('2027-01-01');
    await s.post([entry(L, 2_000, 2_000, { lotId: LOT_A }), entry(L, 5_000, 5_000, { lotId: LOT_B })]);
    const picks = await s.post([sale(L, 3_000, { effectKey: 'sale-output:v1:l1' })]);
    expect(picks.map((movement) => [movement.lotId, movement.qtyMilli, movement.effectKey])).toEqual([
      [LOT_A, 2_000, 'sale-output:v1:l1#1'], [LOT_B, 1_000, 'sale-output:v1:l1#2'],
    ]);
    const replay = await s.post([sale(L, 3_000, { effectKey: 'sale-output:v1:l1' })]);
    expect(replay.map((movement) => [movement.replayed, movement.effectKey])).toEqual([[true, 'sale-output:v1:l1#1'], [true, 'sale-output:v1:l1#2']]);
    expect(new Set(s.repository.movements(scope).filter((row) => row.effectKey?.startsWith('sale-output')).map((row) => row.fingerprint)).size).toBe(1);
  });

  it('lote vencido não sai por venda (FEFO pula; informado → 409); ajuste pode tirar', async () => {
    const s = withLots('2027-01-11');
    await s.post([entry(L, 2_000, 2_000, { lotId: LOT_A })]);
    expect(await errorOf(s.post([sale(L, 1_000)]))).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED' });
    expect(await errorOf(s.post([sale(L, 1_000, { lotId: LOT_A })]))).toMatchObject({ code: 'INVENTORY_LOT_EXPIRED' });
    const [discard] = await s.post([{ kind: 'adjustment', direction: 'out', productId: L, locationId: MAIN, lotId: null, qtyMilli: 2_000, origin: origin('descarte'), effectKey: key('descarte'), reason: 'Descarte do vencido' }]);
    expect(discard).toMatchObject({ lotId: LOT_A, valueCents: 2_000 });
  });

  it('lote novo criado em T2 pela entrada (mesmo código e outra validade → 409; sem lote → 422)', async () => {
    const s = withLots();
    const [received] = await s.post([entry(L, 1_000, 1_000, { newLot: { code: 'NOVO-1', expiresOn: '2027-05-01' } })]);
    const lot = s.repository.lotRows(scope).find((row) => row.code === 'NOVO-1');
    expect(lot).toMatchObject({ productId: L, expiresOn: '2027-05-01' });
    expect(received).toMatchObject({ lotId: lot!.id });
    const [same] = await s.post([entry(L, 1_000, 1_000, { newLot: { code: 'NOVO-1', expiresOn: '2027-05-01' } })]);
    expect(same!.lotId).toBe(lot!.id);
    // Código normalizado (ruling da B2): espaços nas pontas saem e a caixa não importa — é o mesmo lote.
    const [spaced] = await s.post([entry(L, 1_000, 1_000, { newLot: { code: '  novo-1 ', expiresOn: '2027-05-01' } })]);
    expect(spaced!.lotId).toBe(lot!.id);
    expect(s.repository.lotRows(scope).filter((row) => row.code.toUpperCase() === 'NOVO-1')).toHaveLength(1);
    expect(await errorOf(s.post([entry(L, 1_000, 1_000, { newLot: { code: 'NOVO-1', expiresOn: '2027-09-01' } })]))).toMatchObject({ code: 'INVENTORY_LOT_CONFLICT' });
    expect(await errorOf(s.post([entry(L, 1_000, 1_000)]))).toMatchObject({ code: 'INVENTORY_LOT_REQUIRED', statusCode: 422 });
    expect(await errorOf(s.post([entry(P, 1_000, 1_000, { newLot: { code: 'Z' } })]))).toMatchObject({ code: 'INVENTORY_LOT_NOT_TRACKED' });
    expect(await errorOf(s.post([entry(L, 1_000, 1_000, { newLot: { code: 'SEM-VALIDADE' } })]))).toMatchObject({ code: 'INVENTORY_LOT_EXPIRY_REQUIRED' });
  });
});

describe('kit e ficha técnica (ADR-0007 §2.2)', () => {
  it('kit baixa os componentes com quantidade 4 casas arredondada', () => {
    expect(numericToFactor4('0.3333')).toBe(3_333);
    const result = expandKitComponents({ kitProductId: KIT, qtyMilli: 1_500, components: [{ productId: P, factor4: 3_333 }, { productId: Q, factor4: 20_000 }], origin: origin('v') });
    expect(result.components).toEqual([{ productId: P, qtyMilli: 500 }, { productId: Q, qtyMilli: 3_000 }]);
    expect(expandKitComponents({ kitProductId: KIT, qtyMilli: 1_000, components: [{ productId: P, factor4: 3_333 }], origin: origin('v') }).components).toEqual([{ productId: P, qtyMilli: 333 }]);
  });

  it('componente que arredonda para zero não gera movimento e grava a trilha', async () => {
    const { repository, post } = setup();
    await post([entry(P, 5_000, 5_000)]);
    const expansion = expandKitComponents({ kitProductId: KIT, qtyMilli: 1_000, components: [{ productId: P, factor4: 10_000 }, { productId: Q, factor4: 4 }], origin: origin('venda-kit') });
    expect(expansion.components).toEqual([{ productId: P, qtyMilli: 1_000 }]);
    expect(expansion.roundedToZero).toEqual([expect.objectContaining({ componentProductId: Q, exactQuantity: '0.0004000', factor4: 4 })]);
    const audit = vi.fn(async () => undefined);
    await post(expansion.components.map((component) => sale(component.productId, component.qtyMilli)), { audit, roundedToZero: expansion.roundedToZero });
    expect(repository.movements(scope).filter((row) => row.productId === Q)).toHaveLength(0);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'inventory.component.rounded_to_zero', after: expect.objectContaining({ componentProductId: Q, exactQuantity: '0.0004000' }) }), undefined);
  });
});

describe('ordem de travas, fato contábil e leitura (ADR-0007 §2.9, §2.13)', () => {
  it('post trava T2 → T3 → T4 → T5 antes de qualquer escrita e aplica na ordem dos pedidos', async () => {
    const { repository, post } = setup();
    await post([entry(P, 5_000, 5_000, { locationId: STORE }), entry(Q, 5_000, 5_000)]);
    repository.seedReservation(scope, { locationId: STORE, productId: P, lotId: null, qtyMilli: 1_000, ownerKind: 'venda', ownerId: 'v9', ownerLineId: 'l1' });
    const calls: string[] = [];
    const watched = ['lockReservations', 'insertLots', 'lockCompanyStock', 'lockUnitBalances', 'lockLocationBalances', 'insertMovement', 'updateCompanyStock',
      'updateUnitBalance', 'updateLocationBalance', 'markReservationConsumed'] as const;
    for (const method of watched) {
      // Registra só a 1ª chamada de cada método (a ordem das travas) e devolve o método original.
      const spy = vi.spyOn(repository, method);
      spy.mockImplementationOnce(function recordCall(this: unknown, ...args: unknown[]) {
        calls.push(method);
        spy.mockRestore();
        return Reflect.apply(InMemoryStockLedgerRepository.prototype[method], repository, args);
      });
    }
    const result = await post([sale(Q, 1_000), sale(P, 1_000, { locationId: STORE, consumeReservation: { kind: 'venda', id: 'v9', lineId: 'l1' } })]);
    expect(result.map((movement) => movement.productId)).toEqual([Q, P]);
    const firstWrite = calls.findIndex((call) => call === 'insertMovement' || call.startsWith('update') || call === 'markReservationConsumed');
    expect(firstWrite).toBeGreaterThan(0);
    // Sem lote novo, o insertLots não chega ao armazenamento: as travas vêm T2 (reservas) → T3 → T4 → T5, todas antes da 1ª escrita.
    expect(calls.slice(0, firstWrite)).toEqual(['lockReservations', 'lockCompanyStock', 'lockUnitBalances', 'lockLocationBalances']);
  });

  it('o fato contábil sai uma vez por operação, na mesma chamada, sem os repetidos', async () => {
    const record = vi.fn(async () => undefined);
    const { post } = setup({ accounting: { record } });
    const request = entry(P, 1_000, 100, { origin: origin('compra-1') });
    await post([request, entry(Q, 1_000, 200, { origin: origin('compra-1') })]);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(undefined, scope, [expect.objectContaining({ productId: P }), expect.objectContaining({ productId: Q })], { kind: 'teste', id: 'compra-1' });
    await post([request]);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('available e position leem sem travar; lote nulo soma os lotes dentro da validade', async () => {
    const s = setup({ today: '2027-01-11' });
    s.repository.seedLot(scope, { id: LOT_A, productId: L, code: 'A', expiresOn: '2027-01-10' });
    s.repository.seedLot(scope, { id: LOT_B, productId: L, code: 'B', expiresOn: '2027-02-01' });
    await s.post([entry(L, 2_000, 2_000, { lotId: LOT_A }), entry(L, 3_000, 3_000, { lotId: LOT_B }), entry(P, 4_000, 400)]);
    const available = await s.service.available(undefined, scope, [{ productId: L, locationId: MAIN, lotId: null }, { productId: L, locationId: MAIN, lotId: LOT_A }, { productId: P, locationId: MAIN, lotId: null }]);
    expect([...available.values()]).toEqual([3_000, 2_000, 4_000]);
    expect(await s.service.position(undefined, scope, P)).toEqual({ qtyMilli: 4_000, valueCents: 400, costUnknown: false });
  });

  it('depósito padrão: empresa ou unidade sem nenhum depósito ganha o da abertura; com depósito sem padrão → 409', async () => {
    const repository = new InMemoryStockLedgerRepository();
    const other = { tenantId: 'tenant-b2', companyId: 'empresa-nova' };
    repository.seedBusinessUnit(other, { id: UNIT, code: 'LOJA9', name: 'Loja 9' });
    const service = new StockLedgerService(repository, { today: () => '2026-12-13' });
    expect(await service.resolveDefaultSalesLocation(undefined, other, ACTOR, null)).toMatchObject({ code: 'PRINCIPAL', isDefaultForSales: true, businessUnitId: null });
    expect(await service.resolveDefaultSalesLocation(undefined, other, ACTOR, UNIT)).toMatchObject({ code: 'UN-LOJA9', businessUnitId: UNIT });
    repository.seedLocation(scope, { id: BACK, code: 'SEM-PADRAO', businessUnitId: UNIT });
    expect(await errorOf(service.resolveDefaultSalesLocation(undefined, scope, ACTOR, UNIT))).toMatchObject({ code: 'INVENTORY_DEFAULT_LOCATION_MISSING', statusCode: 409 });
  });
});

describe('quem vê custo (R-F5-08) e mensagens', () => {
  it('custo só para inventory.edit, purchases.view ou leitura do financeiro (e o dono)', () => {
    const grant = (resource: AccessResource, actions: AccessAction[]): AccessGrant => ({ resource, actions, ownOnly: false });
    expect(canViewInventoryCost({ isOwner: true, grants: [] })).toBe(true);
    expect(canViewInventoryCost({ isOwner: false, grants: [grant('inventory', ['view']), grant('sales', ['view', 'edit'])] })).toBe(false);
    const allowed: Array<[AccessResource, AccessAction]> = [['inventory', 'edit'], ['purchases', 'view'], ['finance_payables', 'view'], ['finance_receivables', 'view'], ['bank_accounts', 'view']];
    for (const [resource, action] of allowed) {
      expect(canViewInventoryCost({ isOwner: false, grants: [grant(resource, [action])] })).toBe(true);
    }
    // F5-J2E (R-F5-20): leitura do financeiro "só os seus" não dá custo; estoque editar e compras ver continuam valendo "só os seus".
    const own = (resource: AccessResource, actions: AccessAction[]): AccessGrant => ({ resource, actions, ownOnly: true });
    for (const resource of ['finance_payables', 'finance_receivables', 'bank_accounts'] as const) {
      expect(canViewInventoryCost({ isOwner: false, grants: [grant('inventory', ['view']), own(resource, ['view'])] }), resource).toBe(false);
    }
    expect(canViewInventoryCost({ isOwner: false, grants: [own('inventory', ['view', 'edit'])] })).toBe(true);
    expect(canViewInventoryCost({ isOwner: false, grants: [own('purchases', ['view'])] })).toBe(true);
    expect(canViewInventoryCost(null)).toBe(false);
    expect(withoutCostFields({ qtyMilli: 1, valueCents: 2, stockValueCents: 3 }, false)).toEqual({ qtyMilli: 1 });
    expect(withoutCostFields({ qtyMilli: 1, valueCents: 2 }, true)).toEqual({ qtyMilli: 1, valueCents: 2 });
  });

  it('mensagens em português (nenhuma palavra da lista proibida)', async () => {
    const { post } = setup();
    await post([entry(P, 1_000, 100)]);
    const errors = [
      await errorOf(post([sale(P, 5_000)])),
      await errorOf(post([{ ...sale(P, 1), valueCents: 1 }])),
      await errorOf(post([{ kind: 'transfer_in', productId: P, locationId: BACK, lotId: null, qtyMilli: 1, origin: origin('t', 'l'), effectKey: key('x'), reason: 'x' }])),
      await errorOf(post([entry(KIT, 1, 1)])),
      await errorOf(post([entry(P, 1, 1, { effectKey: 'x#1' })])),
    ];
    for (const error of errors) {
      expect(error).toBeInstanceOf(InventoryLedgerError);
      expect(error!.message).not.toMatch(PORTUGUESE_FORBIDDEN);
    }
  });
});
