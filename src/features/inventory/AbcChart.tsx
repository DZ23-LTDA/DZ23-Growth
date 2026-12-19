import { useId, useState, type CSSProperties } from "react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";

import type { AbcItem, AnalyticsFilters } from "./api";
import { formatMoney, formatQty } from "./format";
import { useAbc, useProductUnits } from "./hooks";
import { PeriodNote, ReportProblem } from "./indicator-parts";
import { formatPpm } from "./indicators-format";
import { Pager } from "./parts";

const PAGE_SIZE = 50;
const W = 640;
const H = 240;
const PAD = { left: 40, right: 8, top: 10, bottom: 24 } as const;
const PLOT_W = W - PAD.left - PAD.right;
const PLOT_H = H - PAD.top - PAD.bottom;
const PPM = 1_000_000;

/** Altura no desenho (só geometria do gráfico, nada de estoque ou custo). */
const y = (ppm: number) => PAD.top + PLOT_H - (Math.min(ppm, PPM) / PPM) * PLOT_H;

const LEGEND: ReadonlyArray<{ name: string; swatch: CSSProperties }> = [
  { name: "Participação no consumo (barras)", swatch: { background: "var(--viz-bar)" } },
  { name: "Acumulado (linha)", swatch: { height: 0, borderTop: "2px solid var(--color-foreground)" } },
  { name: "Cortes A (80%) e B (95%)", swatch: { height: 0, borderTop: "2px dashed var(--color-muted-foreground)" } },
];

/**
 * Pareto da curva ABC em SVG simples: barras da participação de cada produto e a linha do acumulado no MESMO eixo (0–100%),
 * com os cortes A e B tracejados. A cor nunca é a única pista (legenda com os nomes; classe escrita na tabela); para leitor
 * de tela o gráfico é uma imagem com resumo falado que aponta para a tabela com os mesmos números. Passar o mouse numa barra
 * mostra o produto, a classe e os percentuais.
 */
function ParetoChart({ items, cuts, summary, describedBy }: { items: AbcItem[]; cuts: { aPpm: number; bPpm: number }; summary: string; describedBy: string }) {
  const step = PLOT_W / Math.max(1, items.length);
  const barW = Math.max(2, step - 2);
  const center = (index: number) => PAD.left + index * step + step / 2;
  const line = items.map((item, index) => `${index === 0 ? "M" : "L"}${center(index).toFixed(1)},${y(item.cumulativePpm).toFixed(1)}`).join(" ");
  return (
    <div className="space-y-2 [--viz-bar:#257de0] dark:[--viz-bar:#338ced]">
      <ul aria-label="Legenda da curva ABC" className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-foreground">
        {LEGEND.map((item) => (
          <li key={item.name} className="flex items-center gap-2">
            <span aria-hidden="true" className="inline-block h-3 w-4 shrink-0 rounded-sm" style={item.swatch} />
            {item.name}
          </li>
        ))}
      </ul>
      <div role="img" aria-label={summary} aria-describedby={describedBy} className="w-full min-w-0">
        <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" preserveAspectRatio="xMidYMid meet">
          {[0, 500_000, PPM].map((tick) => (
            <g key={tick}>
              <line x1={PAD.left} x2={W - PAD.right} y1={y(tick)} y2={y(tick)} stroke="var(--color-border)" strokeWidth={1} />
              <text x={PAD.left - 6} y={y(tick) + 4} textAnchor="end" fontSize={11} fill="var(--color-muted-foreground)">{formatPpm(tick).replace(",0", "")}</text>
            </g>
          ))}
          {items.map((item, index) => (
            <rect key={item.productId} x={center(index) - barW / 2} y={y(item.sharePpm)} width={barW} height={Math.max(0, PAD.top + PLOT_H - y(item.sharePpm))} rx={Math.min(4, barW / 2)} fill="var(--viz-bar)">
              <title>{`${item.rank}. ${item.productName} — classe ${item.cls}: ${formatPpm(item.sharePpm)} do consumo, acumulado ${formatPpm(item.cumulativePpm)}`}</title>
            </rect>
          ))}
          {[cuts.aPpm, cuts.bPpm].map((cut) => (
            <line key={cut} x1={PAD.left} x2={W - PAD.right} y1={y(cut)} y2={y(cut)} stroke="var(--color-muted-foreground)" strokeWidth={1.5} strokeDasharray="6 4" />
          ))}
          {items.length > 0 ? <path d={line} fill="none" stroke="var(--color-foreground)" strokeWidth={2} /> : null}
          {items.length <= 30 ? items.map((item, index) => (
            <circle key={item.productId} cx={center(index)} cy={y(item.cumulativePpm)} r={4} fill="var(--color-foreground)" stroke="var(--color-background)" strokeWidth={2} />
          )) : null}
          {items.length <= 20 ? items.map((item, index) => (
            <text key={item.productId} x={center(index)} y={H - 6} textAnchor="middle" fontSize={11} fill="var(--color-muted-foreground)">{item.cls}</text>
          )) : null}
        </svg>
      </div>
    </div>
  );
}

/**
 * F5-F3 — curva ABC do consumo do período (servidor F5-B7): por valor para quem vê custo, por quantidade para os outros.
 * Gráfico de Pareto e, ao lado, a tabela acessível com os mesmos números (classe, participação, acumulado, consumo).
 */
export function AbcChart({ filters }: { filters: AnalyticsFilters }) {
  const [page, setPage] = useState(1);
  const tableId = useId();
  const query = useAbc({ ...filters, page, pageSize: PAGE_SIZE });
  const unitOf = useProductUnits();

  if (query.isPending || (query.isError && !query.data) || !query.data) return <ReportProblem query={query} loading="Calculando a curva ABC…" />;
  const report = query.data;
  const byValue = report.basis === "valor";
  const plural = (count: number) => (count === 1 ? "1 produto" : `${count} produtos`);
  const classes = `Classe A: ${plural(report.summary.A.products)} · Classe B: ${plural(report.summary.B.products)} · Classe C: ${plural(report.summary.C.products)}`;

  if (report.items.length === 0) {
    // FIX-O8 G-19: a curva tem produtos, só esta página ficou vazia (a lista encolheu): o paginador continua para voltar.
    if (report.total > 0) {
      return (
        <div className="space-y-2">
          <PeriodNote report={report} />
          <p role="status" className="text-sm">Nada nesta página: a curva mudou desde que você abriu. Volte às páginas anteriores.</p>
          <Pager page={report.page} pageSize={report.pageSize || PAGE_SIZE} total={report.total} onPage={setPage} />
        </div>
      );
    }
    return (
      <div className="space-y-2">
        <PeriodNote report={report} />
        <ScreenState kind="empty" headingLevel="h2" title="Sem consumo no período" description="Vendas, consumo em ordem de serviço e produção aparecem aqui. Escolha outro período ou outro depósito." />
      </div>
    );
  }

  const columns: Array<DataTableColumn<AbcItem>> = [
    { id: "posicao", header: "Posição", className: "tabular-nums", cell: (row) => `${row.rank}º` },
    { id: "produto", header: "Produto", cell: (row) => row.productName },
    { id: "classe", header: "Classe", cell: (row) => row.cls },
    { id: "participacao", header: "Participação", className: "text-right tabular-nums", cell: (row) => formatPpm(row.sharePpm) },
    { id: "acumulado", header: "Acumulado", className: "text-right tabular-nums", cell: (row) => formatPpm(row.cumulativePpm) },
    { id: "consumo", header: "Consumo", className: "text-right tabular-nums", cell: (row) => formatQty(row.consumedQtyMilli, unitOf(row.productId)) },
    ...(byValue ? [{
      id: "valor", header: "Valor consumido", className: "text-right tabular-nums",
      cell: (row: AbcItem) => (typeof row.consumedValueCents === "number" ? formatMoney(row.consumedValueCents) : "—"),
    } satisfies DataTableColumn<AbcItem>] : []),
  ];
  const first = report.items[0]!;
  // FIX-O8 G-21: o gráfico e o resumo são da página aberta; a posição (`rank`) é a da curva inteira, como o servidor mandou.
  const summary = `Curva ABC ${byValue ? "por valor" : "por quantidade"}: ${classes}. O primeiro desta página é ${first.productName} (posição ${first.rank}), com ${formatPpm(first.sharePpm)} do consumo. Os números estão na tabela.`;

  return (
    <div className="space-y-3">
      <p className="text-sm">{byValue ? "Curva por valor consumido (custo médio do razão)." : "Curva por quantidade consumida (sem permissão para ver custo, ou escolhida assim)."}</p>
      <p className="text-sm font-medium">{classes}</p>
      {byValue && typeof report.summary.totalConsumedValueCents === "number" ? <p className="text-sm tabular-nums">{`Consumo total no período: ${formatMoney(report.summary.totalConsumedValueCents)}`}</p> : null}
      <PeriodNote report={report} />
      <div className="grid gap-4 xl:grid-cols-2">
        <ParetoChart items={report.items} cuts={report.cuts} summary={summary} describedBy={tableId} />
        <div id={tableId}>
          <DataTable label="Curva ABC" columns={columns} rows={report.items} getRowId={(row) => row.productId} state="ready" emptyState={null} />
        </div>
      </div>
      <Pager page={report.page} pageSize={report.pageSize || PAGE_SIZE} total={report.total} onPage={setPage} />
    </div>
  );
}
