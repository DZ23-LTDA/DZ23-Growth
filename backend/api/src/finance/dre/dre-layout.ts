import { sumCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import {
  DRE_RESULT_LINE_KEY,
  DRE_UNCLASSIFIED_KEY,
  DRE_UNCLASSIFIED_LABEL,
  DreError,
  dreMonths,
  isResultGroup,
} from './dre.types.js';

import type {
  DreAggregateRow,
  DreBasis,
  DreCategoryInfo,
  DreLayoutErrorCode,
  DreLayoutValidation,
  DreLineDraft,
  DreLineResult,
  DreReport,
} from './dre.types.js';

/**
 * F3-B7: o DRE gerencial sem banco — validação do layout, cálculo das linhas e montagem do relatório.
 *
 * Regras:
 * - Linha `grupos` soma os grupos do DRE; linha `categorias` soma as categorias listadas (ids exatos);
 *   categoria listada numa linha `categorias` SAI da linha do seu grupo (não conta duas vezes).
 * - Linha `formula` soma outras linhas com sinal (`sign`), em qualquer ordem (avaliação por chave).
 * - Linha `titulo` só organiza a tela (valor zero).
 * - Categoria que não cai em nenhuma linha vai para "Não classificado": nada some do relatório.
 * - Conferência: o resultado do relatório (linha `lucro_liquido`, ou a última fórmula; sem fórmula, a
 *   soma das linhas de resultado) mais a parte de resultado do "Não classificado" tem de bater com a soma
 *   do razão nas categorias de resultado, calculada à parte. Layout que não fecha mostra a diferença.
 */

const lower = (value: string) => value.toLowerCase();

/* ------------------------------------------------------------------------------------------------
 * Validação
 * ---------------------------------------------------------------------------------------------- */

export function validateLayout(lines: readonly DreLineDraft[]): DreLayoutValidation {
  const errors: Array<{ key: string; code: DreLayoutErrorCode }> = [];
  const push = (key: string, code: DreLayoutErrorCode) => {
    if (!errors.some((error) => error.key === key && error.code === code)) errors.push({ key, code });
  };

  const seenKeys = new Set<string>();
  const seenCategories = new Set<string>();
  const seenGroups = new Set<string>();
  for (const line of lines) {
    if (seenKeys.has(line.key)) push(line.key, 'KEY_DUPLICATE');
    seenKeys.add(line.key);
    if (line.kind === 'categorias') {
      const ids = (line.categoryIds ?? []).map(lower);
      if (ids.some((id) => seenCategories.has(id)) || new Set(ids).size !== ids.length) push(line.key, 'CATEGORY_IN_TWO_LINES');
      for (const id of ids) seenCategories.add(id);
    }
    if (line.kind === 'grupos') {
      const groups = line.dreGroups ?? [];
      if (groups.some((group) => seenGroups.has(group)) || new Set(groups).size !== groups.length) push(line.key, 'CATEGORY_IN_TWO_LINES');
      for (const group of groups) seenGroups.add(group);
    }
  }

  // Fórmula só aponta para linha que existe e tem valor (título não tem).
  const valued = new Set(lines.filter((line) => line.kind !== 'titulo').map((line) => line.key));
  for (const line of lines) {
    if (line.kind !== 'formula') continue;
    if ((line.formula?.terms ?? []).some((term) => !valued.has(term.key))) push(line.key, 'FORMULA_UNKNOWN_KEY');
  }

  // Circular: a fórmula alcança a si mesma seguindo as fórmulas que ela usa.
  const formulas = new Map(lines.filter((line) => line.kind === 'formula').map((line) => [line.key, (line.formula?.terms ?? []).map((term) => term.key)]));
  const reaches = (start: string): boolean => {
    const stack = [...(formulas.get(start) ?? [])];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const key = stack.pop()!;
      if (key === start) return true;
      if (visited.has(key)) continue;
      visited.add(key);
      stack.push(...(formulas.get(key) ?? []));
    }
    return false;
  };
  for (const line of lines) {
    if (line.kind === 'formula' && reaches(line.key)) push(line.key, 'FORMULA_CYCLE');
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/* ------------------------------------------------------------------------------------------------
 * Cálculo das linhas
 * ---------------------------------------------------------------------------------------------- */

export type DreSums = {
  /** Grupo → mês → centavos, só das categorias que NÃO estão numa linha `categorias`. */
  byGroup: Map<string, Map<string, number>>;
  /** Categoria (id em minúsculas) → mês → centavos. */
  byCategory: Map<string, Map<string, number>>;
};

/**
 * Pontos-base de `part` sobre `base` (≠ 0) pela NBR 5891: o meio exato vai para o par (ADR-0009, R-F6-86).
 * O sinal é o da divisão, também com receita negativa (o `ratioBp` de `report-compare` divide por |base|, regra de variação).
 */
function percentOfBaseBp(part: number, base: number): number {
  const numerator = BigInt(part) * 10_000n;
  const denominator = BigInt(base);
  return Number(denominator < 0n ? divideRoundHalfEven(-numerator, -denominator) : divideRoundHalfEven(numerator, denominator));
}

function monthsOf(sums: DreSums): string[] {
  const months = new Set<string>();
  for (const map of [...sums.byGroup.values(), ...sums.byCategory.values()]) for (const month of map.keys()) months.add(month);
  return [...months].sort();
}

/**
 * Valor de cada linha do layout, mês a mês. `months` fixa as colunas (zero onde não houve lançamento);
 * sem ele, os meses que aparecem nas somas. O layout tem de ser válido (`validateLayout`).
 */
export function evaluateLayout(lines: readonly DreLineDraft[], sums: DreSums, months: readonly string[] = monthsOf(sums)): DreLineResult[] {
  const byKey = new Map(lines.map((line) => [line.key, line]));
  const memo = new Map<string, number[]>();
  const zeros = () => months.map(() => 0);
  const pick = (map: Map<string, number> | undefined) => months.map((month) => map?.get(month) ?? 0);
  const add = (left: number[], right: number[], sign = 1) => left.map((value, index) => sumCents([value, sign * right[index]!]));

  const valueOf = (key: string, path: Set<string> = new Set()): number[] => {
    const cached = memo.get(key);
    if (cached) return cached;
    const line = byKey.get(key);
    if (!line || path.has(key)) throw new DreError('DRE_LAYOUT_INVALID', { errors: [{ key, code: line ? 'FORMULA_CYCLE' : 'FORMULA_UNKNOWN_KEY' }] });
    let value = zeros();
    if (line.kind === 'grupos') {
      for (const group of line.dreGroups ?? []) value = add(value, pick(sums.byGroup.get(group)));
    } else if (line.kind === 'categorias') {
      for (const id of line.categoryIds ?? []) value = add(value, pick(sums.byCategory.get(lower(id))));
    } else if (line.kind === 'formula') {
      const next = new Set(path).add(key);
      for (const term of line.formula?.terms ?? []) value = add(value, valueOf(term.key, next), term.sign);
    }
    memo.set(key, value);
    return value;
  };

  const results = lines.map((line) => {
    const values = valueOf(line.key);
    return {
      key: line.key,
      label: line.label,
      kind: line.kind,
      months: Object.fromEntries(months.map((month, index) => [month, values[index]!])),
      totalCents: sumCents(values),
      percentOfRevenueBp: null as number | null,
    };
  });

  // Percentual sobre a receita bruta: a primeira linha de grupos com o grupo "receita_bruta".
  const revenueIndex = lines.findIndex((line) => line.kind === 'grupos' && (line.dreGroups ?? []).includes('receita_bruta'));
  const revenue = revenueIndex >= 0 ? results[revenueIndex]!.totalCents : 0;
  if (revenue !== 0) {
    lines.forEach((line, index) => {
      if (line.showPercent && line.kind !== 'titulo') results[index]!.percentOfRevenueBp = percentOfBaseBp(results[index]!.totalCents, revenue);
    });
  }
  return results;
}

/* ------------------------------------------------------------------------------------------------
 * Relatório
 * ---------------------------------------------------------------------------------------------- */

export interface BuildDreReportInput {
  basis: DreBasis;
  from: string;
  to: string;
  layoutId: string;
  lines: readonly DreLineDraft[];
  rows: readonly DreAggregateRow[];
  categories: readonly DreCategoryInfo[];
  /** Σ do razão nas categorias de resultado (consulta à parte, sem o layout). */
  ledgerResultCents: number;
  partial: boolean;
}

export function buildDreReport(input: BuildDreReportInput): DreReport {
  const validation = validateLayout(input.lines);
  if (!validation.ok) throw new DreError('DRE_LAYOUT_INVALID', { errors: validation.errors });
  const months = dreMonths(input.from, input.to);
  const inRange = new Set(months);
  const categories = new Map(input.categories.map((category) => [lower(category.id), category]));
  const placed = new Set(input.lines.filter((line) => line.kind === 'categorias').flatMap((line) => (line.categoryIds ?? []).map(lower)));
  const covered = new Set(input.lines.filter((line) => line.kind === 'grupos').flatMap((line) => line.dreGroups ?? []));

  const byGroup = new Map<string, Map<string, number>>();
  const byCategory = new Map<string, Map<string, number>>();
  const unclassified = new Map<string, number>();
  const accumulate = (target: Map<string, Map<string, number>>, key: string, month: string, cents: number) => {
    const map = target.get(key) ?? new Map<string, number>();
    map.set(month, sumCents([map.get(month) ?? 0, cents]));
    target.set(key, map);
  };
  const classifiedResult: number[] = [];
  const unclassifiedResult: number[] = [];

  for (const row of input.rows) {
    if (!inRange.has(row.month)) continue;
    const id = lower(row.categoryId);
    const category = categories.get(id);
    accumulate(byCategory, id, row.month, row.amountCents);
    const group = row.dreGroup ?? category?.dreGroup;
    const result = group !== undefined && isResultGroup(group);
    const isPlaced = placed.has(id);
    if (group !== undefined && !isPlaced) accumulate(byGroup, group, row.month, row.amountCents);
    if (group !== undefined && (isPlaced || covered.has(group))) {
      if (result) classifiedResult.push(row.amountCents);
      continue;
    }
    unclassified.set(row.month, sumCents([unclassified.get(row.month) ?? 0, row.amountCents]));
    if (result) unclassifiedResult.push(row.amountCents);
  }

  const lines = evaluateLayout(input.lines, { byGroup, byCategory }, months);
  const unclassifiedMonths = months.map((month) => unclassified.get(month) ?? 0);
  const unclassifiedLine: DreLineResult = {
    key: DRE_UNCLASSIFIED_KEY,
    label: DRE_UNCLASSIFIED_LABEL,
    kind: 'categorias',
    months: Object.fromEntries(months.map((month, index) => [month, unclassifiedMonths[index]!])),
    totalCents: sumCents(unclassifiedMonths),
    percentOfRevenueBp: null,
  };

  const resultLine = lines.find((line) => line.key === DRE_RESULT_LINE_KEY) ?? [...lines].reverse().find((line) => line.kind === 'formula');
  const reportResultCents = sumCents([resultLine ? resultLine.totalCents : sumCents(classifiedResult), sumCents(unclassifiedResult)]);
  return {
    basis: input.basis,
    from: input.from,
    to: input.to,
    layoutId: input.layoutId,
    lines,
    unclassified: unclassifiedLine,
    partial: input.partial,
    ledgerCheck: {
      ledgerResultCents: input.ledgerResultCents,
      reportResultCents,
      differenceCents: sumCents([input.ledgerResultCents, -reportResultCents]),
    },
  };
}
