import { describe, expect, it } from 'vitest';

import { computeLineTotalCents, computeOrderTotals, installmentAmounts, normalizePaymentTerms } from '../api/src/purchases/orders/order-totals.js';
import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { BUYER, BUYER_APPROVER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, newKey, planOrderInput, purchaseFixture } from './helpers/purchase-fixtures.js';

import type { AccessDeniedError } from '../api/src/access-control/require-access.js';

/*
 * F5-C1: serviço do pedido de compra em memória — totais no servidor em centavos (meio-par), condição de pagamento,
 * numeração, idempotência, versão otimista, histórico só inserção e visibilidade ("só os seus", unidade, outra empresa).
 */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof PurchaseError) return error.code;
    const code = (error as AccessDeniedError | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

describe('F5-C1: totais do pedido em centavos', () => {
  it('total do pedido = Σ linhas + frete + seguro + outras − desconto, em centavos', () => {
    // 1,500 × R$ 33,33 = 4999,5 → 5000 (meio-par: 4999 é ímpar, sobe para o par); 2,000 × R$ 10,00 = 2000; frete 1000 → 8000.
    expect(computeLineTotalCents({ qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, ipiCents: 0, icmsStCents: 0 })).toBe(5000);
    expect(computeLineTotalCents({ qtyMilli: 2000, unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0 })).toBe(2000);
    // 0,500 × R$ 0,05 = 2,5 → 2 (meio-par: 2 já é par).
    expect(computeLineTotalCents({ qtyMilli: 500, unitPriceCents: 5, discountCents: 0, ipiCents: 0, icmsStCents: 0 })).toBe(2);
    // linha com desconto, IPI e ST: 10,000 × R$ 12,00 = 12000 − 500 + 600 + 300 = 12400.
    expect(computeLineTotalCents({ qtyMilli: 10_000, unitPriceCents: 1200, discountCents: 500, ipiCents: 600, icmsStCents: 300 })).toBe(12_400);
    const totals = computeOrderTotals({
      lines: [
        { qtyMilli: 1500, unitPriceCents: 3333, discountCents: 0, ipiCents: 0, icmsStCents: 0 },
        { qtyMilli: 2000, unitPriceCents: 1000, discountCents: 0, ipiCents: 0, icmsStCents: 0 },
      ],
      freightCents: 1000, insuranceCents: 0, otherCents: 0, discountCents: 0,
    });
    expect(totals).toEqual({ lineTotals: [5000, 2000], goodsCents: 7000, totalCents: 8000 });
    const all = computeOrderTotals({ lines: [{ qtyMilli: 1000, unitPriceCents: 10_000, discountCents: 0, ipiCents: 0, icmsStCents: 0 }],
      freightCents: 500, insuranceCents: 200, otherCents: 100, discountCents: 300 });
    expect(all.totalCents).toBe(10_500);
  });

  it('desconto maior que a linha ou que o pedido → 422 PURCHASE_ORDER_INVALID (nunca total negativo)', () => {
    expect(() => computeLineTotalCents({ qtyMilli: 1000, unitPriceCents: 100, discountCents: 101, ipiCents: 0, icmsStCents: 0 })).toThrow(PurchaseError);
    expect(() => computeOrderTotals({ lines: [{ qtyMilli: 1000, unitPriceCents: 100, discountCents: 0, ipiCents: 0, icmsStCents: 0 }],
      freightCents: 0, insuranceCents: 0, otherCents: 0, discountCents: 101 })).toThrow(PurchaseError);
  });

  it('parcelas 30/60/90 somam o total', () => {
    const terms = normalizePaymentTerms({ installments: [{ days: 30, percentPpm: 333_333 }, { days: 60, percentPpm: 333_333 }, { days: 90, percentPpm: 333_334 }] });
    const parts = installmentAmounts(10_000, terms);
    expect(parts.map((part) => part.days)).toEqual([30, 60, 90]);
    expect(parts.reduce((sum, part) => sum + part.amountCents, 0)).toBe(10_000);
    expect(parts.map((part) => part.amountCents)).toEqual([3333, 3333, 3334]);
    expect(installmentAmounts(8000, normalizePaymentTerms(undefined))).toEqual([{ days: 0, percentPpm: 1_000_000, amountCents: 8000 }]);
  });

  it('condição que não soma 100%, com dia fora da faixa ou vazia → 422 PURCHASE_TERMS_INVALID', () => {
    const invalid = [
      { installments: [{ days: 30, percentPpm: 500_000 }] },
      { installments: [] },
      { installments: [{ days: -1, percentPpm: 1_000_000 }] },
      { installments: [{ days: 3651, percentPpm: 1_000_000 }] },
      { installments: [{ days: 30, percentPpm: 0 }, { days: 60, percentPpm: 1_000_000 }] },
      { installments: [{ days: 30, percentPpm: 500_000.5 }, { days: 60, percentPpm: 499_999.5 }] },
    ];
    for (const terms of invalid) {
      let code: string | undefined;
      try {
        normalizePaymentTerms(terms);
      } catch (error) {
        code = (error as PurchaseError).code;
      }
      expect(code, JSON.stringify(terms)).toBe('PURCHASE_TERMS_INVALID');
    }
  });
});

describe('F5-C1: criar, alterar e ler pedidos', () => {
  it('cria em rascunho com número PC-000001, totais do servidor, padrões da linha e evento "criado" + trilha', async () => {
    const fx = purchaseFixture();
    const { order, replayed } = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput(), newKey());
    expect(replayed).toBe(false);
    expect(order).toMatchObject({ number: 'PC-000001', status: 'rascunho', goodsCents: 7000, freightCents: 1000, totalCents: 8000, version: 1,
      createdBy: 'comprador-1', businessUnitId: null, paymentTerms: { installments: [{ days: 0, percentPpm: 1_000_000 }] } });
    expect(order.lines.map((line) => [line.lineNo, line.lineTotalCents, line.purchaseUnit, line.conversionFactor4, line.description, line.receivedQtyMilli]))
      .toEqual([[1, 5000, 'UN', 10_000, 'Parafuso SINTETICO', 0], [2, 2000, 'UN', 10_000, 'Porca SINTETICO', 0]]);
    expect(order).not.toHaveProperty('idempotencyKey');
    const second = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput(), newKey());
    expect(second.order.number).toBe('PC-000002');
    expect((await fx.orders.timeline(fx.ctx('comprador-1', BUYER), order.id)).map((event) => event.kind)).toEqual(['criado']);
    expect(fx.events.filter((event) => event.action === 'purchases.order.create')).toHaveLength(2);
  });

  it('mesma chave e mesmo corpo devolve o mesmo pedido (replayed); outro corpo → 409 PURCHASE_ORDER_IDEMPOTENCY_CONFLICT', async () => {
    const fx = purchaseFixture();
    const key = newKey();
    const first = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput(), key);
    const again = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput(), key);
    expect([again.replayed, again.order.id, again.order.number]).toEqual([true, first.order.id, 'PC-000001']);
    expect(await codeOf(fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ freightCents: 999 }), key))).toBe('PURCHASE_ORDER_IDEMPOTENCY_CONFLICT');
    expect((await fx.orders.list(fx.ctx('comprador-1', BUYER))).total).toBe(1);
  });

  it('FIX-F5-O1: a chave é de quem envia — a mesma chave usada por outra pessoa não revela o pedido dela (cria outro, sem 409)', async () => {
    const fx = purchaseFixture();
    const key = newKey();
    const mine = await fx.orders.create(fx.ctx('comprador-1', OWN_ONLY_BUYER), planOrderInput(), key);
    // Outra pessoa, "só os seus", com a MESMA chave e outro corpo: resposta de quem nunca viu a chave (pedido novo).
    const other = await fx.orders.create(fx.ctx('comprador-2', OWN_ONLY_BUYER), planOrderInput({ freightCents: 999 }), key);
    expect([other.replayed, other.order.id === mine.order.id, other.order.createdBy]).toEqual([false, false, 'comprador-2']);
    // E com o mesmo corpo também não devolve o pedido alheio.
    const third = await fx.orders.create(fx.ctx('comprador-3', OWN_ONLY_BUYER), planOrderInput(), key);
    expect([third.replayed, third.order.createdBy]).toEqual([false, 'comprador-3']);
    // Quem criou continua tendo o replay da própria chave.
    expect((await fx.orders.create(fx.ctx('comprador-1', OWN_ONLY_BUYER), planOrderInput(), key)).order.id).toBe(mine.order.id);
  });

  it('FIX-F5-O1: replay da própria chave de um pedido que a pessoa deixou de ver (unidade fora do alcance) → 404 igual ao inexistente', async () => {
    const fx = purchaseFixture();
    const key = newKey();
    await fx.orders.create(fx.ctx('comprador-1', BUYER, { businessUnitIds: [P.unit] }), planOrderInput({ locationId: P.unitLocation }), key);
    expect(await codeOf(fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ locationId: P.unitLocation }), key))).toBe('PURCHASE_ORDER_NOT_FOUND');
    expect(await codeOf(fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput(), key))).toBe('PURCHASE_ORDER_NOT_FOUND');
  });

  it('fornecedor sem papel supplier → 422', async () => {
    const fx = purchaseFixture();
    expect(await codeOf(fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ supplierPartyId: P.customerOnly }), newKey()))).toBe('PURCHASE_SUPPLIER_INVALID');
    expect(await codeOf(fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ supplierPartyId: P.otherCompanySupplier }), newKey()))).toBe('PURCHASE_SUPPLIER_INVALID');
  });

  it('item que não é produto, depósito inválido, unidade divergente e linha repetida/vazia → 422', async () => {
    const fx = purchaseFixture();
    const ctx = fx.ctx('comprador-1', BUYER, { businessUnitIds: [P.unit] });
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ lines: [{ productId: P.service, qtyMilli: 1000, unitPriceCents: 100 }] }), newKey()))).toBe('PURCHASE_PRODUCT_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ locationId: P.inactiveLocation }), newKey()))).toBe('PURCHASE_LOCATION_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ locationId: P.otherCompanyLocation }), newKey()))).toBe('PURCHASE_LOCATION_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ locationId: P.unitLocation, businessUnitId: 'd0000000-0000-4000-8000-0000000000ff' }), newKey())))
      .toBe('PURCHASE_LOCATION_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ lines: [] }), newKey()))).toBe('PURCHASE_ORDER_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ lines: [{ productId: P.productA, qtyMilli: 0, unitPriceCents: 100 }] }), newKey()))).toBe('PURCHASE_ORDER_INVALID');
    expect(await codeOf(fx.orders.create(ctx, planOrderInput({ lines: [{ productId: P.productA, qtyMilli: 1000, unitPriceCents: 100, conversionFactor4: 0 }] }), newKey())))
      .toBe('PURCHASE_ORDER_INVALID');
    const unitOrder = await fx.orders.create(ctx, planOrderInput({ locationId: P.unitLocation }), newKey());
    expect(unitOrder.order.businessUnitId).toBe(P.unit);
  });

  it('depósito de unidade que a pessoa não alcança → 422 PURCHASE_LOCATION_INVALID (igual ao inexistente, FIX-F5-O1); quem não vê a unidade recebe 404', async () => {
    const fx = purchaseFixture();
    // Nada revela que o depósito existe: mesma resposta (código e mensagem) do depósito inexistente.
    const outOfReach = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ locationId: P.unitLocation }), newKey()).catch((error: unknown) => error);
    const missing = await fx.orders.create(fx.ctx('comprador-1', BUYER), planOrderInput({ locationId: 'c0000000-0000-4000-8000-0000000000ee' }), newKey()).catch((error: unknown) => error);
    expect(outOfReach).toBeInstanceOf(PurchaseError);
    expect([(outOfReach as PurchaseError).code, (outOfReach as PurchaseError).message]).toEqual([(missing as PurchaseError).code, (missing as PurchaseError).message]);
    expect((outOfReach as PurchaseError).code).toBe('PURCHASE_LOCATION_INVALID');
    const { order } = await fx.orders.create(fx.ctx('comprador-2', BUYER, { businessUnitIds: [P.unit] }), planOrderInput({ locationId: P.unitLocation }), newKey());
    expect(await codeOf(fx.orders.get(fx.ctx('comprador-1', BUYER), order.id))).toBe('PURCHASE_ORDER_NOT_FOUND');
    expect((await fx.orders.list(fx.ctx('comprador-1', BUYER))).items).toEqual([]);
    expect((await fx.orders.get(fx.ctx('dona', { ...BUYER_APPROVER, isOwner: true }), order.id)).id).toBe(order.id);
  });

  it('versão velha no PATCH → 409 PURCHASE_ORDER_CONCURRENT_UPDATE', async () => {
    const fx = purchaseFixture();
    const ctx = fx.ctx('comprador-1', BUYER);
    const { order } = await fx.orders.create(ctx, planOrderInput(), newKey());
    const edited = await fx.orders.update(ctx, order.id, { freightCents: 2000 }, 1);
    expect([edited.version, edited.freightCents, edited.totalCents]).toEqual([2, 2000, 9000]);
    expect(await codeOf(fx.orders.update(ctx, order.id, { freightCents: 3000 }, 1))).toBe('PURCHASE_ORDER_CONCURRENT_UPDATE');
    expect(await codeOf(fx.orders.update(ctx, order.id, {}, 2))).toBe('PURCHASE_ORDER_PATCH_EMPTY');
    const lines = await fx.orders.update(ctx, order.id, { lines: [{ productId: P.productC, qtyMilli: 2000, unitPriceCents: 6000, purchaseUnit: 'CX', conversionFactor4: 120_000 }] }, 2);
    expect(lines.lines).toMatchObject([{ lineNo: 1, productId: P.productC, purchaseUnit: 'CX', conversionFactor4: 120_000, lineTotalCents: 12_000 }]);
    expect(lines.totalCents).toBe(14_000);
    const timeline = await fx.orders.timeline(ctx, order.id);
    expect(timeline.map((event) => event.kind)).toEqual(['criado', 'alterado', 'alterado']);
    expect(timeline[1]!.details).toMatchObject({ changed: ['freightCents'], totalBeforeCents: 8000, totalAfterCents: 9000 });
  });

  it('pedido enviado não muda (409 PURCHASE_ORDER_NOT_EDITABLE) e outra empresa não acha o pedido (404)', async () => {
    const fx = purchaseFixture();
    const ctx = fx.ctx('comprador-1', BUYER);
    const { order } = await fx.orders.create(ctx, planOrderInput(), newKey());
    await fx.orders.submit(ctx, order.id);
    expect(await codeOf(fx.orders.update(ctx, order.id, { freightCents: 1 }, 2))).toBe('PURCHASE_ORDER_NOT_EDITABLE');
    expect(await codeOf(fx.orders.get(fx.ctx('comprador-b', BUYER, { scope: PURCHASE_OTHER_SCOPE }), order.id))).toBe('PURCHASE_ORDER_NOT_FOUND');
  });

  it('"só os seus": vê e edita só os pedidos que criou; o dos outros é 404', async () => {
    const fx = purchaseFixture();
    const mine = await fx.orders.create(fx.ctx('comprador-1', OWN_ONLY_BUYER), planOrderInput(), newKey());
    const theirs = await fx.orders.create(fx.ctx('comprador-2', BUYER), planOrderInput(), newKey());
    const list = await fx.orders.list(fx.ctx('comprador-1', OWN_ONLY_BUYER));
    expect([list.items.map((item) => item.id), list.total, list.partial]).toEqual([[mine.order.id], 1, true]);
    expect(await codeOf(fx.orders.get(fx.ctx('comprador-1', OWN_ONLY_BUYER), theirs.order.id))).toBe('PURCHASE_ORDER_NOT_FOUND');
    expect(await codeOf(fx.orders.update(fx.ctx('comprador-1', OWN_ONLY_BUYER), theirs.order.id, { freightCents: 1 }, 1))).toBe('PURCHASE_ORDER_NOT_FOUND');
    expect((await fx.orders.list(fx.ctx('comprador-2', BUYER))).partial).toBe(false);
  });

  it('linha do tempo em ordem estável', async () => {
    const fx = purchaseFixture();
    const ctx = fx.ctx('comprador-1', BUYER_APPROVER);
    const { order } = await fx.orders.create(ctx, planOrderInput(), newKey());
    await fx.orders.update(ctx, order.id, { notes: 'Entregar pela manhã' }, 1);
    await fx.orders.submit(ctx, order.id);
    await fx.orders.reject(ctx, order.id, 'Preço alto, renegociar');
    const first = await fx.orders.timeline(ctx, order.id);
    const second = await fx.orders.timeline(ctx, order.id);
    // O relógio é fixo: os quatro eventos têm o mesmo instante e o desempate é o id (sempre a mesma ordem).
    expect(new Set(first.map((event) => event.occurredAt)).size).toBe(1);
    expect(first.map((event) => event.id)).toEqual(second.map((event) => event.id));
    expect(first.map((event) => event.id)).toEqual([...first.map((event) => event.id)].sort());
    expect(first.map((event) => event.kind).sort()).toEqual(['alterado', 'criado', 'enviado', 'recusado']);
    expect(first.find((event) => event.kind === 'recusado')).toMatchObject({ fromStatus: 'aguardando_aprovacao', toStatus: 'rascunho', details: { reason: 'Preço alto, renegociar' } });
  });

  it('lista com filtro por situação, contadores do recorte e ordem do mais novo para o mais antigo', async () => {
    let tick = Date.parse('2027-03-10T12:00:00.000Z');
    const fx = purchaseFixture({ now: () => new Date(tick) });
    const ctx = fx.ctx('comprador-1', BUYER);
    const a = await fx.orders.create(ctx, planOrderInput(), newKey());
    tick += 1000;
    const b = await fx.orders.create(ctx, planOrderInput(), newKey());
    tick += 1000;
    await fx.orders.submit(ctx, b.order.id);
    const all = await fx.orders.list(ctx);
    expect(all.items.map((item) => item.id)).toEqual([b.order.id, a.order.id]);
    expect(all.counters).toMatchObject({ rascunho: 1, aguardando_aprovacao: 1, aprovado: 0 });
    const drafts = await fx.orders.list(ctx, { status: 'rascunho' });
    expect([drafts.items.map((item) => item.id), drafts.total]).toEqual([[a.order.id], 1]);
  });

  it('cancelar: rascunho com delete; enviado exige approve; parcialmente recebido → 409', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const draft = await fx.orders.create(buyer, planOrderInput(), newKey());
    const cancelled = await fx.orders.cancel(buyer, draft.order.id, 'Não precisa mais');
    expect([cancelled.status, cancelled.cancelReason, cancelled.cancelledBy]).toEqual(['cancelado', 'Não precisa mais', 'comprador-1']);
    const sent = await fx.orders.create(buyer, planOrderInput(), newKey());
    await fx.orders.submit(buyer, sent.order.id);
    expect(await codeOf(fx.orders.cancel(buyer, sent.order.id, 'Desisti'))).toBe('ACCESS_ACTION_DENIED');
    expect((await fx.orders.cancel(fx.ctx('gerente-1', BUYER_APPROVER), sent.order.id, 'Fornecedor sem prazo')).status).toBe('cancelado');
    expect(await codeOf(fx.orders.cancel(fx.ctx('gerente-1', BUYER_APPROVER), sent.order.id, 'De novo'))).toBe('PURCHASE_ORDER_STATUS_INVALID');
    // Recebimento parcial (C2) simulado direto no repositório: o pedido parcialmente recebido não cancela.
    const partial = await fx.orders.create(buyer, planOrderInput(), newKey());
    await fx.backend.orders.updateStatus(undefined, fx.ctx('x').scope, partial.order.id, { status: 'parcialmente_recebido', version: 2, updatedBy: 'c2',
      submittedAt: '2027-03-10T12:00:00.000Z', submittedBy: 'c2', approvedAt: '2027-03-10T12:00:00.000Z', approvedBy: 'c2' }, 1);
    expect(await codeOf(fx.orders.cancel(fx.ctx('gerente-1', BUYER_APPROVER), partial.order.id, 'Parar'))).toBe('PURCHASE_ORDER_PARTIALLY_RECEIVED');
  });
});
