import { useState } from "react";
import { Link } from "react-router";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { purchaseOrderLink, type AnalyticsFilters, type ReplenishmentItem, type ReplenishmentStatus } from "./api";
import { BLIND_COUNT_LABEL, blindQty, formatQty } from "./format";
import { useProductUnits, useReplenishment } from "./hooks";
import { PeriodNote, ReportProblem } from "./indicator-parts";
import { formatRatio } from "./indicators-format";
import { Pager } from "./parts";

const PAGE_SIZE = 50;

const STATUS_LABELS: Readonly<Record<ReplenishmentStatus, string>> = {
  comprar: "Comprar",
  coberto_por_pedidos: "Coberto por pedidos",
  no_minimo: "No mínimo",
  acima_do_minimo: "Acima do mínimo",
  sem_minimo: "Sem mínimo definido",
};

/**
 * F5-F3 — reposição: mínimo e máximo, o que já está a receber e a sugestão de compra calculada pelo servidor (F5-B7), na
 * unidade de estoque e arredondada ao múltiplo de compra. "Criar pedido de compra" abre o pedido novo de Compras com os itens
 * marcados (a sugestão de cada um). Mínimo e máximo são da empresa toda (por depósito é pendência do servidor).
 */
export function ReplenishmentList({ filters }: { filters: AnalyticsFilters }) {
  const { can } = useAccess();
  const canBuy = can("purchases", "create");
  const [page, setPage] = useState(1);
  const [onlySuggested, setOnlySuggested] = useState(false);
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const query = useReplenishment({ ...filters, ...(onlySuggested ? { onlySuggested: true } : {}), page, pageSize: PAGE_SIZE });
  const unitOf = useProductUnits();

  if (query.isPending || (query.isError && !query.data) || !query.data) return <ReportProblem query={query} loading="Calculando a reposição…" />;
  const report = query.data;
  // FIX-O11A: o item em contagem cega vem sem sugestão nem situação (nunca entra no pedido).
  const toBuy = report.items.filter((item): item is ReplenishmentItem & { suggestedMilli: number } => item.status === "comprar" && (item.suggestedMilli ?? 0) > 0);
  const chosen = toBuy.filter((item) => !left.has(item.productId));
  // FIX-O8 G-20: o pedido leva só o que está nesta página; com mais páginas, a tela diz isso e quantos produtos ficam de fora.
  const otherPages = Math.max(0, report.total - report.items.length);
  const itemsText = chosen.length === 1 ? "1 item" : `${chosen.length} itens`;
  const buyLabel = otherPages > 0 ? `Criar pedido de compra com ${chosen.length === 1 ? "o 1 item" : `os ${itemsText}`} desta página` : `Criar pedido de compra (${itemsText})`;
  const toggle = (productId: string) => setLeft((current) => {
    const next = new Set(current);
    if (next.has(productId)) next.delete(productId); else next.add(productId);
    return next;
  });

  const columns: Array<DataTableColumn<ReplenishmentItem>> = [
    ...(canBuy ? [{
      id: "incluir", header: "No pedido",
      cell: (row: ReplenishmentItem) => (row.status === "comprar" && (row.suggestedMilli ?? 0) > 0 ? (
        <label className="ux-caixa-alvo"><input type="checkbox" className="h-4 w-4" aria-label={`Incluir ${row.productName} no pedido`} checked={!left.has(row.productId)} onChange={() => toggle(row.productId)} /></label>
      ) : null),
    } satisfies DataTableColumn<ReplenishmentItem>] : []),
    { id: "produto", header: "Produto", cell: (row) => row.productName },
    { id: "disponivel", header: "Disponível", className: "text-right tabular-nums", cell: (row) => blindQty(row.availableMilli, unitOf(row.productId)) },
    { id: "receber", header: "A receber", className: "text-right tabular-nums", cell: (row) => formatQty(row.openPurchaseMilli, unitOf(row.productId)) },
    { id: "minimo", header: "Mínimo", className: "text-right tabular-nums", cell: (row) => (row.minMilli === null ? "—" : formatQty(row.minMilli, unitOf(row.productId))) },
    { id: "maximo", header: "Máximo", className: "text-right tabular-nums", cell: (row) => (row.maxMilli === null ? "—" : formatQty(row.maxMilli, unitOf(row.productId))) },
    {
      id: "sugestao", header: "Sugestão de compra", className: "text-right tabular-nums",
      cell: (row) => (row.blindCount ? BLIND_COUNT_LABEL : row.suggestedMilli !== undefined && row.suggestedMilli > 0 ? (
        <span className="flex flex-col items-end">
          <span>{formatQty(row.suggestedMilli, unitOf(row.productId))}</span>
          {row.multipleMilli ? <span className="text-xs text-muted-foreground">{`múltiplo de ${formatQty(row.multipleMilli, unitOf(row.productId))}`}</span> : null}
        </span>
      ) : "—"),
    },
    { id: "cobertura", header: "Cobertura", className: "text-right tabular-nums", cell: (row) => (row.blindCount ? BLIND_COUNT_LABEL : row.coverageDaysByQuantity ? `${formatRatio(row.coverageDaysByQuantity)} dias` : "—") },
    { id: "situacao", header: "Situação", cell: (row) => (row.status ? <Badge variant={row.status === "comprar" ? "default" : "outline"}>{STATUS_LABELS[row.status]}</Badge> : BLIND_COUNT_LABEL) },
  ];

  return (
    <div className="space-y-3">
      <PeriodNote report={report} />
      <p className="text-sm text-muted-foreground">Mínimo e máximo valem para a empresa toda (ainda não por depósito). A sugestão já desconta o que está a receber de pedidos aprovados.</p>
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="h-4 w-4" checked={onlySuggested} onChange={(event) => { setOnlySuggested(event.target.checked); setPage(1); }} />
          Só o que precisa comprar
        </label>
        {canBuy && chosen.length > 0 ? (
          <Button asChild className="sm:ml-auto">
            <Link to={purchaseOrderLink(chosen.map((item) => ({ productId: item.productId, qtyMilli: item.suggestedMilli })), filters.locationId)}>
              {buyLabel}
            </Link>
          </Button>
        ) : null}
      </div>
      {canBuy && otherPages > 0 ? (
        <p className="text-sm text-muted-foreground">
          {`Há mais ${otherPages === 1 ? "1 produto" : `${otherPages} produtos`} em outras páginas: o pedido leva só os itens desta página. Para os outros, vá à página deles e crie outro pedido.`}
        </p>
      ) : null}
      {toBuy.length === 0 && report.items.length > 0 ? <p className="text-sm">Nenhum produto precisa de compra agora.</p> : null}
      <DataTable
        label="Reposição"
        columns={columns}
        rows={report.items}
        getRowId={(row) => row.productId}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nada para repor" description="Defina o mínimo e o máximo no cadastro do produto para receber sugestões de compra." />}
      />
      <Pager page={report.page} pageSize={report.pageSize || PAGE_SIZE} total={report.total} onPage={setPage} />
    </div>
  );
}
