import { describe, expect, it } from 'vitest';

import {
  buyerOf, checkOrderMoney, fingerprintOf, itemKeyOf, saleCommandOf, situationOf, snapshotOf, withInformed,
} from '../api/src/marketplaces/orders/order-mapper.js';
import { computeTotals } from '../api/src/sales/sales-totals.js';

import type { MarketplaceOrder, MarketplaceOrderAmounts, MarketplaceOrderItem } from '../api/src/marketplaces/marketplace.port.js';

/*
 * F7-B4: a conta e a leitura do pedido da loja, sem banco. O que não fecha vira atenção, nunca é arredondado para caber. Dados SINTETICOS.
 */
const item = (over: Partial<MarketplaceOrderItem> = {}): MarketplaceOrderItem => ({
  listingId: 'MLB-1', variationId: null, sku: 'SKU-1', title: 'Caneca SINTETICA', qtyMilli: 2_000, unitPriceCents: 4_990, totalCents: 9_980, ...over,
});
/** A loja informa tudo: desconto do vendedor, frete do comprador. */
const said = (shippingCents: number | null, discountCents: number | null, over: Partial<MarketplaceOrderAmounts> = {}): MarketplaceOrderAmounts => ({
  sellerDiscountCents: discountCents, storeDiscountCents: 0, buyerShippingCents: shippingCents, sellerShippingCents: 0, storeShippingCents: 0, feeCents: 0, feePaidBy: 'vendedor', buyerInterestCents: 0, buyerPaidCents: null, ...over,
});
/** A loja não informa nada sobre quem pagou. */
const silent: MarketplaceOrderAmounts = {
  sellerDiscountCents: null, storeDiscountCents: null, buyerShippingCents: null, sellerShippingCents: null, storeShippingCents: null, feeCents: null, feePaidBy: null, buyerInterestCents: null, buyerPaidCents: null,
};
const order = (over: Partial<MarketplaceOrder> = {}): MarketplaceOrder => ({
  externalId: '1001', status: 'aberto', paymentStatus: 'pago', shippingStatus: 'pendente', currency: 'BRL', items: [item()],
  shippingCents: 1_500, discountCents: 500, totalCents: 10_980, createdAt: new Date('2026-12-21T10:00:00Z'), updatedAt: new Date('2026-12-22T10:00:00Z'),
  paidAt: new Date('2026-12-22T02:30:00Z'), cancelledAt: null,
  buyer: { externalId: 'c-1', fiscal: { name: 'Maria SINTETICA', document: '52998224725', address: {
    street: 'Rua SINTETICA', number: '10', complement: null, district: 'Centro', city: 'São Paulo', uf: 'SP', postalCode: '01001000' } } },
  amounts: said(over.shippingCents === undefined ? 1_500 : over.shippingCents, over.discountCents === undefined ? 500 : over.discountCents), ...over,
});
const codeOf = (over: Partial<MarketplaceOrder>) => {
  const money = checkOrderMoney(order(over));
  return money.ok ? 'FECHA' : money.attention.code;
};
const missingOf = (over: Partial<MarketplaceOrder>) => {
  const money = checkOrderMoney(order(over));
  return money.ok || money.attention.code !== 'QUEM_PAGOU_NAO_INFORMADO' ? money : money.attention.detail.faltam;
};

describe('F7-B4: a venda fecha ao centavo com o pedido', () => {
  it('2 × 49,90 + frete 15,00 − desconto 5,00 = 109,80', () => {
    expect(checkOrderMoney(order())).toEqual({ ok: true, itemsCents: 9_980, discountCents: 500, freightCents: 1_500, totalCents: 10_980 });
  });

  it('um centavo de diferença não passa, para mais nem para menos, no total nem na linha', () => {
    expect(codeOf({ totalCents: 10_981 })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ totalCents: 10_979 })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ items: [item({ totalCents: 9_979 })], totalCents: 10_979 })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ items: [item({ qtyMilli: 333, unitPriceCents: 1_000, totalCents: 334 })], shippingCents: 0, discountCents: 0, totalCents: 334 })).toBe('VALOR_NAO_FECHA');
    const failed = checkOrderMoney(order({ totalCents: 10_981 }));
    expect(failed).toMatchObject({ ok: false, attention: { detail: { calculadoCents: 10_980, informadoCents: 10_981 } } });
  });

  it('desconto que a loja banca não diminui a venda; o do vendedor diminui', () => {
    // O comprador viu 109,80 − 10,00 = 99,80; os 10,00 quem paga é a loja, então a venda vale 109,80.
    const detail = { discountCents: 1_500, totalCents: 9_980, amounts: said(1_500, 500, { storeDiscountCents: 1_000 }) };
    expect(checkOrderMoney(order(detail))).toMatchObject({ ok: true, discountCents: 500, totalCents: 10_980 });
    expect(codeOf({ ...detail, amounts: { ...detail.amounts, storeDiscountCents: 999 } })).toBe('VALOR_NAO_FECHA');
  });

  it('juros do parcelamento, tarifa e frete pago pelo vendedor não entram na venda, e o pago pelo comprador é conferido', () => {
    const detail = said(1_500, 500, { sellerShippingCents: 2_300, feeCents: 1_297, buyerInterestCents: 777, buyerPaidCents: 11_757 });
    expect(checkOrderMoney(order({ shippingCents: 3_800, amounts: detail }))).toMatchObject({ ok: true, freightCents: 1_500, totalCents: 10_980 });
    expect(codeOf({ shippingCents: 3_800, amounts: { ...detail, buyerPaidCents: 11_756 } })).toBe('VALOR_NAO_FECHA');
    // Tarifa cobrada do comprador entra no que ele pagou, não na venda.
    expect(codeOf({ shippingCents: 3_800, amounts: { ...detail, feePaidBy: 'comprador' } })).toBe('VALOR_NAO_FECHA');
    expect(checkOrderMoney(order({ shippingCents: 3_800, amounts: { ...detail, feePaidBy: 'comprador', buyerPaidCents: 13_054 } }))).toMatchObject({ ok: true, totalCents: 10_980 });
    expect(snapshotOf(order({ shippingCents: 3_800, amounts: detail }))).toMatchObject({ amounts: { feeCents: 1_297, sellerShippingCents: 2_300, buyerInterestCents: 777 } });
  });

  it('moeda, pedido vazio, quantidade zero e desconto maior que os produtos vão para atenção', () => {
    expect(codeOf({ currency: 'USD' })).toBe('MOEDA_ESTRANGEIRA');
    expect(codeOf({ items: [], totalCents: 1_000 })).toBe('PEDIDO_SEM_ITENS');
    expect(codeOf({ items: [item({ qtyMilli: 0, totalCents: 0 })], totalCents: 1_000 })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ discountCents: 9_981, totalCents: 1_499 })).toBe('VALOR_NAO_FECHA');
  });

  it('item com preço negativo vai para atenção, mesmo quando outro item compensa e o total fecha', () => {
    expect(codeOf({ items: [item(), item({ qtyMilli: 1_000, unitPriceCents: -1_000, totalCents: -1_000 })], totalCents: 9_980 })).toBe('VALOR_NAO_FECHA');
  });

  it('o total da loja é o total que Vendas calcula, em combinações de quantidade e preço', () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const items = Array.from({ length: (seed % 4) + 1 }, (_, index) => {
        const qty = ((seed * 7 + index) % 9) + 1;
        const unit = ((seed * 7919 + index * 104_729) % 90_000) + 1;
        return item({ listingId: `L-${index}`, qtyMilli: qty * 1_000, unitPriceCents: unit, totalCents: qty * unit });
      });
      const gross = items.reduce((sum, line) => sum + line.totalCents, 0);
      const discountCents = (seed * 37) % (gross + 1);
      const shippingCents = (seed * 911) % 5_000;
      const current = order({ items, discountCents, shippingCents, totalCents: gross + shippingCents - discountCents });
      const money = checkOrderMoney(current);
      if (!money.ok) throw new Error('devia fechar');
      const links = new Map(items.map((line) => [itemKeyOf(line)!, { itemId: '0f8fad5b-d9cb-469f-a165-70867728950e', variantId: null }]));
      const command = saleCommandOf({ order: current, money, links, partyId: 'p', issueDate: '2026-12-22', payoutTermDays: 30, salespersonId: null, storeId: 's', storeName: 'Loja' });
      const { totals } = computeTotals({ items: command.items.map((line) => ({ ...line, unitPriceCents: line.unitPriceCents! })), ...(command.discount ? { discount: command.discount } : {}), ...(command.freightCents === undefined ? {} : { freightCents: command.freightCents }) });
      expect(totals.totalCents).toBe(current.totalCents);
      expect(command.installments!.reduce((sum, row) => sum + row.amountCents, 0)).toBe(totals.totalCents);
    }
  });
});

describe('R-F7-50: o que a loja não informou nunca vira valor', () => {
  const plain = { shippingCents: 0, discountCents: 0, totalCents: 9_980 };

  it('sem desconto, frete nem tarifa, segue mesmo que a loja não diga quem pagou', () => {
    expect(checkOrderMoney(order({ ...plain, amounts: silent }))).toEqual({ ok: true, itemsCents: 9_980, discountCents: 0, freightCents: 0, totalCents: 9_980 });
    expect(checkOrderMoney(order({ ...plain, amounts: { ...silent, feeCents: 0 } }))).toMatchObject({ ok: true });
  });

  it('desconto, frete ou tarifa sem dizer quem pagou: pergunta exatamente o que falta', () => {
    expect(missingOf({ ...plain, discountCents: 500, totalCents: 9_480, amounts: silent })).toEqual(['desconto']);
    expect(missingOf({ ...plain, shippingCents: 1_500, totalCents: 11_480, amounts: silent })).toEqual(['frete']);
    expect(missingOf({ ...plain, amounts: { ...silent, feeCents: 1_297 } })).toEqual(['tarifa']);
    expect(missingOf({ amounts: { ...silent, feeCents: 1_297 } })).toEqual(['desconto', 'frete', 'tarifa']);
    expect(checkOrderMoney(order({ amounts: silent }))).toMatchObject({ attention: { detail: { descontoCents: 500, freteCents: 1_500, tarifaCents: null } } });
  });

  it('"não informou" não é zero: desconto ou frete nulo também pergunta', () => {
    expect(missingOf({ ...plain, discountCents: null, amounts: silent })).toEqual(['desconto']);
    expect(missingOf({ ...plain, shippingCents: null, amounts: silent })).toEqual(['frete']);
  });

  it('parte informada: só fecha sozinha se explica o valor inteiro', () => {
    expect(codeOf({ amounts: { ...said(1_500, 500), storeDiscountCents: null, sellerShippingCents: null, storeShippingCents: null } })).toBe('FECHA');
    expect(missingOf({ amounts: { ...said(1_500, 300), storeDiscountCents: null } })).toEqual(['desconto']);
    expect(missingOf({ shippingCents: 3_800, amounts: { ...said(1_500, 500), sellerShippingCents: null } })).toEqual(['frete']);
    // O total prova que não é só falta de informação: a conta não fecha com pagador nenhum.
    expect(codeOf({ totalCents: 10_981, amounts: silent })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ totalCents: 9_479, amounts: silent })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ amounts: said(1_500, 501) })).toBe('VALOR_NAO_FECHA');
    expect(codeOf({ ...plain, amounts: { ...silent, storeDiscountCents: 1 } })).toBe('VALOR_NAO_FECHA');
  });

  it('frete que o vendedor bancou não vira receita dele', () => {
    expect(checkOrderMoney(order({ totalCents: 9_480, amounts: said(0, 500, { sellerShippingCents: 1_500 }) }))).toMatchObject({ ok: true, freightCents: 0, totalCents: 9_480 });
  });

  it('a resposta da pessoa preenche só o que falta; o que a loja informou prevalece', () => {
    const answer = { discount: { sellerCents: 100, storeCents: 400 }, shipping: { buyerCents: 1_500, sellerCents: 0, storeCents: 0 }, fee: { paidBy: 'vendedor' as const } };
    expect(checkOrderMoney(withInformed(order({ amounts: { ...silent, feeCents: 1_297 } }), answer))).toMatchObject({ ok: true, discountCents: 100, freightCents: 1_500, totalCents: 11_380 });
    expect(withInformed(order(), answer)).toEqual(order());
    expect(withInformed(order({ discountCents: null, amounts: { ...silent, buyerShippingCents: 1_500 } }), answer)).toMatchObject({ discountCents: 500, amounts: { sellerDiscountCents: 100, buyerShippingCents: 1_500 } });
    expect(withInformed(order({ amounts: silent }), null)).toEqual(order({ amounts: silent }));
  });

  it('o retrato guarda "não informou" como nulo, e a impressão digital muda quando a loja passa a informar', () => {
    expect(snapshotOf(order({ amounts: silent }))).toMatchObject({ amounts: silent });
    const base = fingerprintOf(order({ amounts: silent }));
    expect(fingerprintOf(order({ amounts: { ...silent, sellerDiscountCents: 0 } }))).not.toBe(base);
    expect(fingerprintOf(order({ amounts: { ...silent, buyerShippingCents: 0 } }))).not.toBe(base);
    // A tarifa costuma chegar depois da venda e não entra no valor dela.
    expect(fingerprintOf(order({ amounts: { ...silent, feeCents: 1_297, feePaidBy: 'vendedor' } }))).toBe(base);
  });
});

describe('F7-B4: em que pé está o pedido', () => {
  it('só "pago" é pago (R-F7-40)', () => {
    const of = (over: Partial<MarketplaceOrder>) => situationOf(order(over));
    expect(of({})).toBe('pago');
    expect(of({ status: 'concluido' })).toBe('pago');
    for (const paymentStatus of ['pendente', 'parcialmente_pago'] as const) expect(of({ paymentStatus })).toBe('aguardando');
    expect(of({ paymentStatus: 'pendente', status: 'concluido', paidAt: new Date() })).toBe('aguardando');
    expect(of({ paymentStatus: 'desconhecido' })).toBe('desconhecido');
    expect(of({ paymentStatus: 'contestado' })).toBe('contestado');
    expect(of({ paymentStatus: 'parcialmente_estornado' })).toBe('estorno_parcial');
    expect(of({ paymentStatus: 'estornado' })).toBe('cancelado');
    expect(of({ status: 'cancelado' })).toBe('cancelado');
  });

  it('a impressão digital muda com valor, item e quantidade; não muda com situação, envio nem comprador', () => {
    const base = fingerprintOf(order());
    for (const same of [{ paymentStatus: 'estornado' as const }, { shippingStatus: 'enviado' as const }, { buyer: null }, { updatedAt: new Date() }]) expect(fingerprintOf(order(same))).toBe(base);
    for (const other of [{ totalCents: 1 }, { items: [item({ qtyMilli: 3_000 })] }, { items: [item({ variationId: 'v' })] }, { discountCents: 1 }]) expect(fingerprintOf(order(other))).not.toBe(base);
  });
});

describe('F7-B4: comprador com o mínimo de dado', () => {
  it('o retrato gravado do pedido não leva nome, documento nem endereço', () => {
    expect(JSON.stringify(snapshotOf(order()))).not.toMatch(/Maria|52998224725|Rua SINTETICA|01001000/u);
  });

  it('comprador completo vira cliente, sem e-mail, telefone nem aviso', () => {
    const buyer = buyerOf(order(), 'Loja SINTETICA');
    expect(buyer.notices).toEqual([]);
    expect(buyer.document).toEqual({ kind: 'cpf', value: '52998224725' });
    expect(buyer.input).toMatchObject({ kind: 'pf', roles: ['customer'], name: 'Maria SINTETICA' });
    expect(buyer.input.addresses).toHaveLength(1);
    expect(Object.keys(buyer.input)).not.toEqual(expect.arrayContaining(['email']));
    expect(buyer.input).not.toHaveProperty('phone');
    expect(buyer.input).not.toHaveProperty('mobile');
  });

  it('CNPJ vira pessoa jurídica', () => {
    const fiscal = { ...order().buyer!.fiscal!, name: 'Empresa SINTETICA Ltda', document: '11444777000161' };
    expect(buyerOf(order({ buyer: { externalId: 'c', fiscal } }), 'Loja').input.kind).toBe('pj');
  });

  it.each([
    ['nome com asteriscos', { name: 'M*** S***' }, 'COMPRADOR_NOME_MASCARADO'],
    ['documento com asteriscos', { document: '982247' }, 'COMPRADOR_SEM_DOCUMENTO'],
    ['documento com dígito errado', { document: '52998224724' }, 'COMPRADOR_SEM_DOCUMENTO'],
    ['sem documento', { document: null }, 'COMPRADOR_SEM_DOCUMENTO'],
  ])('%s: não vira dado do cadastro', (_name, change, notice) => {
    const fiscal = { ...order().buyer!.fiscal!, ...change };
    const buyer = buyerOf(order({ buyer: { externalId: 'c', fiscal } }), 'Loja SINTETICA');
    expect(buyer.notices).toContain(notice);
    expect(JSON.stringify(buyer.input)).not.toContain('*');
    if (notice === 'COMPRADOR_SEM_DOCUMENTO') expect(buyer.document).toBeNull();
  });

  it('endereço mascarado, incompleto ou com CEP/UF inválido não entra no cadastro', () => {
    const address = order().buyer!.fiscal!.address!;
    for (const change of [{ street: 'R** S*****' }, { street: 'XXXXXX' }, { city: '***' }, { postalCode: '01***000' }, { postalCode: '0100100' }, { uf: 'ZZ' }, { street: ' ' }]) {
      const fiscal = { ...order().buyer!.fiscal!, address: { ...address, ...change } };
      const buyer = buyerOf(order({ buyer: { externalId: 'c', fiscal } }), 'Loja');
      expect(buyer.input.addresses, JSON.stringify(change)).toBeUndefined();
      expect(buyer.notices).toContain('COMPRADOR_ENDERECO_MASCARADO');
    }
  });

  it('sem comprador nenhum ainda há venda, com nome genérico', () => {
    const buyer = buyerOf(order({ buyer: null }), 'Loja SINTETICA');
    expect(buyer.input.name).toBe('Comprador Loja SINTETICA');
    expect(buyer.identity).toBe('pedido:1001');
  });
});

describe('F7-B4: a chave da correspondência', () => {
  it('anúncio e variação primeiro; SKU só quando não há anúncio; nada quando não há nenhum', () => {
    expect(itemKeyOf(item({ listingId: 'A', variationId: 'V' }))).toBe('anuncio:A|V');
    expect(itemKeyOf(item({ listingId: 'A', variationId: null }))).toBe('anuncio:A|');
    expect(itemKeyOf(item({ listingId: null, sku: 'S1' }))).toBe('sku:S1');
    expect(itemKeyOf(item({ listingId: null, sku: ' ' }))).toBeNull();
  });
});
