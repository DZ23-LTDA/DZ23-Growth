import { describe, expect, it } from 'vitest';

import { crossesMinimumStock, effectiveCatalogPrice, expandInventoryStockItems } from '../api/src/inventory/inventory-stock.service.js';
import { validateWorkspaceDomainRecord } from '../api/src/workspace-records/workspace-records.validation.js';

describe('retail product contracts', () => {
  it('validates variants, kits and bounded promotions', () => {
    expect(validateWorkspaceDomainRecord('products', { name:'Camiseta azul M', sku:'CAM-AZ-M', price:79.9, stock:4, retailKind:'variant', parentProductId:'4f851b63-15dd-45dc-a2e7-8ae3d3690ac5', variantLabel:'Azul / M' }, 'create')).toMatchObject({retailKind:'variant'});
    expect(validateWorkspaceDomainRecord('products', { name:'Kit presente', sku:'KIT-1', price:120, stock:0, retailKind:'kit', kitItems:[{productId:'4f851b63-15dd-45dc-a2e7-8ae3d3690ac5',quantity:2}], promotion:{label:'Semana do cliente',price:99,startsAt:'2026-08-01T00:00:00-03:00',endsAt:'2026-08-08T00:00:00-03:00',status:'ativa'} }, 'create')).toMatchObject({retailKind:'kit'});
    expect(() => validateWorkspaceDomainRecord('products', { retailKind:'kit', kitItems:[] }, 'create')).toThrow();
  });

  it('uses only a currently active promotion', () => {
    const product = { price:100,promotion:{status:'ativa',price:80,startsAt:'2026-08-01T00:00:00Z',endsAt:'2026-08-10T00:00:00Z'} };
    expect(effectiveCatalogPrice(product, new Date('2026-08-05T12:00:00Z'))).toBe(80);
    expect(effectiveCatalogPrice(product, new Date('2026-08-10T00:00:00Z'))).toBe(100);
  });

  it('expands kit quantities into physical components for the stock ledger', () => {
    const products = new Map([
      ['kit', { id:'kit', data:{ name:'Kit',price:50,stock:0,retailKind:'kit',kitItems:[{productId:'a',quantity:2},{productId:'b',quantity:1}] } }],
      ['a', { id:'a', data:{ name:'Item A',price:10,stock:20,retailKind:'simple' } }],
      ['b', { id:'b', data:{ name:'Item B',price:30,stock:10,retailKind:'variant' } }],
    ]);
    expect(expandInventoryStockItems(products, [{productId:'kit',name:'Kit',unitPrice:50,quantity:3}])).toEqual([
      expect.objectContaining({productId:'a',quantity:6}), expect.objectContaining({productId:'b',quantity:3}),
    ]);
  });

  it('emits rupture only on the first crossing of the configured minimum', () => {
    expect(crossesMinimumStock(6, 5, 5)).toBe(true);
    expect(crossesMinimumStock(5, 4, 5)).toBe(false);
    expect(crossesMinimumStock(10, 9, undefined)).toBe(false);
  });
});
