import { ArrowLeft, Save } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/http/ApiError";

import type { ComparisonMode, ReportQuery } from "./api";
import { ExportButton } from "./ExportButton";
import { ListChangedNotice } from "./ListChangedNotice";
import { useForgetReads, useMetricCatalog, useReportResult, useReportsCompanyId } from "./hooks";
import { reportsKeys } from "./keys";
import { PeriodPicker, WHOLE_MONTH_PRESETS, isPeriodValid, type PeriodValue } from "./PeriodPicker";
import { ReportFilters, defaultFiltersFor, requiresWholeMonths } from "./ReportFilters";
import { ReportResultBody } from "./ReportResultBody";
import { isStaleCursor, useListTrail } from "./useListTrail";

export { BLIND_COUNT_TEXT } from "./ReportResultBody";

const PAGE_SIZE = 50;
const SELECT_CLASS = "flex h-11 w-full rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const COMPARISON_OPTIONS: ReadonlyArray<readonly [ComparisonMode, string]> = [
  ["nenhuma", "Nenhuma"], ["periodo_anterior", "Período anterior"], ["ano_anterior", "Mesmo período do ano anterior"],
];

/** O que a tela passa para o botão "Salvar visão" (a tela das visões salvas, F2, liga isto). */
export interface SaveViewRequest { reportKey: string; query: ReportQuery }

function loadErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.httpStatus !== undefined && [400, 404, 422, 503].includes(error.httpStatus) && error.message) return error.message;
  if (error instanceof ApiError && error.code === "network") return "Confira a internet e tente de novo.";
  return "Não foi possível carregar o relatório agora. Tente de novo em instantes.";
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
  const { page, cursor, toFirstPage, goTo, listChanged } = useListTrail();

  const wholeMonths = requiresWholeMonths(reportKey, filters);
  const valid = isPeriodValid(period);
  const reportQuery = useMemo<ReportQuery>(() => ({ preset: period.preset, from: period.from, to: period.to, comparison, page, pageSize: PAGE_SIZE, filters }), [period, comparison, page, filters]);
  // O cursor é só desta leitura: não vai para a exportação nem para a visão salva, que são da lista inteira.
  const listQuery = useMemo<ReportQuery>(() => (cursor === undefined ? reportQuery : { ...reportQuery, cursor }), [reportQuery, cursor]);
  const result = useReportResult(reportKey, listQuery, valid);
  const companyId = useReportsCompanyId();
  const forgetReads = useForgetReads();
  const restartList = () => { forgetReads(reportsKeys.results(companyId, reportKey)); toFirstPage(); };
  const catalogQuery = useMetricCatalog();
  const catalog = useMemo(() => new Map((catalogQuery.data ?? []).map((metric) => [metric.key, metric] as const)), [catalogQuery.data]);

  const changeFilter = (name: string, value: string) => {
    const next = { ...filters, [name]: value };
    setFilters(next);
    toFirstPage();
    if (requiresWholeMonths(reportKey, next) && !WHOLE_MONTH_PRESETS.includes(period.preset)) setPeriod({ preset: "mes_anterior", from: "", to: "" });
  };
  const changePeriod = (value: PeriodValue) => { setPeriod(value); toFirstPage(); };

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
    } else if (isStaleCursor(result.error)) {
      body = <ScreenState kind="error" headingLevel="h2" title="A lista mudou desde a última página" description={loadErrorMessage(result.error)} action={{ label: "Voltar à primeira página", onClick: restartList }} />;
    } else if (status === 400 || status === 422) {
      body = <p role="alert" className="rounded-lg border border-danger/50 bg-danger/10 p-3 text-sm text-foreground">{loadErrorMessage(result.error)}</p>;
    } else {
      body = <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o relatório" description={loadErrorMessage(result.error)} action={{ label: "Tentar de novo", onClick: () => void result.refetch() }} />;
    }
  } else if (!result.data) {
    body = <ScreenState kind="loading" title="Carregando o relatório…" />;
  } else {
    body = (
      <ReportResultBody
        result={result.data}
        catalog={catalog}
        loading={showingPrevious || result.isFetching}
        onPage={(next) => goTo(next, showingPrevious ? null : (result.data?.page ?? null))}
        notice={listChanged(result.data.page) ? <ListChangedNotice onRestart={restartList} /> : undefined}
      />
    );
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
          <select id={comparisonId} value={comparison} className={SELECT_CLASS} onChange={(event) => { setComparison(event.target.value as ComparisonMode); toFirstPage(); }}>
            {COMPARISON_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <ReportFilters reportKey={reportKey} values={filters} onChange={changeFilter} />
      </div>

      {body}
    </section>
  );
}
