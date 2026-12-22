import { useState } from "react";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";

import type { AnalyticsFilters, TurnoverItem } from "./api";
import { BLIND_COUNT_LABEL, blindQty, formatMoney, formatQty } from "./format";
import { useProductUnits, useTurnover } from "./hooks";
import { PeriodNote, ReportProblem } from "./indicator-parts";
import { formatRatio } from "./indicators-format";
import { Pager } from "./parts";

const PAGE_SIZE = 50;

const days = (text: string | null) => (text ? `${formatRatio(text)} dias` : "—");

/**
 * F5-F3 — giro (saídas ÷ estoque médio) e cobertura em dias, como o servidor calculou (F5-B7). Em quantidade sempre; em
 * valor só para quem vê custo e só para a empresa inteira (o custo médio é da empresa, não de cada depósito).
 */
export function TurnoverTable({ filters }: { filters: AnalyticsFilters }) {
  const [page, setPage] = useState(1);
  const query = useTurnover({ ...filters, page, pageSize: PAGE_SIZE });
  const unitOf = useProductUnits();

  if (query.isPending || (query.isError && !query.data) || !query.data) return <ReportProblem query={query} loading="Calculando o giro…" />;
  const report = query.data;
  const byValue = report.valueBasis === "empresa";

  const columns: Array<DataTableColumn<TurnoverItem>> = [
    { id: "produto", header: "Produto", cell: (row) => row.productName },
    { id: "saida", header: "Saída no período", className: "text-right tabular-nums", cell: (row) => formatQty(row.consumedQtyMilli, unitOf(row.productId)) },
    { id: "medio", header: "Estoque médio", className: "text-right tabular-nums", cell: (row) => blindQty(row.averageQtyMilli, unitOf(row.productId)) },
    {
      id: "giro", header: "Giro", className: "text-right tabular-nums",
      // FIX-O11A: em contagem cega o servidor não manda giro nem a consistência — "Oculto", nunca "saldo fora do estoque".
      cell: (row) => (row.blindCount ? BLIND_COUNT_LABEL : row.ledgerConsistent ? formatRatio(row.turnsByQuantity ?? null) : "Não calculado: saldo fora do estoque do sistema"),
    },
    {
      id: "cobertura", header: "Cobertura", className: "text-right tabular-nums",
      cell: (row) => (row.blindCount ? BLIND_COUNT_LABEL : row.coverageDaysByQuantity ? days(row.coverageDaysByQuantity) : row.consumedQtyMilli === 0 ? "Sem saída no período" : "—"),
    },
    ...(byValue ? [
      { id: "cmv", header: "Custo das saídas", className: "text-right tabular-nums", cell: (row: TurnoverItem) => (row.value ? formatMoney(row.value.cogsCents) : "—") },
      { id: "giro-valor", header: "Giro em valor", className: "text-right tabular-nums", cell: (row: TurnoverItem) => (row.value ? formatRatio(row.value.turns) : "—") },
    ] satisfies Array<DataTableColumn<TurnoverItem>> : []),
  ];

  return (
    <div className="space-y-3">
      <PeriodNote report={report} />
      {byValue && report.totals ? (
        <p className="text-sm font-medium tabular-nums">
          {`Giro da empresa: ${formatRatio(report.totals.turns)} · cobertura ${days(report.totals.coverageDays)} · custo das saídas ${formatMoney(report.totals.cogsCents)}`}
        </p>
      ) : null}
      {report.valueBasis === "indisponivel_por_deposito" ? (
        <p className="text-sm text-muted-foreground">Giro em valor só aparece para a empresa toda: o custo é da empresa inteira, não de cada depósito. Aqui o giro é em quantidade.</p>
      ) : null}
      {report.valueBasis === "sem_permissao" ? <p className="text-sm text-muted-foreground">Custo: sem permissão para ver. O giro aqui é em quantidade.</p> : null}
      <DataTable
        label="Giro e cobertura"
        columns={columns}
        rows={report.items}
        getRowId={(row) => row.productId}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Sem estoque no recorte" description="Nenhum produto com saldo ou movimento neste período e depósito. Escolha outro recorte." />}
      />
      <Pager page={report.page} pageSize={report.pageSize || PAGE_SIZE} total={report.total} onPage={setPage} />
    </div>
  );
}
