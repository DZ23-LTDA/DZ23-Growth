import { describe, expect, it } from 'vitest';

import { isExpired, pickFefo } from '../api/src/inventory/ledger/index.js';

/*
 * F5-B2 (ADR-0007 §2.7): `pickFefo` — os três casos do FEFO que estavam na B3 (passaram para a B2 com o `fefo.ts`).
 * Lote A vence 2027-01-10 com 2,000; lote B vence 2027-02-01 com 5,000; lote S sem validade.
 */
const A = { lotId: 'a', lotCode: 'A', expiresOn: '2027-01-10', availableQtyMilli: 2_000 };
const B = { lotId: 'b', lotCode: 'B', expiresOn: '2027-02-01', availableQtyMilli: 5_000 };
const S = { lotId: 's', lotCode: 'S', expiresOn: null, availableQtyMilli: 9_000 };

describe('pickFefo (vence primeiro, sai primeiro)', () => {
  it('FEFO tira do lote que vence primeiro e reparte entre dois lotes (pedido 3,000 → A 2,000 + B 1,000)', () => {
    expect(pickFefo([B, A], 3_000, '2027-01-01')).toEqual([{ lotId: 'a', qtyMilli: 2_000 }, { lotId: 'b', qtyMilli: 1_000 }]);
  });

  it('lote vencido não sai por venda (today = 2027-01-11): sai do B; se só o vencido cobre → INVENTORY_LOT_EXPIRED', () => {
    expect(pickFefo([A, B], 3_000, '2027-01-11')).toEqual([{ lotId: 'b', qtyMilli: 3_000 }]);
    expect(() => pickFefo([A, B], 6_000, '2027-01-11')).toThrow(expect.objectContaining({ code: 'INVENTORY_LOT_EXPIRED' }));
    expect(() => pickFefo([A, B], 8_000, '2027-01-11')).toThrow(expect.objectContaining({ code: 'INVENTORY_INSUFFICIENT_STOCK', details: { availableQtyMilli: 5_000, requestedQtyMilli: 8_000 } }));
    // Ajuste/descarte pode tirar o vencido (e ele sai primeiro, porque vence primeiro).
    expect(pickFefo([A, B], 3_000, '2027-01-11', { allowExpired: true })).toEqual([{ lotId: 'a', qtyMilli: 2_000 }, { lotId: 'b', qtyMilli: 1_000 }]);
  });

  it('lote sem validade sai por último; empate de validade pelo código e pelo id (determinístico)', () => {
    expect(pickFefo([S, B, A], 8_000, '2027-01-01')).toEqual([{ lotId: 'a', qtyMilli: 2_000 }, { lotId: 'b', qtyMilli: 5_000 }, { lotId: 's', qtyMilli: 1_000 }]);
    const twin = { ...B, lotId: 'b0', lotCode: 'B0' };
    expect(pickFefo([twin, B], 6_000, '2027-01-01')).toEqual([{ lotId: 'b', qtyMilli: 5_000 }, { lotId: 'b0', qtyMilli: 1_000 }]);
  });

  it('vence hoje ainda sai; lote sem disponível é ignorado; quantidade e data fora do formato são recusadas', () => {
    expect(isExpired('2027-01-10', '2027-01-10')).toBe(false);
    expect(isExpired('2027-01-10', '2027-01-11')).toBe(true);
    expect(isExpired(null, '2099-01-01')).toBe(false);
    expect(pickFefo([{ ...A, availableQtyMilli: 0 }, B], 1_000, '2027-01-01')).toEqual([{ lotId: 'b', qtyMilli: 1_000 }]);
    expect(() => pickFefo([A], 0, '2027-01-01')).toThrow(expect.objectContaining({ code: 'INVENTORY_QUANTITY_INVALID' }));
    expect(() => pickFefo([A], 1, '11/01/2027')).toThrow(expect.objectContaining({ code: 'INVENTORY_REQUEST_INVALID' }));
  });
});
