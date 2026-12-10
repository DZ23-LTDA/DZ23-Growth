import { describe, expect, it } from 'vitest';

import {
  CommissionError,
  computeCommissionEntries,
  payableCents,
  planPayout,
  planSaleCancellation,
  releasedCents,
} from '../api/src/commissions/index.js';

import type { CommissionEntry } from '../api/src/commissions/index.js';
import type { CommissionRule, Salesperson } from '../api/src/pricing/index.js';
import type { SaleReceivableStatus } from '../api/src/sales/index.js';
import type { SalesDocument } from '../shared/src/sales.js';

/*
 * F2-C6: motor de comissão (funções puras, sem banco).
 *   - base da linha = total da linha − desconto rateado do cabeçalho (frete e outros custos fora);
 *   - regra pela precedência da C1 (`resolveCommissionRule`): item vence a geral;
 *   - valor = applyBp (meio para cima), em centavos inteiros;
 *   - liberado: faturamento tudo na confirmação; recebimento proporcional ao pago, nunca acima;
 *   - cancelamento: prevista vira estornada; o que já foi pago gera estorno negativo;
 *   - pagamento: soma o liberado ainda não pago; estorno abate.
 * Os dois casos do PDV avançado (pos-automatic-commission.test.ts) foram trazidos para o motor novo.
 */
const SALE_ID = '42712d7c-c1bb-4d71-b637-d2f154dd5b11';
const ITEM_CUT = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const ITEM_POMADE = '069854db-e43c-49ca-8c97-8ca3e202697d';
const LINE_CUT = '11111111-1111-4111-8111-111111111111';
const LINE_POMADE = '22222222-2222-4222-8222-222222222222';
const CATEGORY_HAIR = '33333333-3333-4333-8333-333333333333';
const LUCAS: Salesperson = { id: '44444444-4444-4444-8444-444444444444', name: 'Lucas', userId: 'user-lucas', active: true };
const ANA: Salesperson = { id: '55555555-5555-4555-8555-555555555555', name: 'Ana', userId: 'user-ana', active: true };

/** Venda sem vendedor (opcional exato: o campo some, não fica `undefined`). */
function withoutSalesperson({ salespersonId: _salespersonId, ...rest }: SalesDocument): SalesDocument {
  return rest;
}

function sale(overrides: Partial<SalesDocument> = {}): SalesDocument {
  return {
    id: SALE_ID,
    kind: 'venda',
    number: 123,
    status: 'confirmada',
    partyId: '66666666-6666-4666-8666-666666666666',
    salespersonId: LUCAS.id,
    issueDate: '2026-12-02',
    items: [
      { id: LINE_CUT, itemId: ITEM_CUT, description: 'Corte', quantity: '1', unitPriceCents: 60000, lineTotalCents: 60000, allocatedDiscountCents: 6000 },
      { id: LINE_POMADE, itemId: ITEM_POMADE, description: 'Pomada', quantity: '1', unitPriceCents: 40000, lineTotalCents: 40000, allocatedDiscountCents: 4000 },
    ],
    discount: { type: 'percentual', value: 1000 },
    freightCents: 5000,
    otherCostsCents: 0,
    totals: { itemsCents: 100000, discountCents: 10000, freightCents: 5000, otherCostsCents: 0, totalCents: 95000 },
    installments: [
      { number: 1, dueDate: '2026-12-02', amountCents: 47500, method: 'pix' },
      { number: 2, dueDate: '2027-01-02', amountCents: 47500, method: 'pix' },
    ],
    origin: 'manual',
    ownerId: 'user-dono',
    isDemo: false,
    createdAt: '2026-12-02T12:00:00.000Z',
    updatedAt: '2026-12-02T12:00:00.000Z',
    ...overrides,
  };
}

function rule(overrides: Partial<CommissionRule> & Pick<CommissionRule, 'id' | 'scope' | 'percentBp'>): CommissionRule {
  return { salespersonId: LUCAS.id, base: 'faturamento', active: true, ...overrides };
}

function entry(overrides: Partial<CommissionEntry> = {}): CommissionEntry {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    saleId: SALE_ID,
    saleNumber: 123,
    saleIssueDate: '2026-12-02',
    saleItemId: LINE_CUT,
    itemId: ITEM_CUT,
    salespersonId: LUCAS.id,
    ruleId: null,
    kind: 'comissao',
    baseMode: 'faturamento',
    baseCents: 54000,
    percentBp: 1000,
    amountCents: 5400,
    paidCents: 0,
    status: 'prevista',
    ownerId: 'user-lucas',
    reversedEntryId: null,
    createdAt: '2026-12-02T12:00:00.000Z',
    updatedAt: '2026-12-02T12:00:00.000Z',
    ...overrides,
  };
}

function installment(number: number, amountCents: number, paidCents: number, status: SaleReceivableStatus['status']): SaleReceivableStatus {
  return { installment: number, receivableId: `rec-${number}`, status, amountCents, paidCents, dueDate: '2026-12-02' };
}

describe('F2-C6: computeCommissionEntries', () => {
  it('venda de R$ 1.000 com desconto rateado e frete: base sem frete; regra do item (10 %) vence a geral (5 %)', () => {
    const drafts = computeCommissionEntries(sale(), {
      salesperson: LUCAS,
      rules: [
        rule({ id: 'r-geral', scope: 'geral', percentBp: 500 }),
        rule({ id: 'r-item', scope: 'item', itemId: ITEM_CUT, percentBp: 1000 }),
      ],
      categoriesByItem: new Map(),
    });
    expect(drafts).toEqual([
      expect.objectContaining({ saleItemId: LINE_CUT, itemId: ITEM_CUT, ruleId: 'r-item', baseCents: 54000, percentBp: 1000, amountCents: 5400, baseMode: 'faturamento', kind: 'comissao' }),
      expect.objectContaining({ saleItemId: LINE_POMADE, itemId: ITEM_POMADE, ruleId: 'r-geral', baseCents: 36000, percentBp: 500, amountCents: 1800 }),
    ]);
    // Soma das bases = total − frete (R$ 950 − R$ 50): frete nunca entra na comissão.
    expect(drafts.reduce((sum, draft) => sum + draft.baseCents, 0)).toBe(95000 - 5000);
    expect(drafts.every((draft) => draft.saleId === SALE_ID && draft.saleNumber === 123 && draft.saleIssueDate === '2026-12-02')).toBe(true);
    // Dono da comissão: o usuário vinculado ao vendedor ("só as suas" do vendedor).
    expect(drafts.every((draft) => draft.ownerId === 'user-lucas' && draft.salespersonId === LUCAS.id)).toBe(true);
  });

  it('caso do PDV avançado: serviço com regra própria (50 %) e produto pela geral (10 %) sobre a base com desconto', () => {
    const drafts = computeCommissionEntries(sale({ freightCents: 0, totals: { itemsCents: 10000, discountCents: 1000, freightCents: 0, otherCostsCents: 0, totalCents: 9000 },
      items: [
        { id: LINE_CUT, itemId: ITEM_CUT, description: 'Corte', quantity: '1', unitPriceCents: 6000, lineTotalCents: 6000, allocatedDiscountCents: 600 },
        { id: LINE_POMADE, itemId: ITEM_POMADE, description: 'Pomada', quantity: '1', unitPriceCents: 4000, lineTotalCents: 4000, allocatedDiscountCents: 400 },
      ] }), {
      salesperson: LUCAS,
      rules: [
        rule({ id: 'rule-general', scope: 'geral', percentBp: 1000 }),
        rule({ id: 'rule-cut', scope: 'item', itemId: ITEM_CUT, percentBp: 5000 }),
        rule({ id: 'other-vendor', salespersonId: ANA.id, scope: 'geral', percentBp: 9900 }),
      ],
      categoriesByItem: new Map(),
    });
    expect(drafts.map((draft) => [draft.baseCents, draft.percentBp, draft.amountCents])).toEqual([[5400, 5000, 2700], [3600, 1000, 360]]);
    expect(drafts.reduce((sum, draft) => sum + draft.amountCents, 0)).toBe(3060);
  });

  it('não pega regra de outro vendedor (caso do PDV); sem regra e sem comissão padrão: nada', () => {
    expect(computeCommissionEntries(sale(), { salesperson: LUCAS, rules: [rule({ id: 'r', salespersonId: ANA.id, scope: 'geral', percentBp: 5000 })], categoriesByItem: new Map() })).toEqual([]);
  });

  it('regra de categoria e comissão padrão do vendedor (base faturamento, sem regra)', () => {
    const drafts = computeCommissionEntries(sale(), {
      salesperson: { ...LUCAS, defaultCommissionBp: 200 },
      rules: [rule({ id: 'r-cat', scope: 'categoria', categoryId: CATEGORY_HAIR, percentBp: 300, base: 'recebimento' })],
      categoriesByItem: new Map([[ITEM_CUT, CATEGORY_HAIR]]),
    });
    expect(drafts.map((draft) => [draft.ruleId, draft.percentBp, draft.baseMode, draft.amountCents])).toEqual([
      ['r-cat', 300, 'recebimento', 1620],
      [null, 200, 'faturamento', 720],
    ]);
  });

  // F3-ARRED: NBR 5891 — 10 % de R$ 1,05 = 10,5 centavos → 10 (par).
  it('meio centavo arredonda para o par (NBR 5891); regra de 0 % não gera linha; sem vendedor, orçamento ou venda cancelada: nada', () => {
    const odd = sale({ items: [{ id: LINE_CUT, itemId: ITEM_CUT, description: 'Corte', quantity: '1', unitPriceCents: 105, lineTotalCents: 105, allocatedDiscountCents: 0 }] });
    expect(computeCommissionEntries(odd, { salesperson: LUCAS, rules: [rule({ id: 'r', scope: 'geral', percentBp: 1000 })], categoriesByItem: new Map() })[0]?.amountCents).toBe(10);
    expect(computeCommissionEntries(sale(), { salesperson: LUCAS, rules: [rule({ id: 'r', scope: 'geral', percentBp: 0 })], categoriesByItem: new Map() })).toEqual([]);
    const rules = [rule({ id: 'r', scope: 'geral', percentBp: 1000 })];
    expect(computeCommissionEntries(withoutSalesperson(sale()), { salesperson: null, rules, categoriesByItem: new Map() })).toEqual([]);
    expect(computeCommissionEntries(sale({ kind: 'orcamento', status: 'aprovado' }), { salesperson: LUCAS, rules, categoriesByItem: new Map() })).toEqual([]);
    expect(computeCommissionEntries(sale({ status: 'cancelada' }), { salesperson: LUCAS, rules, categoriesByItem: new Map() })).toEqual([]);
  });

  it('vendedor sem usuário vinculado: a comissão fica com o dono da venda', () => {
    const drafts = computeCommissionEntries(sale(), { salesperson: { id: LUCAS.id, name: LUCAS.name, active: true }, rules: [rule({ id: 'r', scope: 'geral', percentBp: 100 })], categoriesByItem: new Map() });
    expect(drafts.every((draft) => draft.ownerId === 'user-dono')).toBe(true);
  });

  it('vendedor informado diferente do da venda: recusa (nunca comissiona a pessoa errada)', () => {
    expect(() => computeCommissionEntries(sale(), { salesperson: ANA, rules: [], categoriesByItem: new Map() })).toThrow(CommissionError);
  });
});

describe('F2-C6: releasedCents e payableCents', () => {
  it('faturamento: tudo liberado na confirmação', () => {
    expect(releasedCents(entry(), [])).toBe(5400);
  });

  it('recebimento com 1 de 2 parcelas pagas: metade liberada; tudo pago: tudo; nada pago: zero', () => {
    const base = entry({ baseMode: 'recebimento' });
    expect(releasedCents(base, [installment(1, 47500, 47500, 'paga'), installment(2, 47500, 0, 'aberta')])).toBe(2700);
    expect(releasedCents(base, [installment(1, 47500, 47500, 'paga'), installment(2, 47500, 47500, 'paga')])).toBe(5400);
    expect(releasedCents(base, [installment(1, 47500, 0, 'aberta'), installment(2, 47500, 0, 'vencida')])).toBe(0);
    expect(releasedCents(base, [])).toBe(0);
  });

  it('recebimento: nunca acima do valor da comissão (pago a mais não libera mais)', () => {
    expect(releasedCents(entry({ baseMode: 'recebimento' }), [installment(1, 47500, 99999, 'paga'), installment(2, 47500, 0, 'cancelada')])).toBe(5400);
  });

  it('F2-FIX3 (achado 1): parcela cancelada fora da venda (comissão não estornada) não sai do esperado nem libera o resto', () => {
    const base = entry({ baseMode: 'recebimento' });
    // Venda em 2 parcelas, 1ª recebida e a 2ª cancelada no Financeiro: só a metade recebida libera.
    expect(releasedCents(base, [installment(1, 47500, 47500, 'paga'), installment(2, 47500, 0, 'cancelada')])).toBe(2700);
    // Título sumido do Financeiro também aparece como cancelado: não conta como recebido.
    expect(releasedCents(base, [installment(1, 47500, 0, 'cancelada'), installment(2, 47500, 0, 'cancelada')])).toBe(0);
    // Pago em parte e depois cancelado: libera só o que entrou.
    expect(releasedCents(base, [installment(1, 47500, 47500, 'paga'), installment(2, 47500, 23750, 'cancelada')])).toBe(4050);
  });

  it('recebimento proporcional arredonda pelo rateio (soma exata com o não liberado)', () => {
    const odd = entry({ baseMode: 'recebimento', amountCents: 1001 });
    expect(releasedCents(odd, [installment(1, 30000, 10000, 'aberta')])).toBe(334);
  });

  it('estornada: liberado é só o que já foi pago (o resto nunca sai); estorno: liberado inteiro (negativo)', () => {
    expect(releasedCents(entry({ status: 'estornada', paidCents: 2000 }), [])).toBe(2000);
    expect(releasedCents(entry({ status: 'estornada', paidCents: 0, baseMode: 'recebimento' }), [installment(1, 95000, 95000, 'paga')])).toBe(0);
    expect(releasedCents(entry({ kind: 'estorno', amountCents: -2000, status: 'prevista', reversedEntryId: 'x' }), [])).toBe(-2000);
  });

  it('a pagar = liberado − pago', () => {
    expect(payableCents(entry({ paidCents: 1000 }), [])).toBe(4400);
    expect(payableCents(entry({ kind: 'estorno', amountCents: -2000, paidCents: 0, reversedEntryId: 'x' }), [])).toBe(-2000);
  });
});

describe('F2-C6: cancelamento e pagamento', () => {
  it('cancelar: prevista vira estornada sem estorno; a já paga (ou paga em parte) gera estorno negativo do que foi pago', () => {
    const plan = planSaleCancellation([
      entry({ id: 'e-prevista' }),
      entry({ id: 'e-paga', saleItemId: LINE_POMADE, amountCents: 1800, paidCents: 1800, status: 'paga' }),
      entry({ id: 'e-parcial', saleItemId: 'line-3', baseMode: 'recebimento', amountCents: 1000, paidCents: 400 }),
      entry({ id: 'e-ja-estornada', saleItemId: 'line-4', status: 'estornada' }),
    ]);
    expect(plan.reverse).toEqual(['e-prevista', 'e-paga', 'e-parcial']);
    expect(plan.reversals).toEqual([
      expect.objectContaining({ kind: 'estorno', reversedEntryId: 'e-paga', saleItemId: LINE_POMADE, amountCents: -1800, baseCents: 0 }),
      expect.objectContaining({ kind: 'estorno', reversedEntryId: 'e-parcial', saleItemId: 'line-3', amountCents: -400 }),
    ]);
  });

  it('cancelar de novo não muda nada (idempotente)', () => {
    expect(planSaleCancellation([entry({ status: 'estornada', paidCents: 5400 }), entry({ id: 'est', kind: 'estorno', amountCents: -5400, reversedEntryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })]))
      .toEqual({ reverse: [], reversals: [] });
  });

  it('pagamento: só o liberado e ainda não pago; o estorno abate no próximo', () => {
    const half = entry({ id: 'e-rec', baseMode: 'recebimento', amountCents: 1000, saleId: 'venda-2' });
    const plan = planPayout([
      entry({ id: 'e-fat', paidCents: 400 }),
      half,
      entry({ id: 'e-est', kind: 'estorno', amountCents: -1000, reversedEntryId: 'x' }),
      entry({ id: 'e-nada', baseMode: 'recebimento', saleId: 'venda-3' }),
    ], new Map([
      ['venda-2', [installment(1, 500, 500, 'paga'), installment(2, 500, 0, 'aberta')]],
      ['venda-3', [installment(1, 500, 0, 'aberta')]],
    ]));
    expect(plan.lines).toEqual([
      { entryId: 'e-fat', amountCents: 5000 },
      { entryId: 'e-rec', amountCents: 500 },
      { entryId: 'e-est', amountCents: -1000 },
    ]);
    expect(plan.totalCents).toBe(4500);
  });

  it('nada liberado (ou o estorno come tudo): COMMISSION_NOTHING_TO_PAY', () => {
    expect(() => planPayout([entry({ baseMode: 'recebimento' })], new Map())).toThrow(expect.objectContaining({ code: 'COMMISSION_NOTHING_TO_PAY', statusCode: 422 }));
    expect(() => planPayout([entry({ amountCents: 500 }), entry({ id: 'e-est', kind: 'estorno', amountCents: -800, reversedEntryId: 'x' })], new Map()))
      .toThrow(expect.objectContaining({ code: 'COMMISSION_NOTHING_TO_PAY' }));
  });
});
