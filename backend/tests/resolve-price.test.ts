import { describe, expect, it } from 'vitest';

import { PricingError, resolveUnitPrice } from '../api/src/pricing/index.js';

import type { PriceList, PricingCatalogItem } from '../api/src/pricing/index.js';

/*
 * F2-C1: precedência do preço unitário (tabela de casos, um por camada):
 *   item da lista (com variação, depois sem) → percentual da lista sobre o preço da variação ou do
 *   item → preço da variação → preço do item. Lista inativa, fora da validade ou que não vale para o
 *   tipo do item é ignorada por inteiro.
 */
const ITEM = 'f1c1a000-0000-4000-8000-000000000001';
const VARIANT_P = 'f1c1a000-0000-4000-8000-0000000000a1';
const VARIANT_G = 'f1c1a000-0000-4000-8000-0000000000a2';
const SERVICE = 'f1c1a000-0000-4000-8000-000000000002';
const KIT = 'f1c1a000-0000-4000-8000-000000000003';

const product: PricingCatalogItem = {
  id: ITEM,
  type: 'produto',
  salePriceCents: 1999,
  variants: [
    { id: VARIANT_P, salePriceCents: 2500 },
    { id: VARIANT_G },
  ],
};
const service: PricingCatalogItem = { id: SERVICE, type: 'servico', salePriceCents: 10000, variants: [] };
const kit: PricingCatalogItem = { id: KIT, type: 'kit', salePriceCents: 5000, variants: [] };

function list(overrides: Partial<PriceList> = {}): PriceList {
  return {
    id: 'f1c1b000-0000-4000-8000-000000000001',
    name: 'Atacado',
    kind: 'fixa',
    appliesTo: 'todos',
    active: true,
    items: [],
    ...overrides,
  };
}

const on = '2026-12-02';

describe('resolveUnitPrice: precedência', () => {
  const cases: Array<{ name: string; input: Parameters<typeof resolveUnitPrice>[0]; expected: ReturnType<typeof resolveUnitPrice> }> = [
    {
      name: '1. item da lista com a variação pedida',
      input: {
        item: product,
        variantId: VARIANT_P,
        on,
        priceList: list({ items: [{ itemId: ITEM, priceCents: 1500 }, { itemId: ITEM, variantId: VARIANT_P, priceCents: 1200 }] }),
      },
      expected: { unitPriceCents: 1200, source: 'lista_item' },
    },
    {
      name: '2. item da lista sem variação quando a variação não está na lista',
      input: {
        item: product,
        variantId: VARIANT_G,
        on,
        priceList: list({ items: [{ itemId: ITEM, priceCents: 1500 }, { itemId: ITEM, variantId: VARIANT_P, priceCents: 1200 }] }),
      },
      expected: { unitPriceCents: 1500, source: 'lista_item' },
    },
    {
      name: '2b. item da lista sem variação para item sem variação',
      input: { item: product, on, priceList: list({ items: [{ itemId: ITEM, priceCents: 1500 }, { itemId: ITEM, variantId: VARIANT_P, priceCents: 1200 }] }) },
      expected: { unitPriceCents: 1500, source: 'lista_item' },
    },
    {
      name: '3. percentual da lista sobre o preço da variação',
      input: { item: product, variantId: VARIANT_P, on, priceList: list({ kind: 'percentual', adjustmentBp: 1000 }) },
      expected: { unitPriceCents: 2750, source: 'lista_percentual' },
    },
    {
      name: '3b. percentual da lista sobre o preço do item (variação sem preço próprio)',
      input: { item: product, variantId: VARIANT_G, on, priceList: list({ kind: 'percentual', adjustmentBp: -1000 }) },
      expected: { unitPriceCents: 1799, source: 'lista_percentual' },
    },
    {
      name: '3c. item da lista percentual vence o percentual',
      input: { item: product, on, priceList: list({ kind: 'percentual', adjustmentBp: -1000, items: [{ itemId: ITEM, priceCents: 1000 }] }) },
      expected: { unitPriceCents: 1000, source: 'lista_item' },
    },
    {
      name: '4. preço da variação quando a lista fixa não tem o item',
      input: { item: product, variantId: VARIANT_P, on, priceList: list({ items: [{ itemId: SERVICE, priceCents: 1 }] }) },
      expected: { unitPriceCents: 2500, source: 'variacao' },
    },
    {
      name: '5. preço do item sem lista',
      input: { item: product, on, priceList: null },
      expected: { unitPriceCents: 1999, source: 'item' },
    },
    {
      name: '5b. preço do item quando a variação não tem preço próprio',
      input: { item: product, variantId: VARIANT_G, on },
      expected: { unitPriceCents: 1999, source: 'item' },
    },
  ];

  it.each(cases)('$name', ({ input, expected }) => {
    expect(resolveUnitPrice(input)).toEqual(expected);
  });

  it('percentual −10 % sobre R$ 19,99 dá R$ 17,99 (meio para cima)', () => {
    expect(resolveUnitPrice({ item: product, on, priceList: list({ kind: 'percentual', adjustmentBp: -1000 }) }))
      .toEqual({ unitPriceCents: 1799, source: 'lista_percentual' });
  });

  // F3-ARRED: NBR 5891 — 10,5 centavos → 10 (par).
  it('percentual arredonda pela NBR 5891: +5 % de R$ 0,10 = R$ 0,105 → R$ 0,10', () => {
    const cheap: PricingCatalogItem = { id: ITEM, type: 'produto', salePriceCents: 10, variants: [] };
    expect(resolveUnitPrice({ item: cheap, on, priceList: list({ kind: 'percentual', adjustmentBp: 500 }) }).unitPriceCents).toBe(10);
  });
});

describe('resolveUnitPrice: lista ignorada', () => {
  const withItem: Pick<PriceList, 'items'> = { items: [{ itemId: ITEM, priceCents: 1500 }] };

  it.each([
    ['vencida (validTo antes da data)', list({ ...withItem, validTo: '2026-12-01' }), { unitPriceCents: 1999, source: 'item' }],
    ['ainda não vigente (validFrom depois da data)', list({ ...withItem, validFrom: '2026-12-03' }), { unitPriceCents: 1999, source: 'item' }],
    ['inativa', list({ ...withItem, active: false }), { unitPriceCents: 1999, source: 'item' }],
    ['de serviços aplicada a produto', list({ ...withItem, appliesTo: 'servicos' }), { unitPriceCents: 1999, source: 'item' }],
    ['percentual de serviços aplicada a produto', list({ kind: 'percentual', adjustmentBp: -5000, appliesTo: 'servicos' }), { unitPriceCents: 1999, source: 'item' }],
  ] as const)('%s', (_name, priceList, expected) => {
    expect(resolveUnitPrice({ item: product, on, priceList })).toEqual(expected);
  });

  it('validade inclusiva nas duas pontas', () => {
    expect(resolveUnitPrice({ item: product, on, priceList: list({ ...withItem, validFrom: on, validTo: on }) }))
      .toEqual({ unitPriceCents: 1500, source: 'lista_item' });
  });

  it('lista de produtos vale para kit e não para serviço', () => {
    const products = list({ kind: 'percentual', adjustmentBp: -1000, appliesTo: 'produtos' });
    expect(resolveUnitPrice({ item: kit, on, priceList: products })).toEqual({ unitPriceCents: 4500, source: 'lista_percentual' });
    expect(resolveUnitPrice({ item: service, on, priceList: products })).toEqual({ unitPriceCents: 10000, source: 'item' });
  });

  it('lista de serviços vale para serviço', () => {
    const services = list({ kind: 'percentual', adjustmentBp: 2000, appliesTo: 'servicos' });
    expect(resolveUnitPrice({ item: service, on, priceList: services })).toEqual({ unitPriceCents: 12000, source: 'lista_percentual' });
  });

  it('lista fixa sem o item e sem percentual cai no preço do item', () => {
    expect(resolveUnitPrice({ item: product, on, priceList: list({ kind: 'fixa' }) })).toEqual({ unitPriceCents: 1999, source: 'item' });
  });
});

describe('resolveUnitPrice: entradas inválidas falham fechado', () => {
  it('variação que não é do item → PRICING_VARIANT_NOT_FOUND', () => {
    expect(() => resolveUnitPrice({ item: product, variantId: 'f1c1a000-0000-4000-8000-0000000000ff', on }))
      .toThrowError(expect.objectContaining({ code: 'PRICING_VARIANT_NOT_FOUND' }) as Error);
  });

  it('data fora do formato AAAA-MM-DD → PRICING_DATE_INVALID', () => {
    expect(() => resolveUnitPrice({ item: product, on: '02/12/2026' })).toThrowError(PricingError);
    expect(() => resolveUnitPrice({ item: product, on: '2026-02-30' }))
      .toThrowError(expect.objectContaining({ code: 'PRICING_DATE_INVALID' }) as Error);
  });

  it('o erro tem code e message com próxima ação', () => {
    try {
      resolveUnitPrice({ item: product, variantId: 'x', on });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PricingError);
      expect((error as PricingError).message.length).toBeGreaterThan(20);
    }
  });
});
