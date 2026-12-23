import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { inventoryErrorInfo, type BlockRow } from "./api";
import { formatDateTimeBR, formatQty } from "./format";
import { HoldDialog } from "./HoldDialog";
import { useBlocks, useLocationLabel, useLotCode, useProductNames, useProductUnits, useReleaseBlock } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { Pager, QueryProblem } from "./parts";

const PAGE_SIZE = 50;

/** F5-F2 — bloqueios: tiram a quantidade do disponível, com o motivo; quem aprova libera (uma vez só), com outro motivo. */
export function BlocksPanel() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canBlock = can("inventory", "edit");
  const canRelease = can("inventory", "approve");
  const [onlyOpen, setOnlyOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [releasing, setReleasing] = useState<BlockRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const keys = useAttemptKey("bloqueio-liberacao");

  const query = useBlocks({ open: onlyOpen, page, pageSize: PAGE_SIZE });
  const release = useReleaseBlock();
  const productName = useProductNames();
  const locationLabel = useLocationLabel();
  const lotCode = useLotCode();
  const unitOf = useProductUnits();
  // FIX-O7 G-15: depósito e lote no nome do botão (o mesmo produto em dois depósitos ou lotes não repete o nome).
  const whereOf = (row: BlockRow) => (row.lotId ? `${locationLabel(row.locationId)} · lote ${lotCode(row.lotId)}` : locationLabel(row.locationId));

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os bloqueios…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando os bloqueios…" />;

  const columns: Array<DataTableColumn<BlockRow>> = [
    { id: "produto", header: "Produto", cell: (row) => <span className="font-medium">{productName(row.productId)}</span> },
    { id: "deposito", header: "Depósito", cell: (row) => (row.lotId ? `${locationLabel(row.locationId)} · lote ${lotCode(row.lotId)}` : locationLabel(row.locationId)) },
    { id: "quantidade", header: "Quantidade", className: "text-right tabular-nums", cell: (row) => formatQty(row.qtyMilli, unitOf(row.productId)) },
    { id: "motivo", header: "Motivo", cell: (row) => row.reason },
    { id: "desde", header: "Desde", cell: (row) => formatDateTimeBR(row.createdAt, companyZone) },
    {
      id: "situacao", header: "Situação",
      cell: (row) => (row.release ? (
        <span className="space-y-0.5">
          <span className="block">{`Liberado em ${formatDateTimeBR(row.release.releasedAt, companyZone)}`}</span>
          <span className="block text-xs text-muted-foreground">{row.release.reason}</span>
        </span>
      ) : <Badge variant="destructive">Bloqueado</Badge>),
    },
    {
      id: "acoes", header: "Ações",
      cell: (row) => (!row.release && canRelease ? (
        <Button type="button" variant="outline" size="sm" aria-label={`Liberar bloqueio de ${productName(row.productId)} — ${whereOf(row)}`} onClick={() => { setProblem(null); setReleasing(row); }}>Liberar</Button>
      ) : null),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex min-h-9 items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={onlyOpen} onChange={(event) => { setOnlyOpen(event.target.checked); setPage(1); }} />
          Só bloqueios abertos
        </label>
        {canBlock ? <Button type="button" className="sm:ml-auto" onClick={() => setCreating(true)}>Novo bloqueio</Button> : null}
      </div>
      <DataTable
        label="Bloqueios"
        columns={columns}
        rows={data.items}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhum bloqueio" description="Bloqueie a quantidade de um lote vencido, avariado ou em análise com “Novo bloqueio”: ela sai do disponível até alguém liberar." {...(canBlock ? { action: { label: "Criar o primeiro bloqueio", onClick: () => setCreating(true) } } : {})} />}
      />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={setPage} />
      {creating ? <HoldDialog mode="block" open onOpenChange={(open) => { if (!open) setCreating(false); }} /> : null}
      <ReasonDialog
        open={releasing !== null}
        onOpenChange={(open) => { if (!open) setReleasing(null); }}
        title="Liberar este bloqueio?"
        description={<span>A quantidade volta para o disponível. A liberação vale uma vez só e o motivo fica registrado.</span>}
        minLength={3}
        confirmLabel="Sim, liberar"
        pendingLabel="Liberando…"
        pending={release.isPending}
        error={problem}
        onSubmit={(reason) => {
          if (!releasing) return;
          setProblem(null);
          release.mutate({ id: releasing.id, reason, idempotencyKey: keys.keyFor(`${releasing.id}:${reason}`) }, {
            onSuccess: () => { keys.reset(); toast.success("Bloqueio liberado."); setReleasing(null); },
            onError: (error) => setProblem(inventoryErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
