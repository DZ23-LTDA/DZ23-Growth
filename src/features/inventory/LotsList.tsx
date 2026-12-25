import { useState } from "react";

import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useBusinessDay } from "@/hooks/useBusinessDay";

import type { LotRow } from "./api";
import { LOT_URGENCY_LABELS, addDays, blindQty, formatDay, lotUrgency, type LotUrgency } from "./format";
import { HoldDialog, type HoldInitial } from "./HoldDialog";
import { useLocations, useLots, useProductUnits } from "./hooks";
import { NativeSelect, Pager, ProductPicker, QueryProblem, type ProductChoice } from "./parts";

const PAGE_SIZE = 50;

type Window = "" | "vencidos" | "7" | "30";

/** Data limite de validade que o servidor filtra ("até a data, inclusive"); a data de hoje é a de negócio da empresa. */
function limitFor(window: Window, today: string): string | undefined {
  if (window === "vencidos") return addDays(today, -1);
  if (window === "7") return addDays(today, 7);
  if (window === "30") return addDays(today, 30);
  return undefined;
}

const URGENCY_CLASS: Readonly<Record<LotUrgency, string>> = {
  vencido: "",
  ate7: "border-warning/50 bg-warning/15 text-foreground",
  ate30: "border-warning/30 bg-warning/10 text-foreground",
  "em-dia": "",
  "sem-validade": "",
};

/**
 * F5-F2 — lotes e validade: uma linha por lote e depósito com saldo, em ordem de validade. Vencido em destaque, vence em até
 * 7 e em até 30 dias (sempre com texto, não só cor). "Vencido" vem do servidor; o corte de 7 e 30 dias é de calendário.
 */
export function LotsList({ today }: { today?: string }) {
  const { can } = useAccess();
  const canBlock = can("inventory", "edit");
  // FUSO-TELAS: o "hoje" das faixas de validade é o da empresa; sem fuso lido não há faixa de dias (só o "Vencido" que o servidor diz).
  const day = useBusinessDay();
  const todayDate = today ?? day.today;
  const [product, setProduct] = useState<ProductChoice | null>(null);
  const [locationId, setLocationId] = useState("");
  const [window, setWindow] = useState<Window>("");
  const [page, setPage] = useState(1);
  const [blocking, setBlocking] = useState<HoldInitial | null>(null);

  const expiringBefore = limitFor(window, todayDate);
  const query = useLots({
    ...(product ? { productId: product.id } : {}),
    ...(locationId ? { locationId } : {}),
    ...(expiringBefore ? { expiringBefore } : {}),
    page,
    pageSize: PAGE_SIZE,
  });
  const locations = useLocations();
  const unitOf = useProductUnits();

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os lotes…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando os lotes…" />;

  const columns: Array<DataTableColumn<LotRow>> = [
    { id: "produto", header: "Produto", cell: (row) => <span className="font-medium">{row.productName}</span> },
    { id: "lote", header: "Lote", cell: (row) => row.code },
    { id: "deposito", header: "Depósito", cell: (row) => row.locationCode },
    {
      id: "validade", header: "Validade",
      cell: (row) => {
        const urgency = todayDate === "" ? (row.expired ? "vencido" : null) : lotUrgency(row.expiresOn, row.expired, todayDate);
        return (
          <span className="flex flex-wrap items-center gap-2">
            <span>{formatDay(row.expiresOn)}</span>
            {urgency ? <Badge data-urgency={urgency} variant={urgency === "vencido" ? "destructive" : "outline"} className={URGENCY_CLASS[urgency]}>{LOT_URGENCY_LABELS[urgency]}</Badge> : null}
          </span>
        );
      },
    },
    { id: "emMaos", header: "Em mãos", className: "text-right tabular-nums", cell: (row) => blindQty(row.onHandMilli, unitOf(row.productId)) },
    { id: "reservado", header: "Reservado", className: "text-right tabular-nums", cell: (row) => blindQty(row.reservedMilli, unitOf(row.productId)) },
    { id: "bloqueado", header: "Bloqueado", className: "text-right tabular-nums", cell: (row) => blindQty(row.blockedMilli, unitOf(row.productId)) },
    { id: "disponivel", header: "Disponível", className: "text-right tabular-nums font-medium", cell: (row) => blindQty(row.availableMilli, unitOf(row.productId)) },
    {
      id: "acoes", header: "Ações",
      cell: (row) => (canBlock ? (
        <Button type="button" variant="outline" size="sm" aria-label={`Bloquear lote ${row.code}`} onClick={() => setBlocking({ productId: row.productId, productName: row.productName, locationId: row.locationId, lotId: row.id })}>Bloquear</Button>
      ) : null),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="w-full sm:w-72"><ProductPicker value={product} onChange={(next) => { setProduct(next); setPage(1); }} /></div>
        <Field label="Depósito" className="w-full sm:w-56">
          <NativeSelect value={locationId} onChange={(event) => { setLocationId(event.target.value); setPage(1); }}>
            <option value="">Todos os depósitos</option>
            {(locations.data ?? []).map((location) => <option key={location.id} value={location.id}>{location.name}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Vencimento" className="w-full sm:w-56">
          <NativeSelect value={window} disabled={todayDate === ""} onChange={(event) => { setWindow(event.target.value as Window); setPage(1); }}>
            <option value="">Todos</option>
            <option value="vencidos">Já vencidos</option>
            <option value="7">Vencem em até 7 dias</option>
            <option value="30">Vencem em até 30 dias</option>
          </NativeSelect>
        </Field>
      </div>
      {today === undefined ? <BusinessDayNotice day={day} /> : null}
      <DataTable
        label="Lotes"
        columns={columns}
        rows={data.items}
        getRowId={(row) => `${row.id}:${row.locationId}`}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhum lote com saldo" description="O lote nasce na entrada: informe o código e a validade ao lançar uma entrada ou ao receber uma compra." action={{ label: "Ir para os saldos", to: "/dashboard/estoque?aba=saldos" }} />}
      />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={setPage} />
      {blocking ? <HoldDialog mode="block" open initial={blocking} onOpenChange={(open) => { if (!open) setBlocking(null); }} /> : null}
    </div>
  );
}
