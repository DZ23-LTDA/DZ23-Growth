import { compareCents } from '../../../../shared/src/report-compare.js';
import { metricBasesOf } from '../../../../shared/src/report-metric.types.js';
import { metricByKey } from '../catalog/index.js';
import { COLUMN_KINDS } from '../types.js';

import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { MetricBasis, MetricDefinition, PeriodBasis } from '../../../../shared/src/report-metric.types.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { ReconciliationLine, ReportColumn, ReportResult, ReportRunContext } from '../types.js';

/*
 * F6-B2 (REQ-F6-024, REQ-F6-055): o envelope único (`ReportResult`, A3) montado e conferido pelo motor.
 *
 * - `buildReportResult`: o relatório da biblioteca entrega o que calculou; o motor completa período, fuso, "gerado em",
 *   "dados até" (o instante do retrato) e a base de cada métrica, lida no catálogo (R-F6-04/05);
 * - `assertReportResult`: conferência do contrato depois de cada execução (erro de programação → 500, nunca um número
 *   errado na tela): métricas só do catálogo, base permitida, colunas tipadas, totais e conferência em inteiros seguros,
 *   `differenceCents = reportCents − sourceCents`, o mesmo período e o mesmo retrato;
 * - `withComparison`: variação e percentual de cada total pelo `compareCents` (A3); total `null` (restrito ou sem base)
 *   fica fora da comparação, nunca vira 0.
 */

export type ReportEngineErrorCode =
  | 'REPORT_NOT_FOUND'
  | 'REPORT_PAGE_INVALID'
  | 'REPORT_CURSOR_INVALID'
  | 'REPORT_QUERY_INVALID'
  | 'REPORT_TIMEOUT'
  | 'REPORT_ENGINE_CONTRACT';

const STATUS: Readonly<Record<ReportEngineErrorCode, number>> = Object.freeze({
  REPORT_NOT_FOUND: 404,
  REPORT_PAGE_INVALID: 400,
  REPORT_CURSOR_INVALID: 400,
  REPORT_QUERY_INVALID: 400,
  REPORT_TIMEOUT: 503,
  REPORT_ENGINE_CONTRACT: 500,
});

const MESSAGES: Readonly<Record<ReportEngineErrorCode, string>> = Object.freeze({
  REPORT_NOT_FOUND: 'Relatório não encontrado. Volte à biblioteca de relatórios e escolha um da lista.',
  REPORT_PAGE_INVALID: 'Página fora do limite: use página a partir de 1 e de 1 a 500 linhas por página.',
  REPORT_CURSOR_INVALID: 'Esta continuação da lista não vale para este relatório, período ou filtro. Volte à primeira página e avance de novo.',
  REPORT_QUERY_INVALID: 'Filtros fora do formato. Confira os campos informados e tente de novo.',
  REPORT_TIMEOUT: 'O relatório demorou demais. Escolha um período menor ou menos filtros.',
  REPORT_ENGINE_CONTRACT: 'O relatório devolveu um resultado fora do padrão. Avise o suporte; nenhum número foi mostrado.',
});

export class ReportEngineError extends Error {
  readonly statusCode: number;
  /** A mensagem chega à tela também no 503 (tempo-limite); o 500 de contrato fica com a mensagem genérica. */
  readonly expose: boolean;

  constructor(readonly code: ReportEngineErrorCode, readonly details: Record<string, unknown> = {}) {
    super(MESSAGES[code]);
    this.name = 'ReportEngineError';
    this.statusCode = STATUS[code];
    this.expose = code !== 'REPORT_ENGINE_CONTRACT';
  }
}

/** Busca no catálogo (padrão: `metricByKey`, o catálogo real; os testes passam um catálogo de teste). */
export type MetricLookup = (key: string) => MetricDefinition;

export function metricLookupOf(catalog: readonly MetricDefinition[]): MetricLookup {
  const byKey = new Map(catalog.map((metric) => [metric.key, metric]));
  return (key) => {
    const metric = byKey.get(key);
    if (!metric) return metricByKey(key); // mesma falha do catálogo real (REPORT_METRIC_NOT_FOUND)
    return metric;
  };
}

function contract(reason: string, details: Record<string, unknown> = {}): ReportEngineError {
  return new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason, ...details });
}

function lookupOrContract(lookup: MetricLookup, key: string): MetricDefinition {
  try {
    return lookup(key);
  } catch {
    throw contract('metrica_fora_do_catalogo', { metricKey: key });
  }
}

/** Base usada de uma métrica: a escolhida (se permitida) ou a padrão; composta é sempre `composta`. */
function basisOf(metric: MetricDefinition, chosen: PeriodBasis | undefined): MetricBasis {
  if (metric.basis === 'composta') {
    if (chosen !== undefined) throw contract('base_escolhida_em_metrica_composta', { metricKey: metric.key });
    return 'composta';
  }
  const basis = chosen ?? metric.basis;
  if (!metricBasesOf(metric).includes(basis)) throw contract('base_nao_permitida', { metricKey: metric.key, basis });
  return basis;
}

/** O que o relatório calculou; o resto do envelope vem do motor. */
export interface ReportResultInput<Row> {
  reportKey: string;
  title: string;
  period: Period;
  columns: ReportColumn[];
  rows: Row[];
  page: ReportResult<Row>['page'];
  totals: Record<string, number | null>;
  reconciliation: ReconciliationLine[];
  metrics: string[];
  /** Base escolhida na consulta para a métrica que permite várias (R-F6-04); sem a chave, a base padrão. */
  metricBases?: Record<string, PeriodBasis>;
  partial?: boolean;
  restricted?: string[];
  /** Alguma linha do conjunto inteiro (qualquer página) está em contagem cega para quem vê. */
  blindCount?: boolean;
  limitations?: string[];
  /** O que mudou neste período; lista vazia não sai no envelope. */
  notices?: string[];
}

export function buildReportResult<Row>(ctx: Pick<ReportRunContext, 'timeZone' | 'generatedAt' | 'dataAsOf'>, input: ReportResultInput<Row>,
  lookup: MetricLookup = metricByKey): ReportResult<Row> {
  const metricBases: Record<string, MetricBasis> = {};
  for (const key of input.metrics) metricBases[key] = basisOf(lookupOrContract(lookup, key), input.metricBases?.[key]);
  for (const key of Object.keys(input.metricBases ?? {})) {
    if (!input.metrics.includes(key)) throw contract('base_de_metrica_nao_usada', { metricKey: key });
  }
  return {
    reportKey: input.reportKey,
    title: input.title,
    period: { from: input.period.from, to: input.period.to },
    comparison: { mode: 'nenhuma', period: null },
    columns: input.columns.map((column) => ({ ...column })),
    rows: input.rows,
    page: input.page ? { ...input.page } : null,
    totals: { ...input.totals },
    totalsComparison: null,
    reconciliation: input.reconciliation.map((line) => ({ ...line })),
    metrics: [...input.metrics],
    metricBases,
    partial: input.partial === true,
    restricted: [...(input.restricted ?? [])],
    ...(input.blindCount === true ? { blindCount: true as const } : {}),
    limitations: [...(input.limitations ?? [])],
    ...(input.notices && input.notices.length > 0 ? { notices: [...input.notices] } : {}),
    generatedAt: ctx.generatedAt,
    dataAsOf: ctx.dataAsOf,
    timeZone: ctx.timeZone,
  };
}

const isSafeInteger = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/**
 * Confere o envelope devolvido por um relatório (erro de programação → `REPORT_ENGINE_CONTRACT`, 500). Nada aqui
 * corrige o número: o resultado fora do contrato não chega à tela.
 */
export function assertReportResult<Row>(result: ReportResult<Row>, expected: {
  reportKey: string; period: Period; ctx: Pick<ReportRunContext, 'timeZone' | 'generatedAt' | 'dataAsOf'>; maxPageSize: number; lookup?: MetricLookup;
}): void {
  const lookup = expected.lookup ?? metricByKey;
  if (!result || typeof result !== 'object') throw contract('resultado_ausente');
  if (result.reportKey !== expected.reportKey) throw contract('chave_diferente', { reportKey: result.reportKey });
  if (result.period?.from !== expected.period.from || result.period?.to !== expected.period.to) throw contract('periodo_diferente');
  if (result.timeZone !== expected.ctx.timeZone || result.generatedAt !== expected.ctx.generatedAt || result.dataAsOf !== expected.ctx.dataAsOf) {
    throw contract('retrato_diferente');
  }
  if (!Array.isArray(result.rows)) throw contract('linhas_ausentes');

  const metrics = new Set<string>();
  for (const key of result.metrics ?? []) {
    if (metrics.has(key)) throw contract('metrica_repetida', { metricKey: key });
    metrics.add(key);
    const base = result.metricBases?.[key];
    const metric = lookupOrContract(lookup, key);
    if (base === undefined) throw contract('base_ausente', { metricKey: key });
    if (base === 'composta' ? metric.basis !== 'composta' : !metricBasesOf(metric).includes(base)) throw contract('base_nao_permitida', { metricKey: key, basis: base });
  }
  for (const key of Object.keys(result.metricBases ?? {})) {
    if (!metrics.has(key)) throw contract('base_de_metrica_nao_usada', { metricKey: key });
  }

  const columnKeys = new Set<string>();
  for (const column of result.columns ?? []) {
    if (columnKeys.has(column.key)) throw contract('coluna_repetida', { column: column.key });
    columnKeys.add(column.key);
    if (!COLUMN_KINDS.includes(column.kind)) throw contract('tipo_de_coluna_invalido', { column: column.key });
    if (column.metricKey !== undefined && !metrics.has(column.metricKey)) throw contract('coluna_com_metrica_nao_declarada', { column: column.key });
  }

  for (const [key, value] of Object.entries(result.totals ?? {})) {
    if (value !== null && !isSafeInteger(value)) throw contract('total_nao_inteiro', { total: key });
  }
  for (const line of result.reconciliation ?? []) {
    if (!isSafeInteger(line.reportCents) || !isSafeInteger(line.sourceCents) || !isSafeInteger(line.differenceCents)) {
      throw contract('conferencia_nao_inteira', { label: line.label });
    }
    if (line.unit !== undefined && !['centavos', 'quantidade', 'pontos_base'].includes(line.unit)) throw contract('conferencia_unidade_invalida', { label: line.label });
    if (line.differenceCents !== line.reportCents - line.sourceCents) throw contract('conferencia_diferenca_errada', { label: line.label });
  }

  if (result.page !== null) {
    const page = result.page;
    if (!page || !isSafeInteger(page.page) || page.page < 1 || !isSafeInteger(page.pageSize) || page.pageSize < 1
      || page.pageSize > expected.maxPageSize || !isSafeInteger(page.total) || page.total < 0) throw contract('pagina_invalida');
    if (page.nextCursor !== undefined && page.nextCursor !== null && (typeof page.nextCursor !== 'string' || page.nextCursor === '')) throw contract('cursor_invalido');
    if (result.rows.length > page.pageSize) throw contract('pagina_maior_que_o_limite');
  }
}

/**
 * Comparação de períodos: `totalsComparison` por `compareCents` em cada total presente nos dois períodos. Total `null`
 * em qualquer um dos lados (restrito ou sem base) fica fora — nunca é comparado como 0.
 */
export function withComparison<Row>(result: ReportResult<Row>, previous: ReportResult<unknown>, mode: Exclude<ComparisonMode, 'nenhuma'>): ReportResult<Row> {
  const totalsComparison: NonNullable<ReportResult<Row>['totalsComparison']> = {};
  for (const [key, current] of Object.entries(result.totals)) {
    const before = previous.totals[key];
    if (isSafeInteger(current) && isSafeInteger(before)) totalsComparison[key] = compareCents(current, before);
  }
  return {
    ...result,
    comparison: { mode, period: { from: previous.period.from, to: previous.period.to } },
    totalsComparison,
  };
}
