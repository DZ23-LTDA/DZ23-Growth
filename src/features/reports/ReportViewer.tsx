import { ArrowLeft, ChevronLeft, ChevronRight, Save } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/http/ApiError";
import { cn } from "@/lib/utils";

import type { ColumnKind, ComparisonMode, MetricDefinition, ReportQuery, ReportResult, ReportRow } from "./api";
import { ComparisonBadge } from "./ComparisonBadge";
import { ExportButton } from "./ExportButton";
import { formatCell, formatCents, formatDateBR, formatInstant, formatInteger, formatBp } from "./format";
import { useMetricCatalog, useReportResult } from "./hooks";
import { MetricInfoButton, MetricInfoPanel } from "./MetricInfoPanel";
import { PeriodPicker, WHOLE_MONTH_PRESETS, isPeriodValid, type PeriodValue } from "./PeriodPicker";
import { ReconciliationNotice } from "./ReconciliationNotice";
import { ReportFilters, defaultFiltersFor, requiresWholeMonths } from "./ReportFilters";

const PAGE_SIZE = 50;
const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const COMPARISON_OPTIONS: ReadonlyArray<readonly [ComparisonMode, string]> = [
  ["nenhuma", "Nenhuma"], ["periodo_anterior", "Período anterior"], ["ano_anterior", "Mesmo período do ano anterior"],
];

const NUMERIC_KINDS: readonly ColumnKind[] = ["centavos", "milesimos", "inteiro", "pontos_base", "dias"];
const UNIT_TO_KIND: Readonly<Record<MetricDefinition["unit"], ColumnKind>> = { centavos: "centavos", milesimos: "milesimos", contagem: "inteiro", pontos_base: "pontos_base", dias: "dias" };

/** Contagem cega (T-O12-03): o servidor manda `quantidade: null` e `contagemCega: true`; a célula diz o motivo, nunca traço, vazio ou zero. */
export const BLIND_COUNT_TEXT = "Oculto (contagem cega)";
function isBlindQuantity(row: ReportRow, columnKey: string): boolean {
  return columnKey === "quantidade" && row.contagemCega === true && row.quantidade === null;
}

/** O que a tela passa para o botão "Salvar visão" (a tela das visões salvas, F2, liga isto). */
export interface SaveViewRequest { reportKey: string; query: ReportQuery }

/** Diferença do comparativo já escrita, pelo tipo do total ("+R$ 220,00", "+3"); só o que tem leitura clara. */
function deltaTextOf(kind: ColumnKind, delta: number): string | undefined {
  const sign = delta > 0 ? "+" : "";
  if (kind === "centavos") return `${sign}${formatCents(delta)}`;
  if (kind === "inteiro") return `${sign}${formatInteger(delta)}`;
  if (kind === "pontos_base") return `${sign}${formatBp(delta)}`;
  return undefined;
}

function loadErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.httpStatus !== undefined && [400, 404, 422, 503].includes(error.httpStatus) && error.message) return error.message;
  if (error instanceof ApiError && error.code === "network") return "Confira a internet e tente de novo.";
  return "Não foi possível carregar o relatório agora. Tente de novo em instantes.";
}

function TotalCard({ label, children, comparison, info }: { label: string; children: ReactNode; comparison: ReactNode; info: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="min-w-0 space-y-1 rounded-lg border bg-muted/30 p-3">
      <div className="flex items-start justify-between gap-2">
        <p id={id} className="text-xs font-medium text-muted-foreground">{label}</p>
        {info}
      </div>
      <p className="text-lg font-semibold tabular-nums text-foreground">{children}</p>
      {comparison}
    </div>
  );
}

function ReportBody({ result, catalog, loading, page, onPage, onInfo }: {
  result: ReportResult; catalog: Map<string, MetricDefinition>; loading: boolean; page: number; onPage: (page: number) => void; onInfo: (key: string) => void;
}) {
  const columnByKey = new Map(result.columns.map((column) => [column.key, column] as const));
  const totalEntries = Object.entries(result.totals);
  const columnLabel = (key: string) => columnByKey.get(key)?.label ?? catalog.get(key)?.label ?? key;
  const kindOfTotal = (key: string): ColumnKind => {
    const column = columnByKey.get(key);
    if (column) return column.kind;
    const metric = catalog.get(key);
    return metric ? UNIT_TO_KIND[metric.unit] : "inteiro";
  };
  const metricKeyOf = (key: string): string | null => columnByKey.get(key)?.metricKey ?? (result.metrics.includes(key) ? key : null);
  const estimated = result.metrics.some((key) => catalog.get(key)?.estimate === true);

  const columns: DataTableColumn<{ id: string; row: ReportRow }>[] = result.columns.map((column) => ({
    id: column.key,
    header: column.label,
    cell: ({ row }) => (isBlindQuantity(row, column.key) ? BLIND_COUNT_TEXT : formatCell(row[column.key], column.kind)),
    ...(NUMERIC_KINDS.includes(column.kind) ? { className: "text-right tabular-nums" } : {}),
  }));
  const rows = result.rows.map((row, index) => ({ id: `${page}-${index}`, row }));
  const paging = result.page;
  const pages = paging ? Math.max(1, Math.ceil(paging.total / paging.pageSize)) : 1;

  return (
    <div aria-busy={loading} className={cn("space-y-4 transition-opacity", loading && "opacity-70")}>
      {estimated ? <p className="inline-flex rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-foreground">Estimativa</p> : null}
      {result.partial ? (
        <div role="status" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-foreground">Parte dos dados não aparece pelo seu acesso.</p>
          <p className="text-muted-foreground">O relatório soma só o que o seu perfil pode ver. Para ver tudo, peça acesso a quem administra a empresa.</p>
        </div>
      ) : null}

      {totalEntries.length > 0 ? (
        <div data-testid="relatorio-totais" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {totalEntries.map(([key, value]) => {
            const kind = kindOfTotal(key);
            const comparison = value === null ? undefined : result.totalsComparison?.[key];
            const metricKey = metricKeyOf(key);
            const label = columnLabel(key);
            const text = value === null ? (result.restricted.includes(key) ? "Restrito ao seu perfil" : "sem base") : formatCell(value, kind);
            return (
              <TotalCard
                key={key}
                label={label}
                info={metricKey ? <MetricInfoButton metricKey={metricKey} label={label} onOpen={onInfo} /> : null}
                comparison={comparison ? <ComparisonBadge percentBp={comparison.percentBp} deltaText={deltaTextOf(kind, comparison.deltaCents)} /> : null}
              >
                {text}
              </TotalCard>
            );
          })}
        </div>
      ) : null}

      <ReconciliationNotice lines={result.reconciliation} />

      <DataTable
        label={result.title}
        columns={columns}
        rows={rows}
        getRowId={(entry) => entry.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma linha neste período" description="Mude o período ou os filtros. O relatório só mostra o que existe nos dias escolhidos." />}
      />

      {paging ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-muted-foreground">{formatInteger(paging.total)} {paging.total === 1 ? "linha" : "linhas"}</p>
          {pages > 1 ? (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" className="h-11" aria-label="Página anterior" disabled={paging.page <= 1} onClick={() => onPage(paging.page - 1)}><ChevronLeft aria-hidden="true" className="h-4 w-4" /></Button>
              <span className="text-sm tabular-nums">Página {paging.page} de {pages}</span>
              <Button type="button" variant="outline" className="h-11" aria-label="Próxima página" disabled={paging.page >= pages} onClick={() => onPage(paging.page + 1)}><ChevronRight aria-hidden="true" className="h-4 w-4" /></Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <p data-testid="relatorio-meta" className="text-xs text-muted-foreground">
        Período {formatDateBR(result.period.from)} a {formatDateBR(result.period.to)}
        {result.comparison.period ? ` · comparado com ${formatDateBR(result.comparison.period.from)} a ${formatDateBR(result.comparison.period.to)}` : ""}
        {` · fuso ${result.timeZone} · Atualizado em ${formatInstant(result.generatedAt, result.timeZone)} · dados até ${formatInstant(result.dataAsOf, result.timeZone)}`}
      </p>

      {result.limitations.length > 0 ? (
        <details className="rounded-lg border p-3 text-sm">
          <summary className="cursor-pointer font-medium text-foreground">Limitações deste relatório</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
            {result.limitations.map((limitation) => <li key={limitation}>{limitation}</li>)}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/**
 * Visualizador genérico de um relatório da biblioteca (REQ-F6-001, 012, 023, 024): filtros do relatório, período (presets e
 * personalizado), comparação, totais com variação, tabela paginada pelo servidor, aviso de dados parciais pelo acesso, conferência
 * com a fonte, "atualizado em", limitações, "Sobre esta métrica" em todo número e exportação pelo servidor. Nada é calculado aqui.
 */
export function ReportViewer({ reportKey, onBack, onSaveView }: { reportKey: string; onBack: () => void; onSaveView?: (request: SaveViewRequest) => void }) {
  const headingId = useId();
  const comparisonId = useId();
  const [filters, setFilters] = useState<Record<string, string>>(() => defaultFiltersFor(reportKey));
  // R-F6-13: DRE e fluxo mensal só aceitam meses inteiros, então abrem no mês anterior (nunca "mês atual até hoje").
  const [period, setPeriod] = useState<PeriodValue>(() => ({ preset: requiresWholeMonths(reportKey, defaultFiltersFor(reportKey)) ? "mes_anterior" : "mes_atual", from: "", to: "" }));
  const [comparison, setComparison] = useState<ComparisonMode>("nenhuma");
  const [page, setPage] = useState(1);
  const [infoKey, setInfoKey] = useState<string | null>(null);

  const wholeMonths = requiresWholeMonths(reportKey, filters);
  const valid = isPeriodValid(period);
  const reportQuery = useMemo<ReportQuery>(() => ({ preset: period.preset, from: period.from, to: period.to, comparison, page, pageSize: PAGE_SIZE, filters }), [period, comparison, page, filters]);
  const result = useReportResult(reportKey, reportQuery, valid);
  const catalogQuery = useMetricCatalog();
  const catalog = useMemo(() => new Map((catalogQuery.data ?? []).map((metric) => [metric.key, metric] as const)), [catalogQuery.data]);

  const changeFilter = (name: string, value: string) => {
    const next = { ...filters, [name]: value };
    setFilters(next);
    setPage(1);
    if (requiresWholeMonths(reportKey, next) && !WHOLE_MONTH_PRESETS.includes(period.preset)) setPeriod({ preset: "mes_anterior", from: "", to: "" });
  };
  const changePeriod = (value: PeriodValue) => { setPeriod(value); setPage(1); };

  const showingPrevious = result.isPlaceholderData;
  const exportReady = valid && result.data !== undefined && !showingPrevious;

  let body: ReactNode;
  if (!valid) {
    body = <p className="text-sm text-muted-foreground">Escolha as duas datas do período para ver o relatório.</p>;
  } else if (result.isError && !result.data) {
    const status = result.error instanceof ApiError ? result.error.httpStatus : undefined;
    if (status === 403) {
      body = <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso a este relatório" description={result.error instanceof ApiError ? result.error.message : undefined} />;
    } else if (status === 404) {
      body = <ScreenState kind="empty" headingLevel="h2" title="Relatório indisponível" description="Ele não está disponível para o seu perfil ou o módulo dele está desligado. Volte à biblioteca e escolha outro." />;
    } else if (status === 400 || status === 422) {
      body = <p role="alert" className="rounded-lg border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{loadErrorMessage(result.error)}</p>;
    } else {
      body = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o relatório" description={loadErrorMessage(result.error)} action={{ label: "Tentar de novo", onClick: () => void result.refetch() }} />;
    }
  } else if (!result.data) {
    body = <ScreenState kind="loading" title="Carregando o relatório…" />;
  } else {
    body = <ReportBody result={result.data} catalog={catalog} loading={showingPrevious || result.isFetching} page={page} onPage={setPage} onInfo={setInfoKey} />;
  }

  return (
    <section aria-labelledby={headingId} className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-2">
          <Button type="button" variant="ghost" size="sm" className="-ml-2 h-11" onClick={onBack}><ArrowLeft aria-hidden="true" className="mr-1 h-4 w-4" />Voltar à biblioteca</Button>
          <h2 id={headingId} className="text-lg font-semibold text-foreground">{result.data?.title ?? "Relatório"}</h2>
        </div>
        <div className="flex flex-col gap-2 sm:items-end">
          <div className="flex flex-col gap-2 sm:flex-row">
            <ExportButton reportKey={reportKey} query={reportQuery} period={result.data?.period ?? null} disabled={!exportReady} />
            {onSaveView !== undefined ? (
              <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" disabled={result.data === undefined} onClick={() => onSaveView({ reportKey, query: reportQuery })}>
                <Save aria-hidden="true" className="mr-2 h-4 w-4" />Salvar visão
              </Button>
            ) : null}
          </div>
        </div>
      </div>

      <div data-testid="relatorio-filtros" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div className="sm:col-span-2 lg:col-span-4"><PeriodPicker value={period} onChange={changePeriod} wholeMonths={wholeMonths} /></div>
        <div className="space-y-1">
          <Label htmlFor={comparisonId} className="text-xs text-muted-foreground">Comparar com</Label>
          <select id={comparisonId} value={comparison} className={SELECT_CLASS} onChange={(event) => { setComparison(event.target.value as ComparisonMode); setPage(1); }}>
            {COMPARISON_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <ReportFilters reportKey={reportKey} values={filters} onChange={changeFilter} />
      </div>

      {body}
      <MetricInfoPanel metricKey={infoKey} open={infoKey !== null} onOpenChange={(open) => { if (!open) setInfoKey(null); }} />
    </section>
  );
}
