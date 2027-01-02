import { sumCents } from '../../../../shared/src/money.js';
import { divideRoundHalfEven } from '../../../../shared/src/rounding.js';

import { defaultCategoryId } from '../setup/default-chart.js';
import { financeSystemCategoryId } from '../setup/system-categories.js';
import {
  DRE_COLLECTED_TAXES_LABEL,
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
  DreClosedLayout,
  DreLayoutErrorCode,
  DreLayoutValidation,
  DreLineDraft,
  DreLineResult,
  DreReport,
  DreTaxFacts,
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
 * - R-DIN-05: o mês que já estava fechado quando o modelo mudou usa as linhas de antes. Período com as duas versões mostra as linhas das
 *   duas, cada mês com o valor da sua; a mesma chave é a mesma linha, com o nome mais novo.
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

/** As linhas que valem no mês: as guardadas quando o modelo mudou com ele fechado, ou as atuais. */
const linesOfMonth = (month: string, current: readonly DreLineDraft[], closed: readonly DreClosedLayout[] = []): readonly DreLineDraft[] =>
  closed.find((version) => version.afterMonth < month && month <= version.throughMonth)?.lines ?? current;

/** Receita bruta: a primeira linha de grupos com o grupo "receita_bruta" do modelo de cada mês. Nenhum mês com essa linha → `null`. */
export function grossRevenueCents(report: Pick<DreReport, 'from' | 'to' | 'lines'>, current: readonly DreLineDraft[], closed: readonly DreClosedLayout[] = []): number | null {
  const byKey = new Map(report.lines.map((line) => [line.key, line]));
  const values = dreMonths(report.from, report.to).flatMap((month) => {
    const line = linesOfMonth(month, current, closed).find((item) => item.kind === 'grupos' && (item.dreGroups ?? []).includes('receita_bruta'));
    return line ? [byKey.get(line.key)?.months[month] ?? 0] : [];
  });
  return values.length === 0 ? null : sumCents(values);
}

export interface BuildDreReportInput {
  basis: DreBasis;
  from: string;
  to: string;
  layoutId: string;
  lines: readonly DreLineDraft[];
  /** Versões do modelo guardadas para os meses fechados. */
  closed?: readonly DreClosedLayout[];
  rows: readonly DreAggregateRow[];
  categories: readonly DreCategoryInfo[];
  /** Σ do razão nas categorias de resultado (consulta à parte, sem o layout). */
  ledgerResultCents: number;
  partial: boolean;
}

/** R27: a linha do imposto cobrado do cliente, para o modelo que não tem lugar para ele. `null`: nada foi cobrado fora das linhas dos modelos. */
function collectedTaxesLine(input: BuildDreReportInput, parts: ReadonlyArray<{ lines: readonly DreLineDraft[]; months: readonly string[] }>): DreLineDraft | null {
  const groups = new Map(input.categories.map((category) => [lower(category.id), category.dreGroup]));
  const missing = parts.some((part) => !hasCollectedTaxesLine(part.lines) && input.rows.some((row) => part.months.includes(row.month)
    && (row.dreGroup ?? groups.get(lower(row.categoryId))) === 'tributos_cobrados'
    && !part.lines.some((line) => line.kind === 'categorias' && (line.categoryIds ?? []).map(lower).includes(lower(row.categoryId)))));
  if (!missing) return null;
  const used = new Set(parts.flatMap((part) => part.lines.map((line) => line.key)));
  let key = 'tributos_cobrados';
  for (let copy = 2; used.has(key); copy += 1) key = `tributos_cobrados_${copy}`;
  return { key, label: DRE_COLLECTED_TAXES_LABEL, kind: 'grupos', dreGroups: ['tributos_cobrados'], categoryIds: null, formula: null, showPercent: false };
}
const hasCollectedTaxesLine = (lines: readonly DreLineDraft[]) => lines.some((line) => line.kind === 'grupos' && (line.dreGroups ?? []).includes('tributos_cobrados'));

/**
 * Receita líquida: soma às deduções o ICMS, o PIS e a Cofins das notas de venda, menos o crédito das compras (`facts`, por mês). É o valor da guia.
 *
 * O que a empresa lança nas deduções, fora as devoluções, é tido como esse mesmo imposto e toma o lugar dele, para nada ser descontado duas vezes: no
 * próprio mês, entra só o que falta; num mês seguinte (a guia lançada com o mês da venda já fechado), sai dali o que as notas já tinham descontado.
 * Crédito maior que o imposto passa para o mês seguinte, sem apagar a guia de um mês anterior que ainda não foi lançada. Os meses de antes de `from` (AAAA-MM) só servem para esse acerto.
 */
export function withSaleTaxes(scope: { tenantId: string; companyId: string }, from: string, rows: readonly DreAggregateRow[], facts: Pick<DreTaxFacts, 'months' | 'purchaseCredits'>,
  categories: readonly DreCategoryInfo[] = []): { rows: DreAggregateRow[]; added: Record<string, number>; notesCents: number; purchaseCreditCents: number; postedCents: number } {
  const returns = [defaultCategoryId(scope, 'devolucoes'), financeSystemCategoryId(scope, 'devolucoes_notas')];
  const groups = new Map(categories.map((category) => [lower(category.id), category.dreGroup]));
  const posted = rows.filter((row) => (row.dreGroup ?? groups.get(lower(row.categoryId))) === 'deducoes' && !returns.includes(lower(row.categoryId)))
    .map((row) => ({ month: row.month, cents: -row.amountCents }));
  const sumOf = (list: ReadonlyArray<{ month: string; cents: number }>, month: string): number => sumCents(list.filter((item) => item.month === month).map((item) => item.cents));
  const added: Record<string, number> = {};
  const totals = { notesCents: 0, purchaseCreditCents: 0, postedCents: 0 };
  /** O que as notas já descontaram e nenhum lançamento cobriu. */
  let unpaid = 0;
  /** Crédito das compras que passa adiante. */
  let carried = 0;
  for (const month of [...new Set([...facts.months, ...facts.purchaseCredits, ...posted].map((item) => item.month))].sort()) {
    const [notes, credit, paid] = [sumOf(facts.months, month), sumOf(facts.purchaseCredits, month), Math.max(0, sumOf(posted, month))];
    const before = unpaid - carried;
    const due = sumCents([notes, -credit, -carried]);
    unpaid = Math.max(0, sumCents([unpaid, Math.max(0, due), -paid]));
    carried = Math.max(0, -due);
    const change = unpaid - carried - before;
    if (month >= from) {
      if (change !== 0) added[month] = change;
      totals.notesCents = sumCents([totals.notesCents, notes]);
      totals.purchaseCreditCents = sumCents([totals.purchaseCreditCents, credit]);
      totals.postedCents = sumCents([totals.postedCents, paid]);
    }
  }
  const categoryId = defaultCategoryId(scope, 'impostos_vendas');
  return { added, ...totals, rows: [...rows.filter((row) => row.month >= from), ...Object.entries(added).map(([month, cents]): DreAggregateRow => ({ categoryId, month, amountCents: -cents, dreGroup: 'deducoes' }))] };
}

/**
 * A empresa paga ao fornecedor a CBS e o IBS que vai recuperar: saem da despesa (o custo do produto já está sem eles) e vão para os tributos fora do
 * resultado, abatendo o que ela cobrou dos clientes.
 */
export function withReformCredits(scope: { tenantId: string; companyId: string }, from: string, rows: readonly DreAggregateRow[], credits: DreTaxFacts['reformCredits'] = []): { rows: readonly DreAggregateRow[]; reformCreditCents: number } {
  const period = credits.filter((credit) => credit.month >= from);
  const recoverable = financeSystemCategoryId(scope, 'cbs_ibs_recolhidos');
  return { reformCreditCents: sumCents(period.map((credit) => credit.cents)), rows: [...rows, ...period.flatMap(({ month, cents, categoryId, dreGroup }): DreAggregateRow[] => [
    { categoryId, month, amountCents: cents, dreGroup }, { categoryId: recoverable, month, amountCents: -cents, dreGroup: 'tributos_cobrados' }])] };
}

export function buildDreReport(input: BuildDreReportInput): DreReport {
  const months = dreMonths(input.from, input.to);
  const parts: Array<{ lines: readonly DreLineDraft[]; months: string[] }> = [];
  for (const month of months) {
    const lines = linesOfMonth(month, input.lines, input.closed);
    if (parts.at(-1)?.lines === lines) parts.at(-1)!.months.push(month);
    else parts.push({ lines, months: [month] });
  }
  const current = JSON.stringify(input.lines.map(content));
  const older = parts.filter((part) => part.lines !== input.lines && JSON.stringify(part.lines.map(content)) !== current).flatMap((part) => part.months);
  const taxes = collectedTaxesLine(input, parts);
  const layouts = parts.map(({ lines }) => (taxes && !hasCollectedTaxesLine(lines) ? [...lines, taxes] : lines));
  const reports = parts.map((part, index) => buildPart({ ...input, lines: layouts[index]! }, part.months));
  const report = reports.length === 1 ? reports[0]! : joinParts(input, months, layouts, reports);
  return older.length === 0 ? report : { ...report, closedLayoutMonths: older };
}

const content = (line: DreLineDraft) => [line.key, line.label, line.kind, line.dreGroups, line.categoryIds?.map(lower) ?? null, line.formula?.terms.map((term) => [term.key, term.sign]) ?? null, line.showPercent];

/** Junta os trechos do período feitos com versões diferentes do modelo: a ordem é a do mais novo, com as linhas só dos antigos depois da que as antecedia. */
function joinParts(input: BuildDreReportInput, months: readonly string[], layouts: ReadonlyArray<readonly DreLineDraft[]>, reports: readonly DreReport[]): DreReport {
  const drafts: DreLineDraft[] = [...layouts.at(-1)!];
  for (const layout of [...layouts].reverse()) {
    layout.forEach((line, index) => {
      if (drafts.some((other) => other.key === line.key)) return;
      const before = index === 0 ? -1 : drafts.findIndex((other) => other.key === layout[index - 1]!.key);
      drafts.splice(before + 1, 0, line);
    });
  }
  const join = (pick: (report: DreReport) => DreLineResult | undefined, base: Pick<DreLineResult, 'key' | 'label' | 'kind'>): DreLineResult => {
    const values = Object.assign({}, ...reports.map((report) => pick(report)?.months ?? {})) as Record<string, number>;
    return { key: base.key, label: base.label, kind: base.kind, months: Object.fromEntries(months.map((month) => [month, values[month] ?? 0])),
      totalCents: sumCents(reports.map((report) => pick(report)?.totalCents ?? 0)), percentOfRevenueBp: null };
  };
  const lines = drafts.map((line) => join((report) => report.lines.find((item) => item.key === line.key), line));
  const revenue = grossRevenueCents({ from: input.from, to: input.to, lines }, input.lines, input.closed) ?? 0;
  drafts.forEach((line, index) => {
    if (revenue !== 0 && line.showPercent && line.kind !== 'titulo') lines[index]!.percentOfRevenueBp = percentOfBaseBp(lines[index]!.totalCents, revenue);
  });
  const reportResultCents = sumCents(reports.map((report) => report.ledgerCheck.reportResultCents));
  return { ...reports[0]!, from: input.from, to: input.to, lines, unclassified: join((report) => report.unclassified, reports[0]!.unclassified),
    ledgerCheck: { ledgerResultCents: input.ledgerResultCents, reportResultCents, differenceCents: sumCents([input.ledgerResultCents, -reportResultCents]) } };
}

/** Os meses seguidos que usam as mesmas linhas. */
function buildPart(input: BuildDreReportInput, months: readonly string[]): DreReport {
  const validation = validateLayout(input.lines);
  if (!validation.ok) throw new DreError('DRE_LAYOUT_INVALID', { errors: validation.errors });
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
