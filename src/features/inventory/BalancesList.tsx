import { useMemo, useState } from "react";

import { Field } from "@/components/ds/Field";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

import type { BalanceRow } from "./api";
import { formatDay, formatMoney, formatQty, formatUnitCost } from "./format";
import { useBalances, useLocations, useLots, useProductUnits, useUnitLabels } from "./hooks";
import { ManualMovementDialog, type ManualMovementInitial } from "./ManualMovementDialog";
import { NativeSelect, Pager, ProductPicker, QueryProblem, type ProductChoice } from "./parts";
import { TransferDialog, type TransferInitial } from "./TransferDialog";

const PAGE_SIZE = 50;

interface Filters {
  locationId: string;
  businessUnitId: string;
  lotId: string;
  product: ProductChoice | null;
  belowMinimum: boolean;
  page: number;
}

const NO_FILTERS: Filters = { locationId: "", businessUnitId: "", lotId: "", product: null, belowMinimum: false, page: 1 };

const rowId = (row: BalanceRow) => `${row.locationId}:${row.productId}:${row.lotId ?? "sem-lote"}`;

/**
 * F5-F2 — saldos por depósito e lote: em mãos, reservado, bloqueado e disponível como o servidor calculou, valor em estoque
 * (só para quem vê custo), e o custo médio com 4 casas só no detalhe. Produto sem custo mostra a próxima ação.
 */
export function BalancesList() {
  const { can } = useAccess();
  const canCreate = can("inventory", "create");
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [movement, setMovement] = useState<ManualMovementInitial | null>(null);
  const [transfer, setTransfer] = useState<TransferInitial | null>(null);
  const [detail, setDetail] = useState<BalanceRow | null>(null);

  const query = useBalances({
    ...(filters.locationId ? { locationId: filters.locationId } : {}),
    ...(filters.businessUnitId ? { businessUnitId: filters.businessUnitId } : {}),
    ...(filters.lotId ? { lotId: filters.lotId } : {}),
    ...(filters.product ? { productId: filters.product.id } : {}),
    belowMinimum: filters.belowMinimum,
    page: filters.page,
    pageSize: PAGE_SIZE,
  });
  const locations = useLocations();
  const lots = useLots({ pageSize: 200 });
  const units = useMemo(() => [...new Set((locations.data ?? []).map((location) => location.businessUnitId).filter((unit): unit is string => unit !== null))], [locations.data]);
  const unitLabel = useUnitLabels(units);
  const unitOf = useProductUnits();

  // FIX-O7 G-12: trocar depósito, unidade ou produto solta o lote escolhido antes (ele era de outro depósito ou produto).
  const set = (patch: Partial<Filters>) => setFilters((current) => {
    const releasesLot = "locationId" in patch || "businessUnitId" in patch || "product" in patch;
    return { ...current, ...(releasesLot ? { lotId: "" } : {}), ...patch, page: patch.page ?? 1 };
  });

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os saldos…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando os saldos…" />;
  const costVisible = data.costVisible;
  const qty = (row: BalanceRow, milli: number | undefined) => blindQty(milli, row.unit ?? unitOf(row.productId));

  const columns: Array<DataTableColumn<BalanceRow>> = [
    {
      id: "produto", header: "Produto",
      cell: (row) => (
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium">{row.productName}</span>
          {row.belowMinimum ? <Badge variant="destructive">Abaixo do mínimo</Badge> : null}
        </span>
      ),
    },
    { id: "deposito", header: "Depósito", cell: (row) => row.locationCode },
    {
      id: "lote", header: "Lote",
      cell: (row) => (row.lotCode ? <span>{row.lotCode}{row.expiresOn ? <span className="block text-xs text-muted-foreground">{`Validade ${formatDay(row.expiresOn)}`}</span> : null}</span> : "—"),
    },
    { id: "emMaos", header: "Em mãos", className: "text-right tabular-nums", cell: (row) => qty(row, row.onHandMilli) },
    { id: "reservado", header: "Reservado", className: "text-right tabular-nums", cell: (row) => qty(row, row.reservedMilli) },
    { id: "bloqueado", header: "Bloqueado", className: "text-right tabular-nums", cell: (row) => qty(row, row.blockedMilli) },
    { id: "disponivel", header: "Disponível", className: "text-right tabular-nums font-medium", cell: (row) => qty(row, row.availableMilli) },
    ...(costVisible ? [{
      id: "valor", header: "Valor em estoque", className: "text-right tabular-nums",
      cell: (row: BalanceRow) => (row.costUnknown ? (
        <span className="space-y-1">
          <span className="block text-sm text-warning">custo desconhecido — lance uma entrada com custo</span>
          {canCreate ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Lançar entrada com custo: ${row.productName}${whereOf(row)}`} onClick={() => setMovement({ kind: "entry", productId: row.productId, productName: row.productName, locationId: row.locationId })}>
              Lançar entrada
            </Button>
          ) : null}
        </span>
      ) : (row.stockValueCents === undefined ? "—" : formatMoney(row.stockValueCents))),
    } satisfies DataTableColumn<BalanceRow>] : []),
    {
      id: "acoes", header: "Ações",
      cell: (row) => (
        <span className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={`Detalhes de ${row.productName}${whereOf(row)}`} onClick={() => setDetail(row)}>Detalhes</Button>
          {canCreate ? (
            <Button
              type="button" variant="outline" size="sm" aria-label={`Transferir ${row.productName}${whereOf(row)}`}
              onClick={() => setTransfer({ fromLocationId: row.locationId, productId: row.productId, productName: row.productName, ...(row.lotId ? { lotId: row.lotId } : {}) })}
            >
              Transferir
            </Button>
          ) : null}
        </span>
      ),
    },
  ];

  const filtered = Boolean(filters.locationId || filters.businessUnitId || filters.lotId || filters.product || filters.belowMinimum);
  const emptyState = (
    <ScreenState
      kind="empty"
      headingLevel="h2"
      title="Nenhum saldo encontrado"
      description={filtered
        ? "Nenhum saldo combina com os filtros. Limpe os filtros para ver todos."
        : "Lance uma entrada para começar: use “Lançar movimento” ou dê entrada por uma compra."}
      {...(filtered
        ? { action: { label: "Limpar filtros", onClick: () => setFilters(NO_FILTERS) } }
        : canCreate ? { action: { label: "Lançar a primeira entrada", onClick: () => setMovement({ kind: "entry" }) } } : {})}
    />
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Depósito" className="w-full sm:w-56">
          <NativeSelect value={filters.locationId} onChange={(event) => set({ locationId: event.target.value })}>
            <option value="">Todos os depósitos</option>
            {(locations.data ?? []).map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
          </NativeSelect>
        </Field>
        {units.length > 0 ? (
          <Field label="Unidade" className="w-full sm:w-48">
            <NativeSelect value={filters.businessUnitId} onChange={(event) => set({ businessUnitId: event.target.value })}>
              <option value="">Todas as unidades</option>
              {units.map((unit) => <option key={unit} value={unit}>{unitLabel(unit)}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        <Field label="Lote" className="w-full sm:w-56">
          <NativeSelect value={filters.lotId} onChange={(event) => set({ lotId: event.target.value })}>
            <option value="">Todos os lotes</option>
            {(lots.data?.items ?? []).map((lot) => <option key={`${lot.id}:${lot.locationId}`} value={lot.id}>{`${lot.code} — ${lot.productName}`}</option>)}
          </NativeSelect>
        </Field>
        <div className="w-full sm:w-72">
          <ProductPicker value={filters.product} onChange={(product) => set({ product })} />
        </div>
        <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={filters.belowMinimum} onChange={(event) => set({ belowMinimum: event.target.checked })} />
          Só abaixo do mínimo
        </label>
        {canCreate ? <Button type="button" className="sm:ml-auto" onClick={() => setMovement({})}>Lançar movimento</Button> : null}
      </div>

      <p role="status" className="text-sm text-muted-foreground">{data.total === 1 ? "1 saldo" : `${data.total} saldos`}</p>
      <DataTable label="Saldos" columns={columns} rows={data.items} getRowId={rowId} state="ready" emptyState={emptyState} />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={(page) => set({ page })} />

      <SidePanel open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }} title="Detalhe do saldo">
        {detail ? <BalanceDetail row={detail} costVisible={costVisible} unit={detail.unit ?? unitOf(detail.productId)} /> : null}
      </SidePanel>
      {movement ? <ManualMovementDialog open onOpenChange={(open) => { if (!open) setMovement(null); }} initial={movement} /> : null}
      {transfer ? <TransferDialog open onOpenChange={(open) => { if (!open) setTransfer(null); }} initial={transfer} /> : null}
    </div>
  );
}

/** FIX-O7 G-15: depósito e lote no nome do botão (o mesmo produto em dois depósitos ou lotes não repete o nome). */
function whereOf(row: BalanceRow): string {
  return ` — ${row.locationCode}${row.lotCode ? ` · lote ${row.lotCode}` : ""}`;
}

/** FIX-O10C (1B-B-04): durante a contagem cega, o servidor não manda a quantidade para quem conta. */
const BLIND_COUNT_LABEL = "Oculto (contagem cega)";
function blindQty(milli: number | undefined, unit: string | undefined): string {
  return milli === undefined ? BLIND_COUNT_LABEL : formatQty(milli, unit);
}

function BalanceDetail({ row, costVisible, unit }: { row: BalanceRow; costVisible: boolean; unit: string | undefined }) {
  const entries: Array<[string, string]> = [
    ["Produto", row.productName],
    ["Depósito", row.locationCode],
    ["Lote", row.lotCode ?? "Sem lote"],
    ...(row.expiresOn ? [["Validade", formatDay(row.expiresOn)] as [string, string]] : []),
    ["Em mãos", blindQty(row.onHandMilli, unit)],
    ["Reservado", blindQty(row.reservedMilli, unit)],
    ["Bloqueado", blindQty(row.blockedMilli, unit)],
    ["Disponível", blindQty(row.availableMilli, unit)],
    ["Quantidade na empresa (todos os depósitos)", blindQty(row.companyQtyMilli, unit)],
  ];
  return (
    <dl className="space-y-3 text-sm">
      {entries.map(([term, value]) => (
        <div key={term} className="space-y-0.5"><dt className="text-muted-foreground">{term}</dt><dd className="break-words font-medium tabular-nums">{value}</dd></div>
      ))}
      {costVisible ? (
        row.costUnknown ? (
          <div className="space-y-0.5"><dt className="text-muted-foreground">Custo</dt><dd className="font-medium">custo desconhecido — lance uma entrada com custo</dd></div>
        ) : (
          <>
            <div className="space-y-0.5"><dt className="text-muted-foreground">Valor em estoque (empresa)</dt><dd className="font-medium tabular-nums">{row.stockValueCents === undefined ? "—" : formatMoney(row.stockValueCents)}</dd></div>
            <div className="space-y-0.5"><dt className="text-muted-foreground">Custo médio</dt><dd className="font-medium tabular-nums">{row.averageUnitCost === undefined ? "—" : formatUnitCost(row.averageUnitCost)}</dd></div>
          </>
        )
      ) : null}
    </dl>
  );
}
