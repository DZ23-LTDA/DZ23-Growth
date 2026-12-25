import { z } from 'zod';

import { COMPARISON_MODES } from '../../../../shared/src/report-compare.js';
import { GRANULARITIES, PERIOD_PRESETS, assertPeriodLimit, previousPeriod, resolvePeriod, samePeriodLastYear } from '../../../../shared/src/report-period.js';
import { knownWorkspaceModuleIds } from '../../workspace-records/workspace-module-catalog.js';
import { readCursor } from './cursor.js';
import { parsePageRequest, MAX_REPORT_PAGE_SIZE } from './pagination.js';
import { checkedStatementTimeout } from './read-transaction.js';
import { ReportEngineError, assertReportResult, withComparison } from './report-envelope.js';
import { reportRunContextOf } from './report-scope.js';

import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { Granularity, Period, PeriodPreset } from '../../../../shared/src/report-period.js';
import type { LibraryReport, ReportResult } from '../types.js';
import type { ReportReadExecutor } from './read-transaction.js';
import type { MetricLookup } from './report-envelope.js';
import type { ReportScope } from './report-scope.js';

/*
 * F6-B2 (REQ-F6-012, REQ-F6-023, REQ-F6-030, REQ-F6-031; ADR-0009 §2.4, §2.10): execução de um relatório da biblioteca.
 *
 * Ordem (a rota já decidiu o acesso ANTES, no `preValidation`): consulta → base comum (período no fuso da empresa,
 * comparação, granularidade, página) → filtros do relatório (zod estrito) → UMA transação de leitura com tempo-limite →
 * período atual e, se pedido, o de comparação, NO MESMO retrato → conferência do envelope → `totalsComparison`.
 *
 * Filtros de um relatório: `reportFiltersSchema({ ...campos próprios })` — o motor entrega no objeto os campos comuns
 * já resolvidos (`period`, `comparison`, `granularity`, `page`, `pageSize`) e o relatório só declara os seus.
 */

/** Campos comuns que todo relatório recebe já resolvidos pelo motor. */
export interface ReportBaseFilters {
  period: Period;
  comparison: ComparisonMode;
  granularity: Granularity;
  page: number;
  pageSize: number;
  /** Valores da última linha já vista, conferidos pelo motor; com eles a página começa depois dessa linha (`cursor.ts`). */
  cursor?: readonly string[] | undefined;
}

/** Um relatório qualquer da biblioteca (a lista de `library/index.ts`). */
export type AnyLibraryReport = LibraryReport<ReportBaseFilters, unknown>;

const DATE_TEXT = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);

/** Esquema dos filtros de um relatório: os comuns (já resolvidos pelo motor) + os próprios; campo desconhecido → recusa. */
export function reportFiltersSchema<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.object({
    period: z.object({ from: DATE_TEXT, to: DATE_TEXT }).strict(),
    comparison: z.enum(['nenhuma', 'periodo_anterior', 'ano_anterior'] satisfies ComparisonMode[]),
    granularity: z.enum(['dia', 'semana', 'mes'] satisfies Granularity[]),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1).max(MAX_REPORT_PAGE_SIZE),
    // Só o motor preenche: `cursor` da consulta é chave comum e nunca chega aqui como filtro.
    cursor: z.array(z.string()).readonly().optional(),
    ...shape,
  }).strict();
}

/** Chaves da consulta que o motor lê (o resto vai para os filtros do relatório). `companyId` já foi conferido na sessão. */
const BASE_KEYS = new Set(['preset', 'from', 'to', 'comparison', 'granularity', 'page', 'pageSize', 'cursor', 'companyId']);

/**
 * Forma fechada do nome de um filtro de relatório (o nome vem de quem chama a rota): letra, depois letras, dígitos ou `_`,
 * até 64. Nomes que mexem no protótipo nunca passam, mesmo que caibam na forma (CodeQL js/remote-property-injection).
 */
const FILTER_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const FORBIDDEN_FILTER_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

function assertFilterKey(key: string): void {
  if (FORBIDDEN_FILTER_KEYS.has(key) || !FILTER_KEY.test(key)) {
    throw new ReportEngineError('REPORT_QUERY_INVALID', { field: key.slice(0, 64) });
  }
}

/** Os filtros próprios do relatório: chave conferida, juntados num `Map` e entregues num objeto sem protótipo. */
function reportOwnFilters(query: Record<string, unknown>): Record<string, unknown> {
  const own = new Map<string, unknown>();
  for (const [key, value] of Object.entries(query)) {
    if (BASE_KEYS.has(key)) continue;
    assertFilterKey(key);
    own.set(key, value);
  }
  return Object.assign(Object.create(null) as Record<string, unknown>, Object.fromEntries(own));
}

function plainQuery(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
  return { ...(raw as Record<string, unknown>) };
}

function single(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ReportEngineError('REPORT_QUERY_INVALID', { field });
  return value;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], fallback: T, field: string): T {
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value)) throw new ReportEngineError('REPORT_QUERY_INVALID', { field });
  return value as T;
}

/** Base comum da consulta, resolvida com o "hoje" da empresa. Período padrão: mês atual; comparação: nenhuma; dia. */
/** `longPeriod` do relatório tira só o limite de tamanho do período; data inválida ou invertida continua recusada. */
export function resolveBaseFilters(rawQuery: unknown, today: string, maxPageSize: number = MAX_REPORT_PAGE_SIZE, limits: { longPeriod?: boolean | undefined } = {}): { base: ReportBaseFilters; rest: Record<string, unknown> } {
  const query = plainQuery(rawQuery);
  const preset = oneOf<PeriodPreset>(single(query.preset, 'preset'), PERIOD_PRESETS, 'mes_atual', 'preset');
  const from = single(query.from, 'from');
  const to = single(query.to, 'to');
  const comparison = oneOf<ComparisonMode>(single(query.comparison, 'comparison'), COMPARISON_MODES, 'nenhuma', 'comparison');
  const granularity = oneOf<Granularity>(single(query.granularity, 'granularity'), GRANULARITIES, 'dia', 'granularity');
  const { page, pageSize } = parsePageRequest({ page: query.page, pageSize: query.pageSize }, maxPageSize);
  const period = resolvePeriod({ preset, ...(from === undefined ? {} : { from }), ...(to === undefined ? {} : { to }) }, today);
  if (limits.longPeriod !== true) assertPeriodLimit(period, granularity);
  const rest = reportOwnFilters(query);
  return { base: { period, comparison, granularity, page, pageSize }, rest };
}

export function comparisonPeriodOf(period: Period, mode: Exclude<ComparisonMode, 'nenhuma'>): Period {
  return mode === 'periodo_anterior' ? previousPeriod(period) : samePeriodLastYear(period);
}

export interface RunReportOptions {
  executor: ReportReadExecutor;
  /** Relógio ("gerado em"). Padrão: o do sistema. */
  now?: () => Date;
  /** Tempo-limite de cada execução (padrão 15 s). */
  statementTimeoutMs?: number;
  /** Teto de linhas por página (padrão e máximo: 500). */
  maxPageSize?: number;
  /** Catálogo de métricas (padrão: o real). */
  metricLookup?: MetricLookup;
}

/** Só as partes do erro de validação que não ecoam valor (caminho e código). */
function issuesOf(error: z.ZodError): Array<{ path: string; code: string }> {
  return error.issues.slice(0, 20).map((issue) => ({ path: issue.path.map(String).join('.'), code: issue.code }));
}

/**
 * Executa o relatório com o acesso de quem vê (`scope`). A transação só começa depois de a consulta inteira ser
 * validada; o período de comparação é lido no MESMO retrato.
 */
export async function runReport<F extends ReportBaseFilters, R>(report: LibraryReport<F, R>, scope: ReportScope, rawQuery: unknown,
  options: RunReportOptions): Promise<ReportResult<R>> {
  const maxPageSize = Math.min(options.maxPageSize ?? MAX_REPORT_PAGE_SIZE, MAX_REPORT_PAGE_SIZE);
  const statementTimeoutMs = checkedStatementTimeout(options.statementTimeoutMs);
  const now = options.now ?? (() => new Date());
  const { base, rest } = resolveBaseFilters(rawQuery, scope.today, maxPageSize, { longPeriod: report.longPeriod });

  const parsed = report.filters.safeParse({ ...rest, ...base });
  if (!parsed.success) throw new ReportEngineError('REPORT_QUERY_INVALID', { issues: issuesOf(parsed.error) });
  let filters = parsed.data;
  if (!filters || filters.period?.from !== base.period.from || filters.period?.to !== base.period.to || filters.comparison !== base.comparison
    || filters.page !== base.page || filters.pageSize !== base.pageSize || filters.granularity !== base.granularity) {
    // O esquema do relatório não usa `reportFiltersSchema` (perdeu os campos comuns): erro de programação.
    throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'filtros_sem_campos_comuns', reportKey: report.key });
  }
  const cursor = plainQuery(rawQuery).cursor;
  if (cursor !== undefined) filters = { ...filters, cursor: readCursor(scope, report.key, report.keyset, filters, cursor) };

  return options.executor.run({
    tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds, statementTimeoutMs,
  }, async (snapshot) => {
    const ctx = reportRunContextOf(scope, snapshot, now());
    const expected = { reportKey: report.key, ctx, maxPageSize, ...(options.metricLookup ? { lookup: options.metricLookup } : {}) };
    const current = await report.run(ctx, filters);
    assertReportResult(current, { ...expected, period: base.period });
    if (base.comparison === 'nenhuma') return current;
    const previousPeriodOfBase = comparisonPeriodOf(base.period, base.comparison);
    // O cursor é uma posição na lista do período atual; da comparação só se usam os totais.
    const previous = await report.run(ctx, { ...filters, cursor: undefined, period: previousPeriodOfBase });
    assertReportResult(previous, { ...expected, period: previousPeriodOfBase });
    return withComparison(current, previous, base.comparison);
  });
}

const REPORT_KEY = /^[a-z][a-z0-9_]{2,60}$/u;

/** Confere a lista da biblioteca ao registrar as rotas: chave única e bem formada, módulo do catálogo, título. */
export function assertLibrary(reports: readonly AnyLibraryReport[]): void {
  const seen = new Set<string>();
  for (const report of reports) {
    if (!REPORT_KEY.test(report.key)) throw new Error(`REPORT_LIBRARY_KEY_INVALID: ${report.key}`);
    if (seen.has(report.key)) throw new Error(`REPORT_LIBRARY_DUPLICATE: ${report.key}`);
    seen.add(report.key);
    if (!knownWorkspaceModuleIds.has(report.module)) throw new Error(`REPORT_LIBRARY_MODULE_UNKNOWN: ${report.key}`);
    if (typeof report.title !== 'string' || report.title.trim() === '') throw new Error(`REPORT_LIBRARY_TITLE_MISSING: ${report.key}`);
  }
}
