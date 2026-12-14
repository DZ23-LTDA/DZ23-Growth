import { describe, expect, it } from 'vitest';

import { PurchaseError } from '../api/src/purchases/purchases.errors.js';
import { MAX_MONEY_CENTS } from '../shared/src/money.js';
import { BUYER, OWN_ONLY_BUYER, P, PURCHASE_OTHER_SCOPE, accessWith, newKey, purchaseFixture } from './helpers/purchase-fixtures.js';

/*
 * F5-C1: cotação com propostas de vários fornecedores, comparação por item (preço, prazo) e escolha que gera um pedido
 * (rascunho) por fornecedor escolhido — idempotente pela chave da escolha.
 */
async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    if (error instanceof PurchaseError) return error.code;
    const code = (error as { code?: unknown } | undefined)?.code;
    return typeof code === 'string' ? code : `inesperado:${String(error)}`;
  }
}

async function quotationWithThreeSuppliers() {
  const fx = purchaseFixture();
  const buyer = fx.ctx('comprador-1', BUYER);
  const { quotation } = await fx.quotations.create(buyer, {
    items: [{ productId: P.productA, qtyMilli: 10_000 }, { productId: P.productB, qtyMilli: 5000 }, { productId: P.productC, qtyMilli: 2000 }],
    supplierPartyIds: [P.supplierA, P.supplierB, P.supplierC],
    dueOn: '2027-03-20',
  }, newKey('cotacao'));
  // A: mais barato no produto A; B: mais barato no B; C: mais barato no C (e empata com A no produto A, mas com prazo maior).
  await fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [
    { productId: P.productA, unitPriceCents: 150, leadTimeDays: 5 },
    { productId: P.productB, unitPriceCents: 90, leadTimeDays: 5 },
    { productId: P.productC, unitPriceCents: 7000, leadTimeDays: 5 },
  ], '30 dias');
  await fx.quotations.recordProposal(buyer, quotation.id, P.supplierB, [
    { productId: P.productA, unitPriceCents: 160, leadTimeDays: 2 },
    { productId: P.productB, unitPriceCents: 80, leadTimeDays: 2 },
  ], null);
  await fx.quotations.recordProposal(buyer, quotation.id, P.supplierC, [
    { productId: P.productA, unitPriceCents: 150, leadTimeDays: 9 },
    { productId: P.productC, unitPriceCents: 6000, leadTimeDays: 9 },
  ], 'à vista');
  return { fx, buyer, quotation };
}

describe('F5-C1: cotações', () => {
  it('cotação com 3 fornecedores: escolhe o menor por item e gera um pedido por fornecedor', async () => {
    const { fx, buyer, quotation } = await quotationWithThreeSuppliers();
    const comparison = await fx.quotations.compare(buyer, quotation.id);
    expect(comparison.items.map((item) => [item.productId, item.bestSupplierPartyId])).toEqual([
      [P.productA, P.supplierA], [P.productB, P.supplierB], [P.productC, P.supplierC],
    ]);
    expect(comparison.items[0]!.offers.map((offer) => [offer.supplierPartyId, offer.totalCents])).toEqual([
      [P.supplierA, 1500], [P.supplierB, 1600], [P.supplierC, 1500],
    ]);
    expect(comparison.suppliers).toEqual([
      { supplierPartyId: P.supplierA, quotedItems: 3, totalCents: 1500 + 450 + 14_000, maxLeadTimeDays: 5, terms: '30 dias' },
      { supplierPartyId: P.supplierB, quotedItems: 2, totalCents: 1600 + 400, maxLeadTimeDays: 2, terms: null },
      { supplierPartyId: P.supplierC, quotedItems: 2, totalCents: 1500 + 12_000, maxLeadTimeDays: 9, terms: 'à vista' },
    ]);

    const choice = comparison.items.map((item) => ({ productId: item.productId, supplierPartyId: item.bestSupplierPartyId! }));
    const key = newKey('escolha');
    const { orders, replayed } = await fx.quotations.choose(buyer, quotation.id, { choice, locationId: P.location }, key);
    expect(replayed).toBe(false);
    expect(orders.map((order) => [order.number, order.supplierPartyId, order.quotationId, order.status, order.totalCents])).toEqual([
      ['PC-000001', P.supplierA, quotation.id, 'rascunho', 1500],
      ['PC-000002', P.supplierB, quotation.id, 'rascunho', 400],
      ['PC-000003', P.supplierC, quotation.id, 'rascunho', 12_000],
    ]);
    expect(orders[2]!.lines).toMatchObject([{ productId: P.productC, qtyMilli: 2000, unitPriceCents: 6000, purchaseUnit: 'CX', conversionFactor4: 10_000 }]);
    expect((await fx.quotations.get(buyer, quotation.id)).status).toBe('concluida');

    const again = await fx.quotations.choose(buyer, quotation.id, { choice, locationId: P.location }, key);
    expect([again.replayed, again.orders.map((order) => order.id)]).toEqual([true, orders.map((order) => order.id)]);
    const other = choice.map((item) => ({ ...item, supplierPartyId: P.supplierA }));
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice: other, locationId: P.location }, newKey('escolha')))).toBe('PURCHASE_QUOTATION_ALREADY_CHOSEN');
    expect((await fx.orders.list(buyer)).total).toBe(3);
    expect(await codeOf(fx.quotations.recordProposal(buyer, quotation.id, P.supplierB, [{ productId: P.productA, unitPriceCents: 1, leadTimeDays: 1 }], null)))
      .toBe('PURCHASE_QUOTATION_CLOSED');
  });

  it('escolha que deixa item sem fornecedor ou aponta fornecedor sem proposta para o item → 422', async () => {
    const { fx, buyer, quotation } = await quotationWithThreeSuppliers();
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice: [{ productId: P.productA, supplierPartyId: P.supplierA }], locationId: P.location }, newKey('escolha'))))
      .toBe('PURCHASE_QUOTATION_CHOICE_INVALID');
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice: [
      { productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierC }, { productId: P.productC, supplierPartyId: P.supplierC },
    ], locationId: P.location }, newKey('escolha')))).toBe('PURCHASE_QUOTATION_CHOICE_INVALID');
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice: [
      { productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierB }, { productId: P.productC, supplierPartyId: P.supplierC },
    ], locationId: P.inactiveLocation }, newKey('escolha')))).toBe('PURCHASE_LOCATION_INVALID');
    expect((await fx.quotations.get(buyer, quotation.id)).status).toBe('aberta');
    expect((await fx.orders.list(buyer)).total).toBe(0);
  });

  it('proposta de fornecedor não convidado ou com item fora da cotação → 422; regravar troca a proposta inteira', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const { quotation } = await fx.quotations.create(buyer, { items: [{ productId: P.productA, qtyMilli: 1000 }], supplierPartyIds: [P.supplierA], dueOn: '2027-03-20' }, newKey('cotacao'));
    expect(await codeOf(fx.quotations.recordProposal(buyer, quotation.id, P.supplierB, [{ productId: P.productA, unitPriceCents: 1, leadTimeDays: null }], null)))
      .toBe('PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED');
    expect(await codeOf(fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [{ productId: P.productB, unitPriceCents: 1, leadTimeDays: null }], null)))
      .toBe('PURCHASE_QUOTATION_SUPPLIER_NOT_INVITED');
    await fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [{ productId: P.productA, unitPriceCents: 100, leadTimeDays: 3 }], 'boleto');
    const updated = await fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [{ productId: P.productA, unitPriceCents: 95, leadTimeDays: 4 }], null);
    expect(updated.proposals).toEqual([{ supplierPartyId: P.supplierA, productId: P.productA, unitPriceCents: 95, leadTimeDays: 4 }]);
    expect(updated.suppliers).toMatchObject([{ supplierPartyId: P.supplierA, terms: null, respondedBy: 'comprador-1' }]);
  });

  it('criar: chave repetida com mesmo corpo devolve a mesma (replayed); outro corpo → 409; fornecedor sem papel, item que não é produto e repetição → 422', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const input = { items: [{ productId: P.productA, qtyMilli: 1000 }], supplierPartyIds: [P.supplierA, P.supplierB], dueOn: '2027-03-20' };
    const key = newKey('cotacao');
    const first = await fx.quotations.create(buyer, input, key);
    const again = await fx.quotations.create(buyer, input, key);
    expect([again.replayed, again.quotation.id]).toEqual([true, first.quotation.id]);
    expect(await codeOf(fx.quotations.create(buyer, { ...input, dueOn: '2027-03-21' }, key))).toBe('PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT');
    expect(await codeOf(fx.quotations.create(buyer, { ...input, supplierPartyIds: [P.customerOnly] }, newKey('cotacao')))).toBe('PURCHASE_SUPPLIER_INVALID');
    expect(await codeOf(fx.quotations.create(buyer, { ...input, items: [{ productId: P.service, qtyMilli: 1000 }] }, newKey('cotacao')))).toBe('PURCHASE_PRODUCT_INVALID');
    expect(await codeOf(fx.quotations.create(buyer, { ...input, items: [{ productId: P.productA, qtyMilli: 1000 }, { productId: P.productA, qtyMilli: 2000 }] }, newKey('cotacao'))))
      .toBe('PURCHASE_QUOTATION_INVALID');
    expect(await codeOf(fx.quotations.create(buyer, { ...input, supplierPartyIds: [P.supplierA, P.supplierA] }, newKey('cotacao')))).toBe('PURCHASE_QUOTATION_INVALID');
    expect(await codeOf(fx.quotations.create(buyer, { ...input, dueOn: '2027-02-30' }, newKey('cotacao')))).toBe('PURCHASE_QUOTATION_INVALID');
    expect(fx.events.filter((event) => event.action === 'purchases.quotation.create')).toHaveLength(1);
  });

  it('FIX-F5-O1 (M3): "ver" amplo + criar + editar SÓ OS SEUS não escolhe cotação alheia (403 ACCESS_OWN_ONLY) e nenhum pedido nasce', async () => {
    const { fx, quotation } = await quotationWithThreeSuppliers();
    const choice = [
      { productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierB }, { productId: P.productC, supplierPartyId: P.supplierC },
    ];
    const editOwnOnly = accessWith(['view', 'create'], { extra: [{ resource: 'purchases', actions: ['edit'], ownOnly: true }] });
    const intruder = fx.ctx('comprador-2', editOwnOnly);
    // Vê a cotação (ver amplo) e pode criar pedidos, mas editar só os seus: a escolha (que conclui a cotação) é recusada.
    expect((await fx.quotations.get(intruder, quotation.id)).id).toBe(quotation.id);
    expect(await codeOf(fx.quotations.choose(intruder, quotation.id, { choice, locationId: P.location }, newKey('escolha')))).toBe('ACCESS_OWN_ONLY');
    // Sem editar nenhum: 403 ACCESS_ACTION_DENIED antes de ler a cotação.
    expect(await codeOf(fx.quotations.choose(fx.ctx('comprador-3', accessWith(['view', 'create'])), quotation.id, { choice, locationId: P.location }, newKey('escolha'))))
      .toBe('ACCESS_ACTION_DENIED');
    expect((await fx.quotations.get(fx.ctx('dona', BUYER), quotation.id)).status).toBe('aberta');
    expect((await fx.orders.list(fx.ctx('dona', BUYER))).total).toBe(0);
    expect(fx.events.filter((event) => event.action === 'purchases.quotation.choose' || event.action === 'purchases.order.create')).toHaveLength(0);
  });

  it('FIX-F5-O1: escolha repetida com a MESMA chave e outro corpo → 409 PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT; outra chave → ALREADY_CHOSEN', async () => {
    const { fx, buyer, quotation } = await quotationWithThreeSuppliers();
    const choice = [
      { productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierB }, { productId: P.productC, supplierPartyId: P.supplierC },
    ];
    const key = newKey('escolha');
    await fx.quotations.choose(buyer, quotation.id, { choice, locationId: P.location }, key);
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice, locationId: P.unitLocation }, key))).toBe('PURCHASE_QUOTATION_IDEMPOTENCY_CONFLICT');
    expect(await codeOf(fx.quotations.choose(buyer, quotation.id, { choice, locationId: P.location }, newKey('escolha')))).toBe('PURCHASE_QUOTATION_ALREADY_CHOSEN');
  });

  it('FIX-F5-O1: o replay da escolha devolve só os pedidos que quem repete pode ver (unidade fora do alcance fica de fora)', async () => {
    const { fx, quotation } = await quotationWithThreeSuppliers();
    const choice = [
      { productId: P.productA, supplierPartyId: P.supplierA }, { productId: P.productB, supplierPartyId: P.supplierB }, { productId: P.productC, supplierPartyId: P.supplierC },
    ];
    const key = newKey('escolha');
    const withUnit = fx.ctx('comprador-1', BUYER, { businessUnitIds: [P.unit] });
    const first = await fx.quotations.choose(withUnit, quotation.id, { choice, locationId: P.unitLocation }, key);
    expect(first.orders.map((order) => order.businessUnitId)).toEqual([P.unit, P.unit, P.unit]);
    const again = await fx.quotations.choose(withUnit, quotation.id, { choice, locationId: P.unitLocation }, key);
    expect([again.replayed, again.orders.map((order) => order.id)]).toEqual([true, first.orders.map((order) => order.id)]);
    // A mesma pessoa, agora sem a unidade: o replay não devolve pedido que ela não vê.
    const withoutUnit = await fx.quotations.choose(fx.ctx('comprador-1', BUYER), quotation.id, { choice, locationId: P.unitLocation }, key);
    expect([withoutUnit.replayed, withoutUnit.orders]).toEqual([true, []]);
  });

  it('FIX-F5-O1: impressão digital da criação não depende da ordem dos itens nem dos fornecedores; a chave é de quem envia', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', OWN_ONLY_BUYER);
    const key = newKey('cotacao');
    const input = { items: [{ productId: P.productA, qtyMilli: 1000 }, { productId: P.productB, qtyMilli: 2000 }], supplierPartyIds: [P.supplierA, P.supplierB], dueOn: '2027-03-20' };
    const first = await fx.quotations.create(buyer, input, key);
    const reordered = await fx.quotations.create(buyer, { ...input, items: [...input.items].reverse(), supplierPartyIds: [...input.supplierPartyIds].reverse() }, key);
    expect([reordered.replayed, reordered.quotation.id]).toEqual([true, first.quotation.id]);
    // Outra pessoa com a mesma chave: nada revela a cotação alheia (cria a sua; sem 409).
    const other = await fx.quotations.create(fx.ctx('comprador-2', OWN_ONLY_BUYER), { ...input, dueOn: '2027-03-25' }, key);
    expect([other.replayed, other.quotation.id === first.quotation.id, other.quotation.createdBy]).toEqual([false, false, 'comprador-2']);
  });

  it('FIX-F5-O1: total da oferta e soma por fornecedor com teto de centavos (nada passa do inteiro seguro)', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const { quotation } = await fx.quotations.create(buyer, { items: [{ productId: P.productA, qtyMilli: 2000 }, { productId: P.productB, qtyMilli: 1000 }],
      supplierPartyIds: [P.supplierA], dueOn: '2027-03-20' }, newKey('cotacao'));
    // 2 × R$ 999.999.999.999,99 passa do teto: a proposta é recusada (422) e nada é gravado.
    expect(await codeOf(fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [{ productId: P.productA, unitPriceCents: MAX_MONEY_CENTS, leadTimeDays: 1 }], null)))
      .toBe('PURCHASE_QUOTATION_INVALID');
    expect((await fx.quotations.get(buyer, quotation.id)).proposals).toEqual([]);
    // Cada item cabe no teto, mas a soma do fornecedor não: a comparação recusa com 422 (nunca um número inseguro).
    await fx.quotations.recordProposal(buyer, quotation.id, P.supplierA, [
      { productId: P.productA, unitPriceCents: Math.floor(MAX_MONEY_CENTS / 2), leadTimeDays: 1 },
      { productId: P.productB, unitPriceCents: MAX_MONEY_CENTS, leadTimeDays: 1 },
    ], null);
    expect(await codeOf(fx.quotations.compare(buyer, quotation.id))).toBe('PURCHASE_QUOTATION_INVALID');
  });

  it('FIX-F5-O1: "só os seus" da lista vem da mesma decisão de acesso do registro (decideAccess), não de uma conta à parte', async () => {
    const fx = purchaseFixture();
    const own = fx.ctx('comprador-1', OWN_ONLY_BUYER);
    await fx.quotations.create(own, { items: [{ productId: P.productA, qtyMilli: 1000 }], supplierPartyIds: [P.supplierA], dueOn: '2027-03-20' }, newKey('cotacao'));
    await fx.quotations.create(fx.ctx('comprador-2', BUYER), { items: [{ productId: P.productA, qtyMilli: 1000 }], supplierPartyIds: [P.supplierA], dueOn: '2027-03-20' }, newKey('cotacao'));
    expect(await fx.quotations.list(own)).toMatchObject({ total: 1, partial: true });
    // Uma concessão "só os seus" e outra ampla para ver: vale a ampla (igual ao registro).
    const mixed = accessWith(['view'], { ownOnly: true, extra: [{ resource: 'purchases', actions: ['view'], ownOnly: false }] });
    expect(await fx.quotations.list(fx.ctx('comprador-1', mixed))).toMatchObject({ total: 2, partial: false });
    expect(await fx.orders.list(fx.ctx('comprador-1', mixed))).toMatchObject({ partial: false });
  });

  it('cancelar: só a aberta; outra empresa e "só os seus" não acham (404)', async () => {
    const fx = purchaseFixture();
    const buyer = fx.ctx('comprador-1', BUYER);
    const { quotation } = await fx.quotations.create(buyer, { items: [{ productId: P.productA, qtyMilli: 1000 }], supplierPartyIds: [P.supplierA], dueOn: '2027-03-20' }, newKey('cotacao'));
    expect(await codeOf(fx.quotations.get(fx.ctx('comprador-b', BUYER, { scope: PURCHASE_OTHER_SCOPE }), quotation.id))).toBe('PURCHASE_QUOTATION_NOT_FOUND');
    expect(await codeOf(fx.quotations.get(fx.ctx('comprador-2', OWN_ONLY_BUYER), quotation.id))).toBe('PURCHASE_QUOTATION_NOT_FOUND');
    expect((await fx.quotations.list(fx.ctx('comprador-2', OWN_ONLY_BUYER))).items).toEqual([]);
    const cancelled = await fx.quotations.cancel(buyer, quotation.id, 'Compra adiada');
    expect([cancelled.status, cancelled.cancelReason]).toEqual(['cancelada', 'Compra adiada']);
    expect(await codeOf(fx.quotations.cancel(buyer, quotation.id, 'De novo'))).toBe('PURCHASE_QUOTATION_CLOSED');
  });
});
