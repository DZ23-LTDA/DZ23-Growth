import { describe, expect, it } from 'vitest';

import { computeCommissionEntries } from '../api/src/commissions/index.js';
import { posSaleToCommissionInput } from '../api/src/commissions/pos-commission.bridge.js';
import { computeTotals } from '../api/src/sales/sales-totals.js';

import type { PosSale } from '../api/src/pos/index.js';
import type { CommissionRule, Salesperson } from '../api/src/pricing/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-F1: os casos do antigo `computeSaleCommission` (regras em `pos-commission-rules`) agora passam
 * pelo motor ÚNICO da C6 (`computeCommissionEntries`), com as regras e vendedores da C1 — mesmo
 * valor esperado: regra do item 50 % e geral 10 % sobre a base com o desconto do cabeçalho rateado
 * (R$ 54,00 e R$ 36,00) = R$ 27,00 + R$ 3,60 = R$ 30,60; regra de outro profissional nunca vale.
 */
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
const CORTE = sale.items[0]!.productId;
const POMADA = sale.items[1]!.productId;
const lucas: Salesperson = { id: 'sp-lucas', name: 'Lucas', userId: 'user-lucas', active: true };
const ana: Salesperson = { id: 'sp-ana', name: 'Ana', userId: 'user-ana', active: true };

/** A venda do PDV como documento confirmado (o que o espelho grava e a C6 recebe). */
function asConfirmedSale(salesperson: Salesperson): SalesDocument {
  const command = posSaleToCommissionInput(sale, {
    partyId: '00000000-0000-4000-8000-000000000001',
    salespersonId: salesperson.id,
    issueDate: '2026-07-29',
    sellables: new Map(sale.items.map((item) => [item.productId, { id: item.productId, itemId: item.productId, name: item.name, unitPriceCents: 0, isService: item.name === 'Corte' }])),
  });
  const computed = computeTotals({ items: command.items.map((item) => ({ ...item, unitPriceCents: item.unitPriceCents ?? 0 })), ...(command.discount ? { discount: command.discount } : {}) });
  return {
    id: '00000000-0000-4000-8000-000000000099',
    kind: 'venda',
    number: 1,
    status: 'confirmada',
    partyId: command.partyId,
    salespersonId: salesperson.id,
    issueDate: '2026-07-29',
    items: command.items.map((item, index) => ({
      ...item,
      unitPriceCents: item.unitPriceCents ?? 0,
      id: `00000000-0000-4000-8000-00000000010${index}`,
      description: item.description ?? '',
      lineTotalCents: computed.items[index]!.lineTotalCents,
      allocatedDiscountCents: computed.items[index]!.allocatedDiscountCents,
    })),
    ...(command.discount ? { discount: command.discount } : {}),
    freightCents: 0,
    otherCostsCents: 0,
    totals: computed.totals,
    installments: command.installments ?? [],
    origin: 'pdv',
    ownerId: salesperson.userId ?? 'sistema:pdv',
    isDemo: false,
    createdAt: '2026-07-29T12:00:00.000Z',
    updatedAt: '2026-07-29T12:00:00.000Z',
  };
}

const rules: CommissionRule[] = [
  { id: 'rule-general', salespersonId: lucas.id, scope: 'geral', percentBp: 1000, base: 'faturamento', active: true },
  { id: 'rule-cut', salespersonId: lucas.id, scope: 'item', itemId: CORTE, percentBp: 5000, base: 'faturamento', active: true },
  { id: 'other-vendor', salespersonId: ana.id, scope: 'geral', percentBp: 9900, base: 'faturamento', active: true },
];

describe('automatic POS commission (motor da C6)', () => {
  it('uses item-specific and general rules over the discounted net base', () => {
    const entries = computeCommissionEntries(asConfirmedSale(lucas), { salesperson: lucas, rules, categoriesByItem: new Map() });
    expect(entries.map(({ itemId, baseCents, percentBp, amountCents, ruleId }) => ({ itemId, baseCents, percentBp, amountCents, ruleId }))).toEqual([
      { itemId: CORTE, baseCents: 5400, percentBp: 5000, amountCents: 2700, ruleId: 'rule-cut' },
      { itemId: POMADA, baseCents: 3600, percentBp: 1000, amountCents: 360, ruleId: 'rule-general' },
    ]);
    expect(entries.reduce((sum, entry) => sum + entry.amountCents, 0)).toBe(3060);
  });

  it('does not borrow another professional rule', () => {
    expect(computeCommissionEntries(asConfirmedSale(lucas), { salesperson: lucas, rules: [rules[2]!], categoriesByItem: new Map() })).toEqual([]);
  });
});
