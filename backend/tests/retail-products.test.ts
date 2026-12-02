import { describe, expect, it } from 'vitest';

import { crossesMinimumStock, expandInventoryStockItems } from '../api/src/inventory/inventory-stock.service.js';
import { validateWorkspaceDomainRecord } from '../api/src/workspace-records/workspace-records.validation.js';

import type { StockProductRow } from '../api/src/inventory/inventory-stock.service.js';

/*
 * F2-I3: o produto saiu de workspace_records (catálogo novo, B2/B4). O esquema antigo de produto
 * (variação por `parentProductId`, kit por `kitItems`, promoção) saiu com ele: variação, kit e preço
 * são do catálogo (`catalog_item_variants`, `catalog_kit_components`, `sale_price`). Os cálculos do
 * estoque continuam valendo sobre o catálogo.
 */
describe('contratos de varejo sobre o catálogo novo', () => {
  it('a API de registros não valida mais produto (recurso movido; o corpo nem é lido, a rota responde 410)', () => {
    const legacy = { name: 'Camiseta azul M', sku: 'CAM-AZ-M', price: 79.9, stock: 4, retailKind: 'variant', variantLabel: 'Azul / M' };
    expect(validateWorkspaceDomainRecord('products', legacy, 'create')).toBe(legacy);
  });

  it('expande o kit em componentes físicos para o razão de estoque', () => {
    const row = (id: string, type: StockProductRow['type'], priceCents: number, name: string): StockProductRow => ({ id, itemId: id, type, name, priceCents });
    const products = new Map([
      ['kit', row('kit', 'kit', 5000, 'Kit')],
      ['a', row('a', 'produto', 1000, 'Item A')],
      ['b', row('b', 'produto', 3000, 'Item B')],
    ]);
    const components = new Map([['kit', [{ productId: 'a', quantity: 2 }, { productId: 'b', quantity: 1 }]]]);
    expect(expandInventoryStockItems(products, components, [{ productId: 'kit', name: 'Kit', unitPrice: 50, quantity: 3 }])).toEqual([
      expect.objectContaining({ productId: 'a', quantity: 6 }), expect.objectContaining({ productId: 'b', quantity: 3 }),
    ]);
  });

  it('avisa a ruptura só na primeira passagem pelo mínimo configurado', () => {
    expect(crossesMinimumStock(6, 5, 5)).toBe(true);
    expect(crossesMinimumStock(5, 4, 5)).toBe(false);
    expect(crossesMinimumStock(10, 9, undefined)).toBe(false);
  });
});
