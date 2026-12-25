import { sql } from 'drizzle-orm';

import { CONSTRUTOR_METRICS } from '../catalog/metrics/construtor.metrics.js';
import { METRIC_CATALOG } from '../catalog/index.js';
import {
  ReportEngineError, assertReportResult, buildReportResult, checkedStatementTimeout, comparisonPeriodOf, metricLookupOf, parsePageRequest, withComparison,
} from '../engine/index.js';
import { BUILDER_EXPORT_MAX_LIMIT, BUILDER_ROW_LIMITS, compileDefinition } from './compile.js';
import { parseReportDefinition } from './definition.schema.js';

import type { DatabaseTransaction } from '../../database/connection/client.js';
import type { ComparisonMode } from '../../../../shared/src/report-compare.js';
import type { Period } from '../../../../shared/src/report-period.js';
import type { MetricLookup, ReportReadExecutor, ReportScope } from '../engine/index.js';
import type { ReconciliationLine, ReportColumn, ReportResult } from '../types.js';
import type { CompiledDefinition } from './compile.js';
import type { Dataset, DatasetMeasure } from './dataset.types.js';

/*
 * F6-D1 (REQ-F6-010, REQ-F6-031, REQ-F6-032, REQ-F6-036; ADR-0009 §2.5, §2.7, §2.10): EXECUÇÃO de uma definição do
 * construtor sobre o motor da B2, sempre com o acesso de QUEM VÊ (`scope`, decisão 3).
 *
 * - Compila ANTES de abrir a transação (acesso ao conjunto → 403; definição → 400; período → 422; página → 400): quem não
 *   pode nunca abre conexão.
 * - UMA transação READ ONLY REPEATABLE READ com `statement_timeout` (`ReportReadExecutor` da B2): a página, os totais do
 *   conjunto (a mesma consulta sem agrupar), a conferência e o período de comparação leem o MESMO retrato, numa conexão.
 * - Totais = a consulta sem dimensões (contagem distinta certa, não a soma das linhas). Conferência: para cada medida de
 *   dinheiro somada, Σ das linhas agrupadas × total do conjunto (diferença em centavos; ≠ 0 é alerta, nunca escondido).
 *   Na tela, acima de 5.000 linhas agrupadas a conferência não é feita e a limitação diz isso. Na exportação (`forExport`) a
 *   contagem e a conferência vão até 50.000 linhas (FIX-REV-C 1B-1): `page.total` é o número real, ou 50.001 = passou do teto.
 * - O envelope é o `ReportResult` da A3, montado por `buildReportResult` e conferido por `assertReportResult` (métrica fora
 *   do catálogo → 500 de contrato, nada na tela). Comparação por `withComparison` (total nulo fica fora).
 * Só lê: nenhuma escrita (pasta vigiada pelo `f6-relatorios-so-leem.test.ts`).
 */

export const BUILDER_REPORT_KEY = 'personalizado';

/** Uma linha do construtor: chave da coluna → texto (dimensão) ou inteiro (medida, dimensão inteira). */
export type BuilderRow = Record<string, string | number | null>;

export interface RunDefinitionOptions {
  executor: ReportReadExecutor;
  now?: () => Date;
  statementTimeoutMs?: number;
  /** Catálogo de métricas (padrão: o real + as do construtor, antes e depois da junção). */
  metricLookup?: MetricLookup;
}

export interface RunDefinitionInput {
  dataset: Dataset;
  /** A definição (guardada ou do pedido): validada de novo pelo compilador. */
  definition: unknown;
  scope: ReportScope;
  /** Consulta da execução: só `page` e `pageSize` (e o `companyId` já conferido na sessão). */
  query?: unknown;
  /** O que a visão salva troca na definição: o período e a comparação. */
  overrides?: { period?: Period; comparison?: ComparisonMode };
  title: string;
  /** Leitura do arquivo exportado: conta e confere até 50.000 linhas agrupadas (na tela, até 5.000). */
  forExport?: boolean;
}

export const DEFAULT_BUILDER_LOOKUP: MetricLookup = metricLookupOf([...METRIC_CATALOG, ...CONSTRUTOR_METRICS]);

const QUERY_KEYS: ReadonlySet<string> = new Set(['page', 'pageSize', 'companyId']);
const TOO_MANY_GROUPS = 'Mais de 5.000 linhas agrupadas: a tela para de contar em 5.001 e não faz a conferência. O total continua sendo o de todas as linhas. '
  + 'Para ter todas, exporte em segundo plano (até 50.000 linhas), ou filtre mais ou agrupe por menos dimensões.';

function pageOfQuery(raw: unknown): { page: number; pageSize: number } {
  const query = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  for (const key of Object.keys(query)) {
    if (!QUERY_KEYS.has(key)) throw new ReportEngineError('REPORT_QUERY_INVALID', { field: key.slice(0, 64) });
  }
  return parsePageRequest({ page: query.page, pageSize: query.pageSize });
}

/** bigint do Postgres (texto ou número) → inteiro seguro; fora disso é erro de programação (nunca um número errado). */
function safeInteger(value: unknown, column: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint' && value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(value);
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) {
    const big = BigInt(value);
    if (big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= BigInt(Number.MIN_SAFE_INTEGER)) return Number(big);
  }
  throw new ReportEngineError('REPORT_ENGINE_CONTRACT', { reason: 'inteiro_fora_da_faixa', column });
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? rows as Array<Record<string, unknown>> : [];
}

function rowOf(record: Record<string, unknown>, columns: readonly ReportColumn[]): BuilderRow {
  const row: BuilderRow = {};
  for (const column of columns) {
    const value = record[column.key];
    if (column.kind === 'texto' || column.kind === 'data' || column.kind === 'mes') row[column.key] = value === null || value === undefined ? null : String(value);
    else row[column.key] = value === null || value === undefined ? null : safeInteger(value, column.key);
  }
  return row;
}

function totalsOf(record: Record<string, unknown> | undefined, measures: readonly DatasetMeasure[]): Record<string, number | null> {
  const totals: Record<string, number | null> = {};
  for (const measure of measures) totals[measure.key] = record ? safeInteger(record[measure.key] ?? 0, measure.key) : 0;
  return totals;
}

/** Medidas de dinheiro somadas: as que a conferência confere (contagem distinta não se soma por linha). */
const moneySums = (measures: readonly DatasetMeasure[]) => measures.filter((measure) => measure.kind === 'centavos' && measure.aggregate.fn === 'sum');

/**
 * FIX-REV-C 1B-1: as linhas de uma definição a partir de `offset`, numa leitura só, na transação já aberta (`tx`). É o resto
 * das linhas da exportação: a primeira página, os totais e a conferência já vieram do `runDefinition` no mesmo retrato.
 */
export async function readDefinitionRows(input: Pick<RunDefinitionInput, 'dataset' | 'definition' | 'scope'> & { period: Period; offset: number; limit: number }, tx: DatabaseTransaction): Promise<BuilderRow[]> {
  const compiled = compileDefinition(input.dataset, input.definition, input.scope, { period: input.period, limit: input.limit, offset: input.offset, forExport: true });
  return rowsOf(await tx.execute(compiled.sql)).map((record) => rowOf(record, compiled.columns));
}

export async function runDefinition(input: RunDefinitionInput, options: RunDefinitionOptions): Promise<ReportResult<BuilderRow>> {
  const lookup = options.metricLookup ?? DEFAULT_BUILDER_LOOKUP;
  const now = options.now ?? (() => new Date());
  const statementTimeoutMs = checkedStatementTimeout(options.statementTimeoutMs);
  const { dataset, scope } = input;

  // 1) Compilar tudo ANTES da transação (403/400/422 sem abrir conexão).
  const { page, pageSize } = pageOfQuery(input.query);
  const pageCompiled = compileDefinition(dataset, input.definition, scope, {
    ...(input.overrides?.period ? { period: input.overrides.period } : {}), limit: pageSize, offset: (page - 1) * pageSize,
  });
  const parsed = parseReportDefinition(input.definition);
  const period = pageCompiled.period;
  const comparison = input.overrides?.comparison ?? parsed.comparison;
  const totalsDefinition = { ...parsed, dimensions: [], sort: [] };
  const totalsCompiled = compileDefinition(dataset, totalsDefinition, scope, { period, limit: 1 });
  const grouped = parsed.dimensions.length > 0;
  const groupLimit = input.forExport === true ? BUILDER_EXPORT_MAX_LIMIT : BUILDER_ROW_LIMITS.maxLimit;
  const groupsCompiled: CompiledDefinition | null = grouped
    ? compileDefinition(dataset, parsed, scope, { period, limit: groupLimit, offset: 0, ...(input.forExport === true ? { forExport: true } : {}) })
    : null;
  const previousPeriod = comparison === 'nenhuma' ? null : comparisonPeriodOf(period, comparison);
  const previousCompiled = previousPeriod ? compileDefinition(dataset, totalsDefinition, scope, { period: previousPeriod, limit: 1 }) : null;

  const blindCondition = dataset.blindCount?.(scope) ?? null;

  const measures = parsed.measures.map((key) => dataset.measures.find((measure) => measure.key === key)!);
  const sums = moneySums(measures);

  return options.executor.run({ tenantId: scope.tenantId, companyId: scope.companyId, businessUnitIds: scope.businessUnitIds, statementTimeoutMs },
    async ({ tx, dataAsOf }) => {
      const ctx = { timeZone: scope.timeZone, generatedAt: now().toISOString(), dataAsOf: dataAsOf.toISOString() };
      // F6-H2: na tela as linhas agrupadas (até 5.001) são lidas uma vez e servem à página e à conferência. A exportação não: ela pode
      // ser recusada pelo tamanho, e a recusa nunca lê as linhas todas. Página além do teto tem leitura própria.
      const groups = groupsCompiled && input.forExport !== true
        ? rowsOf(await tx.execute(groupsCompiled.sql)).map((record) => rowOf(record, groupsCompiled.columns)) : null;
      const from = (page - 1) * pageSize;
      const rows = groups && (groups.length < groupLimit || from + pageSize <= groupLimit)
        ? groups.slice(from, from + pageSize)
        : rowsOf(await tx.execute(pageCompiled.sql)).map((record) => rowOf(record, pageCompiled.columns));
      const totals = totalsOf(rowsOf(await tx.execute(totalsCompiled.sql))[0], measures);

      // Conferência: Σ das linhas agrupadas × total do conjunto (mesmo retrato).
      let groupCount = 1;
      const groupSums = new Map<string, number>();
      if (groups) {
        groupCount = groups.length;
        for (const measure of sums) {
          groupSums.set(measure.key, safeInteger(groups.reduce((sum, row) => sum + BigInt(row[measure.key] ?? 0), 0n), measure.key));
        }
      } else if (groupsCompiled) {
        const columns = [sql`pg_catalog.count(*)::bigint AS ${sql.identifier('linhas')}`,
          ...sums.map((measure) => sql`COALESCE(SUM(q.${sql.identifier(measure.key)}), 0)::bigint AS ${sql.identifier(measure.key)}`)];
        const summary = rowsOf(await tx.execute(sql`SELECT ${sql.join(columns, sql`, `)} FROM (${groupsCompiled.sql}) AS q`))[0] ?? {};
        groupCount = safeInteger(summary.linhas ?? 0, 'linhas');
        for (const measure of sums) groupSums.set(measure.key, safeInteger(summary[measure.key] ?? 0, measure.key));
      } else {
        const single = rows[0] ?? {};
        for (const measure of sums) {
          const value = single[measure.key];
          groupSums.set(measure.key, typeof value === 'number' ? value : 0);
        }
      }
      const tooMany = groupCount > groupLimit - 1;
      const reconciliation: ReconciliationLine[] = tooMany ? [] : sums.map((measure) => {
        const reportCents = groupSums.get(measure.key) ?? 0;
        const sourceCents = totals[measure.key] ?? 0;
        return {
          label: `Soma das linhas × total do conjunto (${measure.label})`,
          reportCents,
          sourceCents,
          differenceCents: reportCents - sourceCents,
          source: `Mesma consulta do conjunto "${dataset.label}" sem agrupar, no período e com o acesso de quem vê`,
        };
      });

      // Contagem cega (R-F6-86): mesmo retrato das linhas; o sinal não depende do filtro nem do período.
      const blindCount = blindCondition !== null && rowsOf(await tx.execute(sql`SELECT ${blindCondition} AS ativa`))[0]?.ativa === true;
      const base = {
        reportKey: BUILDER_REPORT_KEY,
        title: input.title,
        columns: pageCompiled.columns,
        metrics: pageCompiled.metrics,
        partial: pageCompiled.partial || blindCount,
        blindCount,
        restricted: [],
      };
      const result = buildReportResult(ctx, {
        ...base, period, rows, page: { page, pageSize, total: grouped ? groupCount : 1 }, totals, reconciliation,
        limitations: [...pageCompiled.limitations, ...(tooMany ? [TOO_MANY_GROUPS] : [])],
      }, lookup);
      assertReportResult(result, { reportKey: BUILDER_REPORT_KEY, period, ctx, maxPageSize: pageSize, lookup });
      if (!previousCompiled || !previousPeriod || comparison === 'nenhuma') return result;

      const previousTotals = totalsOf(rowsOf(await tx.execute(previousCompiled.sql))[0], measures);
      const previous = buildReportResult(ctx, { ...base, period: previousPeriod, rows: [], page: null, totals: previousTotals, reconciliation: [] }, lookup);
      return withComparison(result, previous, comparison);
    });
}
