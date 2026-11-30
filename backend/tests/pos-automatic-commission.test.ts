import { describe, expect, it } from 'vitest';

import { computeSaleCommission } from '../api/src/routes/pos/pos-advanced.handlers.js';
import type { PosSale } from '../api/src/pos/index.js';

const sale: PosSale = {
  id: '42712d7c-c1bb-4d71-b637-d2f154dd5b11',
  registerId: '4d257816-d110-44d5-942f-19da27e3ff5d',
  vendor: 'Lucas',
  items: [
    { productId: '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262', name: 'Corte', unitPrice: 60, quantity: 1 },
    { productId: '069854db-e43c-49ca-8c97-8ca3e202697d', name: 'Pomada', unitPrice: 40, quantity: 1 },
  ],
  discount: 10,
  subtotal: 100,
  total: 90,
  payments: [{ method: 'pix', amount: 90 }],
  createdAt: '2026-07-29T12:00:00.000Z',
  status: 'concluida',
  synced: true,
};

describe('automatic POS commission', () => {
  it('uses service-specific and general rules over the discounted net base', () => {
    const result = computeSaleCommission(sale, [
      { id: 'rule-general', vendor: 'Lucas', scope: 'geral', percent: 10 },
      { id: 'rule-cut', vendor: 'Lucas', scope: 'servico', productId: sale.items[0]!.productId, percent: 50 },
      { id: 'other-vendor', vendor: 'Ana', scope: 'geral', percent: 99 },
    ], [
      { id: sale.items[0]!.productId, catalogType: 'service' },
      { id: sale.items[1]!.productId, catalogType: 'product' },
    ]);

    expect(result).toMatchObject({ base: 90, amount: 30.6, percent: 34 });
    expect(result?.breakdown).toEqual([
      expect.objectContaining({ name: 'Corte', base: 54, percent: 50, amount: 27 }),
      expect.objectContaining({ name: 'Pomada', base: 36, percent: 10, amount: 3.6 }),
    ]);
  });

  it('does not borrow another professional rule', () => {
    expect(computeSaleCommission(sale, [{ id: 'rule', vendor: 'Ana', scope: 'geral', percent: 50 }], [])).toBeUndefined();
  });
});
