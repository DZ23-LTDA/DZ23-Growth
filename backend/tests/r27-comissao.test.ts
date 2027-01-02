import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CommissionsService, computeCommissionEntries, inMemoryCommissionStore, planSaleCancellation, releasedCents } from '../api/src/commissions/index.js';
import { InMemoryPricingRepository } from '../api/src/pricing/in-memory-pricing.repository.js';
import { COMMISSION_TAX_BASES } from '../shared/src/price-tax.js';

import type { CommissionEntry, CommissionSaleTaxes } from '../api/src/commissions/index.js';
import type { CommissionRule, Salesperson } from '../api/src/pricing/index.js';
import type { SaleTaxSplit } from '../shared/src/price-tax.js';
import type { SalesDocument } from '../shared/src/sales.js';

/* R27-B6 (D3, PEND-142): a comissão sai do preço combinado; a empresa pode escolher o valor sem CBS e IBS. Contas do plano: V01, V02 e V26. */
const LINE = '11111111-1111-4111-8111-111111111111';
const ITEM = '7dabba9b-10ab-4be7-9eaa-f2cfa88a7262';
const LUCAS: Salesperson = { id: '44444444-4444-4444-8444-444444444444', name: 'Lucas', userId: 'user-lucas', active: true };
const RULE: CommissionRule = { id: '55555555-5555-4555-8555-555555555555', scope: 'geral', salespersonId: LUCAS.id, percentBp: 500, base: 'faturamento', active: true };

function sale(overrides: Partial<SalesDocument> = {}): SalesDocument {
  return {
    id: '42712d7c-c1bb-4d71-b637-d2f154dd5b11', kind: 'venda', number: 7, status: 'confirmada', partyId: '66666666-6666-4666-8666-666666666666', salespersonId: LUCAS.id,
    issueDate: '2027-01-05', items: [{ id: LINE, itemId: ITEM, description: 'Consultoria', quantity: '1', unitPriceCents: 100_000, lineTotalCents: 100_000, allocatedDiscountCents: 0 }],
    version: '1', discount: { type: 'valor', value: 0 }, freightCents: 0, otherCostsCents: 0, totals: { itemsCents: 100_000, discountCents: 0, freightCents: 0, otherCostsCents: 0, totalCents: 100_000 },
    installments: [{ number: 1, dueDate: '2027-01-05', amountCents: 100_000, method: 'pix' }], origin: 'manual', ownerId: 'user-dono', isDemo: false,
    createdAt: '2027-01-05T12:00:00.000Z', updatedAt: '2027-01-05T12:00:00.000Z', ...overrides,
  };
}

const split = (mode: SaleTaxSplit['mode'], netCents: number, cbsCents: number, ibsCents: number, otherOnTopCents = 0): SaleTaxSplit => {
  const amounts = { netCents, cbsCents, ibsCents, payableCents: netCents + cbsCents + ibsCents + otherOnTopCents, ...(otherOnTopCents ? { otherOnTopCents } : {}) };
  return { compositionId: 'c', compositionHash: 'h', mode, ...amounts, lines: [{ itemId: LINE, lineIndex: 0, ...amounts }] };
};
const V01 = split('sem', 100_000, 8_510, 100);
const V02 = split('inclui', 92_072, 7_836, 92);
const compute = (taxes?: CommissionSaleTaxes, document = sale()) =>
  computeCommissionEntries(document, { salesperson: LUCAS, rules: [RULE], categoriesByItem: new Map(), ...(taxes ? { taxes } : {}) });

describe('R27-B6 (D3): base da comissão', () => {
  it('V26, padrão "combinado": 5 % de 1.000,00 dá 50,00 nos dois modos, igual a hoje, e a escolha padrão não aparece', () => {
    for (const composition of [V01, V02, null]) {
      const drafts = compute({ base: 'combinado', split: composition });
      expect(drafts).toEqual(compute());
      expect(drafts).toMatchObject([{ baseCents: 100_000, amountCents: 5_000 }]);
      expect(drafts[0]).not.toHaveProperty('taxBase');
    }
  });

  it('V26, "sem CBS e IBS": 46,04 com o imposto dentro do preço; 50,00 quando ele soma por fora', () => {
    expect(compute({ base: 'sem_cbs_ibs', split: V02 })).toMatchObject([{ baseCents: 92_072, amountCents: 4_604, taxBase: 'sem_cbs_ibs' }]);
    expect(compute({ base: 'sem_cbs_ibs', split: V01 })).toMatchObject([{ baseCents: 100_000, amountCents: 5_000, taxBase: 'sem_cbs_ibs' }]);
  });

  it('frete, IPI e ICMS-ST continuam fora da base', () => {
    // 1.000,00 de produto e 200,00 de frete na linha da nota (1.104,86 sem imposto), mais 50,00 de IPI por cima.
    const [draft] = compute({ base: 'sem_cbs_ibs', split: split('inclui', 110_486, 9_403, 111, 5_000) }, sale({ freightCents: 20_000 }));
    expect(draft).toMatchObject({ baseCents: 92_072, amountCents: 4_604 });
  });

  it('venda sem CBS e IBS cobrados (2026) ou sem a conta gravada: vale o combinado, e o lançamento diz isso', () => {
    for (const composition of [null, split('inclui', 100_000, 0, 0)]) {
      const [draft] = compute({ base: 'sem_cbs_ibs', split: composition });
      expect(draft).toMatchObject({ baseCents: 100_000, amountCents: 5_000 });
      expect(draft).not.toHaveProperty('taxBase');
    }
  });

  it('recebimento: libera na proporção do que foi pago sobre o total a pagar, com o imposto (V01)', () => {
    const installment = (number: number, paidCents: number) => ({ installment: number, receivableId: `r${number}`, status: paidCents > 0 ? 'paga' as const : 'aberta' as const,
      amountCents: 54_305, paidCents, dueDate: '2027-01-05' });
    const half = releasedCents({ kind: 'comissao', status: 'prevista', baseMode: 'recebimento', amountCents: 5_000, paidCents: 0 }, [installment(1, 54_305), installment(2, 0)]);
    expect(half).toBe(2_500);
  });

  it('o estorno do cancelamento leva a mesma base da comissão', () => {
    const [draft] = compute({ base: 'sem_cbs_ibs', split: V02 });
    const entry: CommissionEntry = { ...draft!, id: 'e1', paidCents: 4_604, status: 'paga', createdAt: '', updatedAt: '' };
    expect(planSaleCancellation([entry]).reversals).toMatchObject([{ kind: 'estorno', amountCents: -4_604, taxBase: 'sem_cbs_ibs' }]);
  });

  it('a escolha vale na confirmação; mudar depois não refaz comissão antiga', async () => {
    const scope = { tenantId: 't1', companyId: 'c1' };
    const pricing = new InMemoryPricingRepository();
    const person = await pricing.transaction(async (tx) => {
      const created = await pricing.createSalesperson(tx, scope, { name: 'Lucas', userId: 'user-lucas', active: true }, 'dono');
      await pricing.createCommissionRule(tx, scope, { salespersonId: created.id, scope: 'geral', percentBp: 500, base: 'faturamento', active: true }, 'dono');
      return created;
    });
    const store = inMemoryCommissionStore({ pricing });
    const service = new CommissionsService(store, { receivables: { statusForSale: async () => [] } });
    const confirm = (document: SalesDocument) => store.transaction(scope, (tx) => service.onSaleConfirmed(tx, document));
    const first = sale({ salespersonId: person.id });
    store.directory.saleTaxes = { base: 'sem_cbs_ibs', split: V02 };
    await confirm(first);
    store.directory.saleTaxes = { base: 'combinado', split: V02 };
    await confirm(first);
    expect(store.repository.snapshot().entries.map((entry) => entry.amountCents)).toEqual([4_604]);
  });

  it('banco: a coluna nasce "combinado" para o que já existe, com a lista do TypeScript; a volta recusa se a escolha foi usada', () => {
    const read = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20261228000310_r27_base_da_comissao.sql`, import.meta.url), 'utf8');
    const up = read('');
    expect(up).toContain("ADD COLUMN tax_base text DEFAULT 'combinado'::text NOT NULL");
    expect(up).toContain(`CHECK (tax_base = ANY (ARRAY[${COMMISSION_TAX_BASES.map((base) => `'${base}'::text`).join(', ')}]))`);
    expect(up).not.toMatch(/^\s*(?:UPDATE|DELETE|TRUNCATE|GRANT)\b/imu);
    const down = read('down/');
    expect(down.indexOf('DOWN_COM_DADOS')).toBeGreaterThan(0);
    expect(down.indexOf('DROP COLUMN tax_base')).toBeGreaterThan(down.indexOf('DOWN_COM_DADOS'));
  });
});