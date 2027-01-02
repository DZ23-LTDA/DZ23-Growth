/**
 * F6-F1 — leitura dos relatórios no SERVIDOR (`/api/reports/*`). Aqui só HTTP e conferência de formato: período, totais, variação,
 * conferência e linhas chegam prontos (centavos e pontos-base inteiros). Resposta fora do contrato vira erro com "Tentar de
 * novo", nunca um zero inventado. Nada é somado nem recalculado no navegador (`sem-calculo-relatorios.test.ts`).
 */
import type { Comparison, ComparisonMode } from "../../../backend/shared/src/report-compare";
import type { MetricBasis, MetricDefinition } from "../../../backend/shared/src/report-metric.types";
import type { Period, PeriodPreset } from "../../../backend/shared/src/report-period";
import { api } from "@/lib/api";
import { ApiError } from "@/lib/http/ApiError";

export type { Comparison, ComparisonMode, MetricBasis, MetricDefinition, Period, PeriodPreset };

/* ------------------------------------------------------------------------------------------------
 * Formato das respostas (o mesmo envelope do servidor: `backend/api/src/reports/types.ts`)
 * ---------------------------------------------------------------------------------------------- */

export type ColumnKind = "texto" | "centavos" | "milesimos" | "inteiro" | "pontos_base" | "data" | "mes" | "dias";
export const COLUMN_KINDS: readonly ColumnKind[] = ["texto", "centavos", "milesimos", "inteiro", "pontos_base", "data", "mes", "dias"];

export interface ReportColumn { key: string; label: string; kind: ColumnKind; metricKey?: string }
/** `unit` diz como ler os três números (contagem, percentual); ausente = centavos. */
export type ReconciliationUnit = "centavos" | "quantidade" | "pontos_base";
export interface ReconciliationLine { label: string; reportCents: number; sourceCents: number; differenceCents: number; source: string; unit?: ReconciliationUnit }
export type ReportRow = Record<string, unknown>;

export interface ReportResult {
  reportKey: string;
  title: string;
  period: Period;
  comparison: { mode: ComparisonMode; period: Period | null };
  columns: ReportColumn[];
  rows: ReportRow[];
  /** `nextCursor`: continuação da lista pela última linha; `null` = acabou; ausente = o relatório só pagina por número. */
  page: { page: number; pageSize: number; total: number; nextCursor?: string | null } | null;
  totals: Record<string, number | null>;
  totalsComparison: Record<string, Comparison> | null;
  reconciliation: ReconciliationLine[];
  metrics: string[];
  metricBases: Record<string, MetricBasis>;
  partial: boolean;
  restricted: string[];
  /** Contagem cega em alguma linha do relatório inteiro, não só desta página. Ausente = nenhuma. */
  blindCount?: boolean;
  limitations: string[];
  /** Avisos do período pedido, mostrados antes dos números. Ausente = nenhum. */
  notices?: string[];
  generatedAt: string;
  dataAsOf: string;
  timeZone: string;
}

export interface ReportLibraryItem { key: string; title: string; module: string }

export type OperationalBlockKey = "clientes" | "crm" | "tarefas" | "produtos" | "conversas" | "financeiro" | "caixa";

export interface OperationalSummaryBlocks {
  clientes?: { totalCount: number; newCount: number } | null;
  crm?: { openCount: number; wonCount: number; lostCount: number; conversionBp: number | null; openValueCents: number } | null;
  tarefas?: { totalCount: number; openCount: number; doneCount: number; overdueCount: number; highPriorityCount: number } | null;
  produtos?: { totalCount: number; activeCount: number; productsCount: number; servicesCount: number } | null;
  conversas?: { totalCount: number; pendingCount: number; overdueCount: number; resolvedCount: number } | null;
  financeiro?: { receivedCents: number; openCents: number; overdueCents: number; periodTitlesCount: number } | null;
  caixa?: { salesCents: number; salesCount: number } | null;
}

/** Períodos do resumo: os dos relatórios e os corridos que a tela antiga tinha (só a rota do resumo os aceita). */
export type SummaryPreset = PeriodPreset | "ultimos_90_dias" | "ultimo_ano" | "todo_o_periodo";

export interface OperationalSummary {
  period: Period;
  /** O período é "todo o período": do primeiro registro até hoje. */
  allTime: boolean;
  timeZone: string;
  today: string;
  /** Bloco ausente = módulo desligado; `null` = sem acesso à fonte (o nome vem em `restricted`). */
  blocks: OperationalSummaryBlocks;
  restricted: OperationalBlockKey[];
  partial: boolean;
  metrics: string[];
  metricBases: Record<string, MetricBasis>;
  limitations: string[];
  generatedAt: string;
  dataAsOf: string;
}

/** Consulta de um relatório da biblioteca (os filtros próprios de cada relatório vão em `filters`). */
export interface ReportQuery {
  preset: PeriodPreset;
  /** AAAA-MM-DD; só vale no `personalizado`. */
  from: string;
  to: string;
  comparison: ComparisonMode;
  page: number;
  pageSize: number;
  /** Continuação devolvida pelo servidor na página anterior (`nextCursor`); com ela, `page` é só o número mostrado. */
  cursor?: string | undefined;
  filters: Record<string, string>;
}

/* ------------------------------------------------------------------------------------------------
 * Formatos de exportação (a lista que a tela desenha): os que o servidor aceita. Uma linha nesta lista e o botão aparece.
 * ---------------------------------------------------------------------------------------------- */

export type ExportFormat = "csv" | "xlsx" | "pdf";
export interface ExportFormatOption { format: ExportFormat; label: string }
export const EXPORT_FORMATS: readonly ExportFormatOption[] = [
  { format: "csv", label: "Exportar CSV" },
  { format: "xlsx", label: "Exportar Excel (XLSX)" },
  { format: "pdf", label: "Exportar PDF" },
];

/* ------------------------------------------------------------------------------------------------
 * Conferência de formato
 * ---------------------------------------------------------------------------------------------- */

const QUIET = { skipGlobalErrorHandler: true } as const;

function unwrap(raw: unknown): unknown {
  if (raw && typeof raw === "object" && "success" in raw && "data" in raw) return (raw as { data: unknown }).data;
  return raw;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isPeriod = (value: unknown): value is Period => isRecord(value) && isText(value.from) && isText(value.to);

const parseError = (what: string): ApiError => new ApiError({ code: "parse", message: `Resposta inválida do servidor: ${what}. Tente de novo em instantes.` });

/** Confere os campos que a tela usa. Não soma nem recalcula nada. */
export function isReportResult(value: unknown): value is ReportResult {
  if (!isRecord(value)) return false;
  return isText(value.reportKey) && isText(value.title) && isPeriod(value.period)
    && isRecord(value.comparison) && isText(value.comparison.mode)
    && Array.isArray(value.columns) && value.columns.every((column) => isRecord(column) && isText(column.key) && isText(column.label) && isText(column.kind))
    && Array.isArray(value.rows) && value.rows.every(isRecord)
    && (value.page === null || (isRecord(value.page) && typeof value.page.page === "number" && typeof value.page.pageSize === "number" && typeof value.page.total === "number"
      && (value.page.nextCursor === undefined || value.page.nextCursor === null || isText(value.page.nextCursor))))
    && isRecord(value.totals)
    && (value.totalsComparison === null || isRecord(value.totalsComparison))
    && Array.isArray(value.reconciliation) && value.reconciliation.every((line) => isRecord(line) && isText(line.label) && typeof line.differenceCents === "number")
    && Array.isArray(value.metrics) && isRecord(value.metricBases)
    && typeof value.partial === "boolean" && Array.isArray(value.restricted) && Array.isArray(value.limitations)
    && (value.notices === undefined || (Array.isArray(value.notices) && value.notices.every(isText)))
    && isText(value.generatedAt) && isText(value.dataAsOf) && isText(value.timeZone);
}

function isOperationalSummary(value: unknown): value is OperationalSummary {
  return isRecord(value) && isPeriod(value.period) && isRecord(value.blocks) && Array.isArray(value.restricted) && typeof value.partial === "boolean"
    && Array.isArray(value.metrics) && Array.isArray(value.limitations) && isText(value.generatedAt) && isText(value.dataAsOf) && isText(value.timeZone);
}

/* ------------------------------------------------------------------------------------------------
 * Consulta
 * ---------------------------------------------------------------------------------------------- */

/** Período e filtros da tela como o servidor lê (datas só no personalizado; filtro vazio não vai). Sem página, cursor nem comparação. */
function periodAndFilters(query: ReportQuery): Record<string, string> {
  return {
    preset: query.preset,
    ...(query.preset === "personalizado" ? { from: query.from, to: query.to } : {}),
    ...Object.fromEntries(Object.entries(query.filters).filter(([, value]) => value !== "")),
  };
}

export function reportQueryParams(query: ReportQuery): Record<string, string> {
  return { ...periodAndFilters(query), comparison: query.comparison, page: String(query.page), pageSize: String(query.pageSize), ...(query.cursor === undefined ? {} : { cursor: query.cursor }) };
}

function isArrayOf<T>(value: unknown, guard: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(guard);
}

const isLibraryItem = (item: unknown): item is ReportLibraryItem => isRecord(item) && isText(item.key) && isText(item.title) && isText(item.module);

function isMetricDefinition(item: unknown): item is MetricDefinition {
  return isRecord(item) && isText(item.key) && isText(item.label) && isText(item.unit) && isText(item.basis) && isText(item.formula) && isText(item.refresh)
    && isRecord(item.origin) && Array.isArray(item.origin.tables) && Array.isArray(item.origin.columns)
    && Array.isArray(item.limitations) && typeof item.estimate === "boolean";
}

export async function listReportLibrary(): Promise<ReportLibraryItem[]> {
  const data = unwrap(await api.get("/api/reports/library", QUIET));
  const items = isRecord(data) ? data.items : null;
  if (!isArrayOf(items, isLibraryItem)) throw parseError("biblioteca de relatórios");
  return items;
}

export async function runLibraryReport(key: string, query: ReportQuery): Promise<ReportResult> {
  const data = unwrap(await api.get(`/api/reports/library/${encodeURIComponent(key)}`, { query: reportQueryParams(query), ...QUIET }));
  const report = isRecord(data) ? data.report : null;
  if (!isReportResult(report)) throw parseError("relatório");
  return report;
}

export async function listMetricCatalog(): Promise<MetricDefinition[]> {
  const data = unwrap(await api.get("/api/reports/metrics", QUIET));
  const items = isRecord(data) ? data.items : null;
  if (!isArrayOf(items, isMetricDefinition)) throw parseError("catálogo de métricas");
  return items;
}

export async function getMetricDefinition(key: string): Promise<MetricDefinition> {
  const data = unwrap(await api.get(`/api/reports/metrics/${encodeURIComponent(key)}`, QUIET));
  const metric = isRecord(data) ? data.metric : null;
  if (!isMetricDefinition(metric)) throw parseError("métrica");
  return metric;
}

export async function getOperationalSummary(query: { preset: SummaryPreset; from?: string; to?: string }): Promise<OperationalSummary> {
  const params: Record<string, string> = { preset: query.preset, ...(query.preset === "personalizado" && query.from && query.to ? { from: query.from, to: query.to } : {}) };
  const data = unwrap(await api.get("/api/reports/indicators/operational-summary", { query: params, ...QUIET }));
  const summary = isRecord(data) ? data.summary : null;
  if (!isOperationalSummary(summary)) throw parseError("resumo dos relatórios");
  return summary;
}

/** Exportação na hora pelo servidor (CSV com BOM e `;`, XLSX): o navegador só salva o arquivo. Período e filtros = os da tela. */
export async function exportLibraryReport(key: string, format: ExportFormat, query: ReportQuery): Promise<Blob> {
  return api.get<Blob>(`/api/reports/library/${encodeURIComponent(key)}/export`, {
    query: { format, ...periodAndFilters(query) }, responseType: "blob", ...QUIET,
  });
}

export function exportFileName(key: string, format: ExportFormat, period: Period): string {
  return `${key}-${period.from}-a-${period.to}.${format}`;
}
