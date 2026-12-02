import { assertDate, isWithinValidity } from './pricing-validation.js';

import type { CommissionBase, CommissionRule, Salesperson } from './pricing.types.js';

export type ResolvedCommission = { percentBp: number; base: CommissionBase; ruleId: string | null };

/**
 * F2-C1: regra de comissão que vale para um item vendido por um vendedor (regra pura, sem banco).
 *
 * Precedência (a primeira camada com regra vence):
 *   vendedor+item → vendedor+categoria → vendedor+geral → todos+item → todos+categoria →
 *   todos+geral → `defaultCommissionBp` do vendedor (base `faturamento`, `ruleId: null`) → `null`.
 * Só contam regras ativas e válidas em `on` (validade inclusiva). Regra de outro vendedor nunca
 * vale. Regra de categoria só vale quando o item tem categoria.
 * Empate na mesma camada: maior `validFrom` (sem data conta como o mais antigo); persistindo o
 * empate, o menor `id` — o resultado não depende da ordem em que as regras chegam.
 */
export function resolveCommissionRule(input: {
  salesperson: Salesperson;
  itemId: string;
  categoryId?: string;
  rules: readonly CommissionRule[];
  on: string;
}): ResolvedCommission | null {
  const { salesperson, itemId, categoryId, rules, on } = input;
  assertDate(on);
  const candidates = rules.filter((rule) => rule.active && isWithinValidity(on, rule.validFrom, rule.validTo));
  const layers: Array<(rule: CommissionRule) => boolean> = [];
  for (const owner of [salesperson.id, null]) {
    layers.push((rule) => rule.salespersonId === owner && rule.scope === 'item' && rule.itemId === itemId);
    layers.push((rule) => rule.salespersonId === owner && rule.scope === 'categoria' && categoryId !== undefined && rule.categoryId === categoryId);
    layers.push((rule) => rule.salespersonId === owner && rule.scope === 'geral');
  }
  for (const matches of layers) {
    const winner = candidates.filter(matches).sort(newestFirst)[0];
    if (winner) return { percentBp: winner.percentBp, base: winner.base, ruleId: winner.id };
  }
  if (salesperson.defaultCommissionBp !== undefined && salesperson.defaultCommissionBp !== null) {
    return { percentBp: salesperson.defaultCommissionBp, base: 'faturamento', ruleId: null };
  }
  return null;
}

/**
 * "Só os seus" do recurso `commissions` (A2): o vendedor vê as regras dele e as que valem para
 * todos, nunca a de um colega. Sem vendedor vinculado ao usuário: só as de todos.
 */
export function commissionRulesVisibleTo<T extends Pick<CommissionRule, 'salespersonId'>>(
  rules: readonly T[],
  salespersonIds: readonly string[],
): T[] {
  const own = new Set(salespersonIds);
  return rules.filter((rule) => rule.salespersonId === null || own.has(rule.salespersonId));
}

function newestFirst(left: CommissionRule, right: CommissionRule): number {
  const leftFrom = left.validFrom ?? '';
  const rightFrom = right.validFrom ?? '';
  if (leftFrom !== rightFrom) return leftFrom > rightFrom ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
