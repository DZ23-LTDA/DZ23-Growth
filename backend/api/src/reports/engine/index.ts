/*
 * F6-B2: motor dos relatórios — escopo de acesso, leitura segura (READ ONLY REPEATABLE READ com tempo-limite, uma
 * conexão), paginação estável, envelope conferido e comparação de períodos. Ver ADR-0009 §2.4–§2.6 e §2.10.
 */
export { keysetAfter, keysetColumn, keysetKinds, keysetOrderBy, keysetPage, nextCursorOf } from './cursor.js';
export type { KeysetKey, KeysetRow } from './cursor.js';
export {
  DEFAULT_REPORT_PAGE_SIZE, MAX_REPORT_PAGE_SIZE, pageOf, pageWindow, parsePageRequest, sortRowsStable, stableOrderBy,
} from './pagination.js';
export type { PageRequest, SortDirection, SortKey } from './pagination.js';
export {
  DEFAULT_STATEMENT_TIMEOUT_MS, MAX_STATEMENT_TIMEOUT_MS, checkedStatementTimeout, isStatementTimeout, normalizedUnitIds,
  postgresReportReadExecutor, sqlStateOf,
} from './read-transaction.js';
export type { ReadOnlyTx, ReportReadExecutor, ReportReadInput, ReportReadSnapshot } from './read-transaction.js';
export { companyModuleGate } from './module-gate.js';
export { ReportEngineError, assertReportResult, buildReportResult, metricLookupOf, withComparison } from './report-envelope.js';
export type { MetricLookup, ReportEngineErrorCode, ReportResultInput } from './report-envelope.js';
export { assertLibrary, comparisonPeriodOf, reportFiltersSchema, resolveBaseFilters, runReport } from './report-runner.js';
export type { AnyLibraryReport, ReportBaseFilters, RunReportOptions } from './report-runner.js';
export { buildReportScope, postgresCompanyTimeZone, reportOwnOnly, reportRunContextOf, reportScopeOf, reportSessionOf } from './report-scope.js';
export type { ReportScope, ReportScopeDependencies, ReportScopeInput, ReportSession } from './report-scope.js';
