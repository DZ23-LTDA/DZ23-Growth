import { useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { inventoryErrorInfo, type TransferDetail, type TransferRow, type TransferStatus } from "./api";
import { formatDateTimeBR, formatMoney, formatQty } from "./format";
import { useCancelTransfer, useLocationLabel, useLotCode, useProductNames, useProductUnits, useTransfer, useTransfers } from "./hooks";
import { InlineError, NativeSelect, Pager, QueryProblem } from "./parts";
import { TransferDialog } from "./TransferDialog";

const PAGE_SIZE = 50;

const STATUS_LABELS: Readonly<Record<TransferStatus, string>> = { rascunho: "Rascunho", concluida: "Concluída", cancelada: "Cancelada" };

const LINK_PARAM = "transferencia";

/** Detalhe de uma transferência (aberta pelo link): depósitos, situação, itens com a unidade e o valor REAL do servidor. */
function TransferDetailView({ detail, locationLabel }: { detail: TransferDetail; locationLabel: (locationId: string | null) => string }) {
  const companyZone = useCompanyZone();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const lotCode = useLotCode();
  const { transfer, costVisible } = detail;
  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">{`${locationLabel(transfer.fromLocationId)} → ${locationLabel(transfer.toLocationId)}`}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={transfer.status === "cancelada" ? "outline" : transfer.status === "concluida" ? "default" : "secondary"}>{STATUS_LABELS[transfer.status]}</Badge>
        <span className="text-muted-foreground">{formatDateTimeBR(transfer.completedAt ?? transfer.cancelledAt ?? transfer.createdAt, companyZone)}</span>
      </div>
      <ul aria-label="Itens da transferência" className="space-y-2">
        {transfer.items.map((item) => (
          <li key={item.id} className="rounded-md border border-border p-2">
            {`${productName(item.productId)}: ${formatQty(item.qtyMilli, unitOf(item.productId))}${item.lotId ? ` · lote ${lotCode(item.lotId)}` : ""}`}
          </li>
        ))}
      </ul>
      {transfer.reason ? <p>{`Motivo: ${transfer.reason}`}</p> : null}
      {transfer.status === "cancelada" && transfer.cancelReason ? <p>{`Motivo do cancelamento: ${transfer.cancelReason}`}</p> : null}
      {transfer.status === "concluida" && costVisible && typeof transfer.completedValueCents === "number" ? (
        <p className="tabular-nums">{`Valor real transferido: ${formatMoney(transfer.completedValueCents)}`}</p>
      ) : null}
      {!costVisible ? <p className="text-muted-foreground">Custo: sem permissão para ver.</p> : null}
    </div>
  );
}

/** F5-F2 — transferências entre depósitos: rascunhos para continuar ou cancelar, e as concluídas com o valor real do servidor. */
export function TransfersList() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canCreate = can("inventory", "create");
  const canDelete = can("inventory", "delete");
  const [status, setStatus] = useState<"" | TransferStatus>("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [resuming, setResuming] = useState<TransferRow | null>(null);
  const [cancelling, setCancelling] = useState<TransferRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const query = useTransfers({ ...(status ? { status } : {}), page, pageSize: PAGE_SIZE });
  const cancel = useCancelTransfer();
  const locationLabel = useLocationLabel();
  // FIX-O7 P-e: o link do extrato (`?transferencia=<id>`) abre a transferência pelo id no servidor, esteja ela em que página for.
  const [params, setParams] = useSearchParams();
  const linkedId = params.get(LINK_PARAM);
  const linked = useTransfer(linkedId);
  const closeLinked = () => setParams((current) => { const next = new URLSearchParams(current); next.delete(LINK_PARAM); return next; }, { replace: true });
  const linkedDraft = linked.data?.transfer.status === "rascunho" && canCreate ? linked.data.transfer : null;

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando as transferências…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando as transferências…" />;

  const columns: Array<DataTableColumn<TransferRow>> = [
    { id: "data", header: "Data", cell: (row) => formatDateTimeBR(row.completedAt ?? row.createdAt, companyZone) },
    { id: "depositos", header: "Depósitos", cell: (row) => `${locationLabel(row.fromLocationId)} → ${locationLabel(row.toLocationId)}` },
    { id: "itens", header: "Itens", cell: (row) => (row.items.length === 1 ? "1 item" : `${row.items.length} itens`) },
    { id: "situacao", header: "Situação", cell: (row) => <Badge variant={row.status === "cancelada" ? "outline" : row.status === "concluida" ? "default" : "secondary"}>{STATUS_LABELS[row.status]}</Badge> },
    ...(data.costVisible ? [{
      id: "valor", header: "Valor transferido", className: "text-right tabular-nums",
      cell: (row: TransferRow) => (row.status === "concluida" && typeof row.completedValueCents === "number" ? formatMoney(row.completedValueCents) : "—"),
    } satisfies DataTableColumn<TransferRow>] : []),
    {
      id: "acoes", header: "Ações",
      cell: (row) => (row.status === "rascunho" ? (
        <span className="flex flex-wrap gap-2">
          {canCreate ? <Button type="button" variant="outline" size="sm" aria-label={`Continuar transferência de ${locationLabel(row.fromLocationId)} para ${locationLabel(row.toLocationId)}`} onClick={() => setResuming(row)}>Continuar</Button> : null}
          {canDelete ? <Button type="button" variant="outline" size="sm" aria-label={`Cancelar rascunho de ${locationLabel(row.fromLocationId)} para ${locationLabel(row.toLocationId)}`} onClick={() => { setProblem(null); setCancelling(row); }}>Cancelar rascunho</Button> : null}
        </span>
      ) : (row.status === "cancelada" && row.cancelReason ? <span className="text-sm text-muted-foreground">{row.cancelReason}</span> : null)),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Situação" className="w-full sm:w-48">
          <NativeSelect value={status} onChange={(event) => { setStatus(event.target.value as "" | TransferStatus); setPage(1); }}>
            <option value="">Todas</option>
            <option value="rascunho">Rascunho</option>
            <option value="concluida">Concluída</option>
            <option value="cancelada">Cancelada</option>
          </NativeSelect>
        </Field>
        {canCreate ? <Button type="button" className="sm:ml-auto" onClick={() => setCreating(true)}>Nova transferência</Button> : null}
      </div>

      <DataTable
        label="Transferências"
        columns={columns}
        rows={data.items}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhuma transferência" description="Mova estoque entre depósitos com “Nova transferência”: sai de um depósito e entra no outro na mesma hora." {...(canCreate ? { action: { label: "Fazer a primeira transferência", onClick: () => setCreating(true) } } : {})} />}
      />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={setPage} />

      {creating ? <TransferDialog open onOpenChange={(open) => { if (!open) setCreating(false); }} /> : null}
      {resuming ? <TransferDialog open draft={resuming} onOpenChange={(open) => { if (!open) setResuming(null); }} /> : null}
      {linkedId && linkedDraft ? <TransferDialog open draft={linkedDraft} onOpenChange={(open) => { if (!open) closeLinked(); }} /> : null}
      {linkedId && !linkedDraft ? (
        <SidePanel
          open
          onOpenChange={(open) => { if (!open) closeLinked(); }}
          title="Transferência"
        >
          {linked.isPending ? <p role="status" className="text-sm text-muted-foreground">Carregando a transferência…</p> : null}
          {linked.isError ? <InlineError>{inventoryErrorInfo(linked.error).message}</InlineError> : null}
          {linked.data ? <TransferDetailView detail={linked.data} locationLabel={locationLabel} /> : null}
        </SidePanel>
      ) : null}
      <ReasonDialog
        open={cancelling !== null}
        onOpenChange={(open) => { if (!open) setCancelling(null); }}
        title="Cancelar este rascunho?"
        description={<span>Nada sai do estoque: o rascunho só deixa de valer. O motivo fica registrado.</span>}
        minLength={3}
        confirmLabel="Sim, cancelar"
        pendingLabel="Cancelando…"
        pending={cancel.isPending}
        error={problem}
        destructive
        onSubmit={(reason) => {
          if (!cancelling) return;
          setProblem(null);
          cancel.mutate({ id: cancelling.id, reason }, {
            onSuccess: () => { toast.success("Rascunho cancelado."); setCancelling(null); },
            onError: (error) => setProblem(inventoryErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
