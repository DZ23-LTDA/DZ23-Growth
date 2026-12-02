import { describe, expect, it } from 'vitest';

import { commissionRulesVisibleTo, resolveCommissionRule } from '../api/src/pricing/index.js';

import type { CommissionRule, Salesperson } from '../api/src/pricing/index.js';

/*
 * F2-C1: precedência da regra de comissão (um caso por camada):
 *   vendedor+item → vendedor+categoria → vendedor+geral → todos+item → todos+categoria →
 *   todos+geral → defaultCommissionBp do vendedor (base faturamento) → null.
 * Empate na mesma camada: maior validFrom. Regra inativa ou fora da validade não conta.
 */
const ANA = 'f1c1c000-0000-4000-8000-000000000001';
const BETO = 'f1c1c000-0000-4000-8000-000000000002';
const ITEM = 'f1c1a000-0000-4000-8000-000000000001';
const OTHER_ITEM = 'f1c1a000-0000-4000-8000-000000000009';
const CATEGORY = 'f1c1d000-0000-4000-8000-000000000001';
const OTHER_CATEGORY = 'f1c1d000-0000-4000-8000-000000000009';
const on = '2026-12-02';

const ana: Salesperson = { id: ANA, name: 'Ana', defaultCommissionBp: 150, active: true };
const beto: Salesperson = { id: BETO, name: 'Beto', active: true };

let sequence = 0;
function rule(overrides: Partial<CommissionRule>): CommissionRule {
  sequence += 1;
  return {
    id: `f1c1e000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    salespersonId: null,
    scope: 'geral',
    percentBp: 100,
    base: 'faturamento',
    active: true,
    ...overrides,
  };
}

const layers = {
  spItem: rule({ salespersonId: ANA, scope: 'item', itemId: ITEM, percentBp: 900, base: 'recebimento' }),
  spCategory: rule({ salespersonId: ANA, scope: 'categoria', categoryId: CATEGORY, percentBp: 800 }),
  spGeneral: rule({ salespersonId: ANA, scope: 'geral', percentBp: 700 }),
  allItem: rule({ scope: 'item', itemId: ITEM, percentBp: 600 }),
  allCategory: rule({ scope: 'categoria', categoryId: CATEGORY, percentBp: 500, base: 'recebimento' }),
  allGeneral: rule({ scope: 'geral', percentBp: 400 }),
  otherSpItem: rule({ salespersonId: BETO, scope: 'item', itemId: ITEM, percentBp: 9999 }),
  otherItem: rule({ salespersonId: ANA, scope: 'item', itemId: OTHER_ITEM, percentBp: 9998 }),
  otherCategory: rule({ salespersonId: ANA, scope: 'categoria', categoryId: OTHER_CATEGORY, percentBp: 9997 }),
};
const all = Object.values(layers);
const without = (...keys: Array<keyof typeof layers>) => all.filter((item) => !keys.some((key) => layers[key] === item));

describe('resolveCommissionRule: uma camada por caso', () => {
  it.each([
    ['1. vendedor + item', all, { percentBp: 900, base: 'recebimento', ruleId: layers.spItem.id }],
    ['2. vendedor + categoria', without('spItem'), { percentBp: 800, base: 'faturamento', ruleId: layers.spCategory.id }],
    ['3. vendedor + geral', without('spItem', 'spCategory'), { percentBp: 700, base: 'faturamento', ruleId: layers.spGeneral.id }],
    ['4. todos + item', without('spItem', 'spCategory', 'spGeneral'), { percentBp: 600, base: 'faturamento', ruleId: layers.allItem.id }],
    ['5. todos + categoria', without('spItem', 'spCategory', 'spGeneral', 'allItem'), { percentBp: 500, base: 'recebimento', ruleId: layers.allCategory.id }],
    ['6. todos + geral', without('spItem', 'spCategory', 'spGeneral', 'allItem', 'allCategory'), { percentBp: 400, base: 'faturamento', ruleId: layers.allGeneral.id }],
    ['7. padrão do vendedor', without('spItem', 'spCategory', 'spGeneral', 'allItem', 'allCategory', 'allGeneral'), { percentBp: 150, base: 'faturamento', ruleId: null }],
  ] as const)('%s', (_name, rules, expected) => {
    expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, categoryId: CATEGORY, rules, on })).toEqual(expected);
  });

  it('8. sem regra e sem padrão do vendedor → null', () => {
    expect(resolveCommissionRule({ salesperson: beto, itemId: OTHER_ITEM, rules: [layers.otherItem, layers.otherCategory], on })).toBeNull();
  });

  it('padrão do vendedor 0 % é uma resposta (não cai para null)', () => {
    expect(resolveCommissionRule({ salesperson: { ...beto, defaultCommissionBp: 0 }, itemId: ITEM, rules: [], on }))
      .toEqual({ percentBp: 0, base: 'faturamento', ruleId: null });
  });

  it('regra de categoria não vale sem categoria do item', () => {
    expect(resolveCommissionRule({ salesperson: ana, itemId: OTHER_ITEM, rules: [layers.spCategory, layers.allGeneral], on }))
      .toEqual({ percentBp: 400, base: 'faturamento', ruleId: layers.allGeneral.id });
  });

  it('regra de outro vendedor nunca vale', () => {
    expect(resolveCommissionRule({ salesperson: beto, itemId: ITEM, rules: [layers.spItem, layers.spGeneral, layers.allGeneral], on }))
      .toEqual({ percentBp: 400, base: 'faturamento', ruleId: layers.allGeneral.id });
  });
});

describe('resolveCommissionRule: validade, inativa e empate', () => {
  it('regra vencida (validTo antes da data) é ignorada', () => {
    const expired = rule({ salespersonId: ANA, scope: 'item', itemId: ITEM, percentBp: 1000, validTo: '2026-12-01' });
    expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules: [expired, layers.allGeneral], on }))
      .toEqual({ percentBp: 400, base: 'faturamento', ruleId: layers.allGeneral.id });
  });

  it('regra futura (validFrom depois da data) é ignorada', () => {
    const future = rule({ salespersonId: ANA, scope: 'geral', percentBp: 1000, validFrom: '2026-12-03' });
    expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules: [future], on }))
      .toEqual({ percentBp: 150, base: 'faturamento', ruleId: null });
  });

  it('regra inativa é ignorada', () => {
    const inactive = rule({ salespersonId: ANA, scope: 'geral', percentBp: 1000, active: false });
    expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules: [inactive], on }))
      .toEqual({ percentBp: 150, base: 'faturamento', ruleId: null });
  });

  it('validade inclusiva nas duas pontas', () => {
    const exact = rule({ salespersonId: ANA, scope: 'geral', percentBp: 1000, validFrom: on, validTo: on });
    expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules: [exact], on })?.ruleId).toBe(exact.id);
  });

  it('empate na mesma camada: vence o maior validFrom (sem data conta como o mais antigo)', () => {
    const open = rule({ salespersonId: ANA, scope: 'geral', percentBp: 300 });
    const older = rule({ salespersonId: ANA, scope: 'geral', percentBp: 310, validFrom: '2026-01-01' });
    const newer = rule({ salespersonId: ANA, scope: 'geral', percentBp: 320, validFrom: '2026-06-01' });
    for (const rules of [[open, older, newer], [newer, older, open], [older, open, newer]]) {
      expect(resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules, on })?.ruleId).toBe(newer.id);
    }
  });

  it('empate total (mesmo validFrom): menor id, para o resultado não depender da ordem', () => {
    const first = rule({ scope: 'geral', percentBp: 200, validFrom: '2026-01-01' });
    const second = rule({ scope: 'geral', percentBp: 210, validFrom: '2026-01-01' });
    expect(resolveCommissionRule({ salesperson: beto, itemId: ITEM, rules: [second, first], on })?.ruleId).toBe(first.id);
    expect(resolveCommissionRule({ salesperson: beto, itemId: ITEM, rules: [first, second], on })?.ruleId).toBe(first.id);
  });

  it('data inválida → PRICING_DATE_INVALID', () => {
    expect(() => resolveCommissionRule({ salesperson: ana, itemId: ITEM, rules: [], on: '2026-13-01' }))
      .toThrowError(expect.objectContaining({ code: 'PRICING_DATE_INVALID' }) as Error);
  });
});

describe('commissionRulesVisibleTo ("só os seus" do recurso commissions)', () => {
  it('vendedor vê as regras dele e as de todos, nunca a do colega', () => {
    const visible = commissionRulesVisibleTo(all, [ANA]);
    expect(visible).toContain(layers.spItem);
    expect(visible).toContain(layers.allGeneral);
    expect(visible).not.toContain(layers.otherSpItem);
  });

  it('sem vendedor vinculado: só as regras de todos', () => {
    expect(commissionRulesVisibleTo(all, []).every((item) => item.salespersonId === null)).toBe(true);
  });
});
