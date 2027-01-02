import { ChevronLeft, ChevronRight } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { BLIND_COUNT_TEXT, isBlindCountCell } from "../../../backend/shared/src/report-blind-count";
import { reportTextLabel } from "../../../backend/shared/src/report-channel";
import { METRIC_NOTICES } from "../../../backend/shared/src/report-metric-texts";
import { extraReportTotal } from "../../../backend/shared/src/report-totals";

import type { ColumnKind, MetricDefinition, ReportResult, ReportRow } from "./api";
import { ComparisonBadge } from "./ComparisonBadge";
import { formatBp, formatCell, formatCents, formatDateBR, formatInstant, formatInteger } from "./format";
import { useMetricCatalog } from "./hooks";
import { METRIC_FALLBACK } from "./metric-fallback";
import { MetricInfoButton, MetricInfoPanel } from "./MetricInfoPanel";
import { ReconciliationNotice } from "./ReconciliationNotice";

/**
 * F6-F2B — o corpo de um relatório que o servidor devolveu, UM só para o visualizador da biblioteca (F1) e para as telas do construtor e
 * das visões (F2): estimativa, parcial, totais com comparação, conferência, tabela (cartões em 390 px) paginada pelo servidor,
 * "atualizado em", limitações e "Sobre esta métrica". Só formata; nenhuma conta. O rótulo e o tipo de um total vêm, nesta ordem, da coluna
 * do relatório, do catálogo de métricas, da reserva da tela e da tabela dos totais extras. O corpo lê o catálogo por conta própria (J2-D20:
 * as telas que esqueciam de passá-lo mostravam o nome interno e o dinheiro em centavos); nenhuma tela precisa lembrar dele.
 */

const NUMERIC_KINDS: readonly ColumnKind[] = ["centavos", "milesimos", "inteiro", "pontos_base", "dias"];
const UNIT_TO_KIND: Readonly<Record<MetricDefinition["unit"], ColumnKind>> = { centavos: "centavos", milesimos: "milesimos", contagem: "inteiro", pontos_base: "pontos_base", dias: "dias" };

export { BLIND_COUNT_TEXT };
/** Célula como a pessoa lê: o valor de lista sai pelo nome ("PDV (caixa)"), o resto pelo tipo da coluna. */
const cellText = (key: string, value: unknown, kind: ColumnKind): string => formatCell(typeof value === "string" && kind === "texto" ? reportTextLabel(key, value) : value, kind);

/** Diferença do comparativo já escrita, pelo tipo do total ("+R$ 220,00", "+3"); só o que tem leitura clara. */
function deltaTextOf(kind: ColumnKind, delta: number): string | undefined {
  const sign = delta > 0 ? "+" : "";
  if (kind === "centavos") return `${sign}${formatCents(delta)}`;
  if (kind === "inteiro") return `${sign}${formatInteger(delta)}`;
  if (kind === "pontos_base") return `${sign}${formatBp(delta)}`;
  return undefined;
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

export interface ReportResultBodyProps {
  result: ReportResult;
  /** Opcional: catálogo que quem chama já tem. Sem ele o corpo lê o do servidor. */
  catalog?: ReadonlyMap<string, MetricDefinition>;
  loading?: boolean;
  /** Pede outra página ao servidor. Sem isto não há botões de página (a tela não pagina). */
  onPage?: ((page: number) => void) | undefined;
  /** Aviso fixo antes do corpo (visão compartilhada aberta por outra pessoa). */
  notice?: ReactNode;
}

export function ReportResultBody({ result, catalog: givenCatalog, loading = false, onPage, notice }: ReportResultBodyProps) {
  const [infoKey, setInfoKey] = useState<string | null>(null);
  const { data: metrics } = useMetricCatalog(givenCatalog === undefined);
  const catalog = useMemo(() => givenCatalog ?? new Map((metrics ?? []).map((metric) => [metric.key, metric] as const)), [givenCatalog, metrics]);
  const metricOf = (key: string) => catalog.get(key) ?? METRIC_FALLBACK.get(key);
  const columnByKey = new Map(result.columns.map((column) => [column.key, column] as const));
  const totalEntries = Object.entries(result.totals);
  const columnLabel = (key: string) => columnByKey.get(key)?.label ?? metricOf(key)?.label ?? extraReportTotal(key).label;
  const kindOfTotal = (key: string): ColumnKind => {
    const column = columnByKey.get(key);
    if (column) return column.kind;
    const metric = metricOf(key);
    return metric ? UNIT_TO_KIND[metric.unit] : extraReportTotal(key).kind;
  };
  const metricKeyOf = (key: string): string | null => columnByKey.get(key)?.metricKey ?? (result.metrics.includes(key) ? key : null);
  // Uma linha em contagem cega, em qualquer página, já esvazia os totais: o motivo é a contagem, não falta de base.
  const hasBlindCount = result.blindCount === true || result.rows.some((row) => row.contagemCega === true);
  const estimated = result.metrics.some((key) => metricOf(key)?.estimate === true);

  const columns: DataTableColumn<{ id: string; row: ReportRow }>[] = result.columns.map((column) => ({
    id: column.key,
    header: column.label,
    cell: ({ row }) => (isBlindCountCell(row, column.key) ? BLIND_COUNT_TEXT : cellText(column.key, row[column.key], column.kind)),
    ...(NUMERIC_KINDS.includes(column.kind) ? { className: "text-right tabular-nums" } : {}),
  }));
  const paging = result.page;
  const rows = result.rows.map((row, index) => ({ id: `${paging?.page ?? 1}-${index}`, row }));
  const pages = paging ? Math.max(1, Math.ceil(paging.total / paging.pageSize)) : 1;
  // Lista que anda pela última linha: quem sabe se há mais é o servidor (o total muda se alguém lançar algo no meio do caminho).
  const hasNext = paging ? (paging.nextCursor === undefined ? paging.page < pages : paging.nextCursor !== null) : false;
  const hasPrevious = paging ? paging.page > 1 : false;
  // O rodapé acompanha o botão: sem continuação, esta é a última página; com continuação, existe pelo menos mais uma.
  const lastPage = !paging ? 1 : paging.nextCursor === undefined ? Math.max(pages, paging.page) : hasNext ? Math.max(pages, paging.page + 1) : paging.page;

  return (
    <div aria-busy={loading} className={cn("space-y-4 transition-opacity", loading && "opacity-70")}>
      {notice}
      {estimated ? <p className="inline-flex rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-foreground">Estimativa</p> : null}
      {result.partial ? (
        <div role="status" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
          <p className="font-medium text-foreground">Parte dos dados não aparece pelo seu acesso.</p>
          <p className="text-muted-foreground">O relatório soma só o que o seu perfil pode ver. Para ver tudo, peça acesso a quem administra a empresa.</p>
        </div>
      ) : null}

      {(result.notices ?? []).map((text) => (
        <p key={text} role="note" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">{text}</p>
      ))}

      {Object.entries(METRIC_NOTICES).filter(([key]) => typeof result.totals[key] === "number").map(([key, text]) => (
        <p key={key} role="note" className="rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">{text}</p>
      ))}

      {totalEntries.length > 0 ? (
        <div data-testid="relatorio-totais" className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {totalEntries.map(([key, value]) => {
            const kind = kindOfTotal(key);
            const comparison = value === null ? undefined : result.totalsComparison?.[key];
            const metricKey = metricKeyOf(key);
            const label = columnLabel(key);
            const text = value === null ? (result.restricted.includes(key) ? "Restrito ao seu perfil" : hasBlindCount ? BLIND_COUNT_TEXT : "sem base") : formatCell(value, kind);
            return (
              <TotalCard
                key={key}
                label={label}
                info={metricKey ? <MetricInfoButton metricKey={metricKey} label={label} onOpen={setInfoKey} /> : null}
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
          {paging && onPage && (pages > 1 || hasNext || hasPrevious) ? (
            <div className="flex items-center gap-2">
              <Button type="button" variant="outline" className="h-11" aria-label="Página anterior" disabled={!hasPrevious} onClick={() => onPage(paging.page - 1)}><ChevronLeft aria-hidden="true" className="h-4 w-4" /></Button>
              <span className="text-sm tabular-nums">Página {paging.page} de {lastPage}</span>
              <Button type="button" variant="outline" className="h-11" aria-label="Próxima página" disabled={!hasNext} onClick={() => onPage(paging.page + 1)}><ChevronRight aria-hidden="true" className="h-4 w-4" /></Button>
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
      <MetricInfoPanel metricKey={infoKey} open={infoKey !== null} onOpenChange={(open) => { if (!open) setInfoKey(null); }} />
    </div>
  );
}
