import { describe, expect, it } from 'vitest';

import { assertProductStockMutation } from '../api/src/routes/workspace-records/workspace-records.handlers.js';

describe('product stock integrity', () => {
  const product = { id: 'product-1', name: 'Botijão P13', catalogType: 'product', retailKind: 'simple', stock: 10 };

  it('allows catalog edits that do not alter the stock balance', () => {
    expect(() => assertProductStockMutation(product, { name: 'Botijão P13 cheio', stock: 10 })).not.toThrow();
  });

  it('requires the inventory movement contract for balance changes', () => {
    expect(() => assertProductStockMutation(product, { stock: 25 })).toThrow(/módulo Estoque/u);
  });

  it('keeps the catalog identity immutable after creation', () => {
    expect(() => assertProductStockMutation(product, { catalogType: 'service' })).toThrow(/tipo não pode ser trocado/u);
  });

  it('rejects physical balance on services and derived kits', () => {
    expect(() => assertProductStockMutation(undefined, { catalogType: 'service', stock: 1 })).toThrow(/não possuem estoque/u);
    expect(() => assertProductStockMutation(undefined, { catalogType: 'product', retailKind: 'kit', stock: 1 })).toThrow(/calculado pelos componentes/u);
  });
});
