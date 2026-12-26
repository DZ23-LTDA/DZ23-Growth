import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { inventoryErrorInfo, type ReservationRow, type ReservationStatus } from "./api";
import { formatDateTimeBR, formatQty, originInfo } from "./format";
import { HoldDialog } from "./HoldDialog";
import { useLocationLabel, useLotCode, useProductNames, useProductUnits, useReleaseReservation, useReservations } from "./hooks";
import { NativeSelect, Pager, QueryProblem } from "./parts";

const PAGE_SIZE = 50;

const STATUS_LABELS: Readonly<Record<ReservationStatus, string>> = { ativa: "Ativa", consumida: "Consumida", liberada: "Liberada", expirada: "Expirada" };

/** F5-F2 — reservas: manual (criada e liberada aqui) e as de venda e de ordem de serviço (liberadas pelo documento). */
export function ReservationsList() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canCreate = can("inventory", "create");
  const canRelease = can("inventory", "delete");
  const [status, setStatus] = useState<"" | ReservationStatus>("ativa");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [releasing, setReleasing] = useState<ReservationRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const query = useReservations({ ...(status ? { status } : {}), page, pageSize: PAGE_SIZE });
  const release = useReleaseReservation();
  const productName = useProductNames();
  const locationLabel = useLocationLabel();
  const lotCode = useLotCode();
  const unitOf = useProductUnits();
  // FIX-O7 G-15: depósito e lote no nome do botão (o mesmo produto em dois depósitos ou lotes não repete o nome).
  const whereOf = (row: ReservationRow) => (row.lotId ? `${locationLabel(row.locationId)} · lote ${lotCode(row.lotId)}` : locationLabel(row.locationId));

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando as reservas…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando as reservas…" />;

  const columns: Array<DataTableColumn<ReservationRow>> = [
    { id: "produto", header: "Produto", cell: (row) => <span className="font-medium">{productName(row.productId)}</span> },
    { id: "deposito", header: "Depósito", cell: (row) => (row.lotId ? `${locationLabel(row.locationId)} · lote ${lotCode(row.lotId)}` : locationLabel(row.locationId)) },
    { id: "quantidade", header: "Quantidade", className: "text-right tabular-nums", cell: (row) => formatQty(row.qtyMilli, unitOf(row.productId)) },
    {
      id: "dono", header: "Dono",
      cell: (row) => {
        if (row.owner.kind === "manual") return "Manual";
        const origin = originInfo(row.owner.kind, row.owner.id);
        return origin.to ? <Link to={origin.to} className="font-medium text-primary underline underline-offset-4">{origin.label}</Link> : origin.label;
      },
    },
    { id: "motivo", header: "Motivo", cell: (row) => row.reason ?? "—" },
    { id: "validade", header: "Vale até", cell: (row) => (row.expiresAt ? formatDateTimeBR(row.expiresAt, companyZone) : "Sem prazo") },
    { id: "situacao", header: "Situação", cell: (row) => <Badge variant={row.status === "ativa" ? "default" : "outline"}>{STATUS_LABELS[row.status]}</Badge> },
    {
      id: "acoes", header: "Ações",
      cell: (row) => {
        if (row.status !== "ativa") return null;
        if (row.owner.kind !== "manual") {
          return <span className="text-sm text-muted-foreground">{row.owner.kind === "venda" ? "Liberada pela venda: cancele ou conclua a venda" : "Liberada pela ordem de serviço: cancele ou conclua a ordem"}</span>;
        }
        return canRelease ? (
          <Button type="button" variant="outline" size="sm" aria-label={`Liberar reserva de ${productName(row.productId)} — ${whereOf(row)}`} onClick={() => { setProblem(null); setReleasing(row); }}>Liberar</Button>
        ) : null;
      },
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Situação da reserva" className="w-full sm:w-48">
          <NativeSelect value={status} onChange={(event) => { setStatus(event.target.value as "" | ReservationStatus); setPage(1); }}>
            <option value="ativa">Ativas</option>
            <option value="consumida">Consumidas</option>
            <option value="liberada">Liberadas</option>
            <option value="expirada">Expiradas</option>
            <option value="">Todas</option>
          </NativeSelect>
        </Field>
        {canCreate ? <Button type="button" className="sm:ml-auto" onClick={() => setCreating(true)}>Nova reserva</Button> : null}
      </div>
      <DataTable
        label="Reservas"
        columns={columns}
        rows={data.items}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title={status === "ativa" ? "Nenhuma reserva ativa" : "Nenhuma reserva encontrada"} description="Reservas de venda e de ordem de serviço aparecem aqui sozinhas; para separar estoque à mão, use “Nova reserva”." {...(canCreate ? { action: { label: "Criar a primeira reserva", onClick: () => setCreating(true) } } : {})} />}
      />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={setPage} />
      {creating ? <HoldDialog mode="reservation" open onOpenChange={(open) => { if (!open) setCreating(false); }} /> : null}
      <ReasonDialog
        open={releasing !== null}
        onOpenChange={(open) => { if (!open) setReleasing(null); }}
        title="Liberar esta reserva?"
        description={<span>A quantidade volta para o disponível. O motivo fica registrado.</span>}
        minLength={3}
        confirmLabel="Sim, liberar"
        pendingLabel="Liberando…"
        pending={release.isPending}
        error={problem}
        onSubmit={(reason) => {
          if (!releasing) return;
          setProblem(null);
          release.mutate({ id: releasing.id, reason }, {
            onSuccess: () => { toast.success("Reserva liberada."); setReleasing(null); },
            onError: (error) => setProblem(inventoryErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
