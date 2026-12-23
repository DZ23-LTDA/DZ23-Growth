import { useState } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { inventoryErrorInfo, type BillOfMaterials, type ProductionOrder, type ProductionStatus } from "./api";
import { BomEditor } from "./BomEditor";
import { formatDateTimeBR, formatDay, formatMoney, formatQty, PRODUCTION_STATUS_LABELS as STATUS_LABELS } from "./format";
import { useBoms, useCancelProduction, useLocationLabel, useProductionOrders, useProductNames, useProductUnits } from "./hooks";
import { factorText } from "./indicators-format";
import { NativeSelect, Pager, QueryProblem } from "./parts";
import { ProductionOrderDialog } from "./ProductionOrderDialog";

const PAGE_SIZE = 50;
/** Link combinado com o extrato (F2): `?aba=producao&ordem=<id>` abre a ordem de produção pelo id. */
const LINK_PARAM = "ordem";

/** Fichas técnicas por versão (vigência) com "Nova versão" para quem edita o estoque. */
function BomsSection() {
  const { can } = useAccess();
  const canEdit = can("inventory", "edit");
  const [page, setPage] = useState(1);
  const [editing, setEditing] = useState<{ base?: BillOfMaterials } | null>(null);
  const query = useBoms({ page, pageSize: PAGE_SIZE });
  const productName = useProductNames();
  const unitOf = useProductUnits();

  const columns: Array<DataTableColumn<BillOfMaterials>> = [
    { id: "produto", header: "Produto pronto", cell: (row) => productName(row.productId) },
    { id: "versao", header: "Versão", cell: (row) => `Versão ${row.version}` },
    { id: "vigencia", header: "Vigência", cell: (row) => (row.validTo ? `${formatDay(row.validFrom)} a ${formatDay(row.validTo)}` : `Desde ${formatDay(row.validFrom)}`) },
    {
      id: "componentes", header: "Componentes (por unidade)",
      cell: (row) => (
        <ul className="space-y-0.5">
          {row.items.map((item) => <li key={item.id}>{`${productName(item.productId)}: ${factorText(item.factor4)}${unitOf(item.productId) ? ` ${unitOf(item.productId)}` : ""}`}</li>)}
        </ul>
      ),
    },
    ...(canEdit ? [{
      id: "acoes", header: "Ações",
      cell: (row: BillOfMaterials) => (
        <Button type="button" variant="outline" size="sm" aria-label={`Nova versão da ficha de ${productName(row.productId)}`} onClick={() => setEditing({ base: row })}>Nova versão</Button>
      ),
    } satisfies DataTableColumn<BillOfMaterials>] : []),
  ];

  return (
    <section aria-labelledby="fichas-tecnicas" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="fichas-tecnicas" className="text-lg font-semibold">Fichas técnicas</h2>
        {canEdit ? <Button type="button" variant="outline" onClick={() => setEditing({})}>Nova ficha técnica</Button> : null}
      </div>
      {query.isPending || (query.isError && !query.data) || !query.data ? <QueryProblem query={query} loading="Carregando as fichas técnicas…" /> : (
        <>
          <DataTable
            label="Fichas técnicas"
            columns={columns}
            rows={query.data.items}
            getRowId={(row) => row.id}
            state="ready"
            emptyState={(
              <ScreenState
                kind="empty"
                headingLevel="h2"
                title="Nenhuma ficha técnica"
                description="A ficha técnica diz o que cada produto pronto consome. Cadastre a ficha antes de produzir."
                {...(canEdit ? { action: { label: "Cadastrar a primeira ficha", onClick: () => setEditing({}) } } : {})}
              />
            )}
          />
          <Pager page={query.data.page} pageSize={query.data.pageSize || PAGE_SIZE} total={query.data.total} onPage={setPage} />
        </>
      )}
      {editing ? <BomEditor open base={editing.base} onOpenChange={(open) => { if (!open) setEditing(null); }} /> : null}
    </section>
  );
}

/**
 * F5-F3 — aba Produção: ordens de produção (rascunho → prévia → conclusão com o custo real do servidor) e fichas técnicas
 * por versão. O link do extrato (`?ordem=<id>`) abre a ordem pelo id.
 */
export function ProductionTab() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canCreate = can("inventory", "create");
  const canDelete = can("inventory", "delete");
  const [status, setStatus] = useState<"" | ProductionStatus>("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<ProductionOrder | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const linkedId = params.get(LINK_PARAM);
  const shownId = opened ?? linkedId;

  const query = useProductionOrders({ ...(status ? { status } : {}), page, pageSize: PAGE_SIZE });
  const cancel = useCancelProduction();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  const locationLabel = useLocationLabel();

  const closeOrder = () => {
    setOpened(null);
    if (linkedId) setParams((current) => { const next = new URLSearchParams(current); next.delete(LINK_PARAM); return next; }, { replace: true });
  };

  const costVisible = query.data?.costVisible === true;
  const columns: Array<DataTableColumn<ProductionOrder>> = [
    { id: "data", header: "Data", cell: (row) => formatDateTimeBR(row.completedAt ?? row.createdAt, companyZone) },
    { id: "produto", header: "Produto", cell: (row) => productName(row.productId) },
    { id: "quantidade", header: "Quantidade", className: "tabular-nums", cell: (row) => formatQty(row.qtyMilli, unitOf(row.productId)) },
    { id: "deposito", header: "Depósito", cell: (row) => locationLabel(row.locationId) },
    {
      id: "situacao", header: "Situação",
      cell: (row) => <Badge variant={row.status === "concluida" ? "default" : row.status === "rascunho" ? "secondary" : "outline"}>{STATUS_LABELS[row.status]}</Badge>,
    },
    ...(costVisible ? [{
      id: "custo", header: "Custo real", className: "text-right tabular-nums",
      cell: (row: ProductionOrder) => (row.status === "concluida" && typeof row.outputValueCents === "number" ? formatMoney(row.outputValueCents) : "—"),
    } satisfies DataTableColumn<ProductionOrder>] : []),
    {
      id: "acoes", header: "Ações",
      cell: (row) => (
        <span className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={`${row.status === "rascunho" && canCreate ? "Continuar" : "Abrir"} produção de ${productName(row.productId)}`} onClick={() => setOpened(row.id)}>
            {row.status === "rascunho" && canCreate ? "Continuar" : "Abrir"}
          </Button>
          {row.status === "rascunho" && canDelete ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Cancelar rascunho de produção de ${productName(row.productId)}`} onClick={() => { setProblem(null); setCancelling(row); }}>Cancelar</Button>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-8">
      <section aria-labelledby="ordens-producao" className="space-y-3">
        <div className="flex flex-wrap items-end gap-3">
          <h2 id="ordens-producao" className="w-full text-lg font-semibold">Ordens de produção</h2>
          <Field label="Situação" className="w-full sm:w-48">
            <NativeSelect value={status} onChange={(event) => { setStatus(event.target.value as "" | ProductionStatus); setPage(1); }}>
              <option value="">Todas</option>
              {(Object.keys(STATUS_LABELS) as ProductionStatus[]).map((value) => <option key={value} value={value}>{STATUS_LABELS[value]}</option>)}
            </NativeSelect>
          </Field>
          {canCreate ? <Button type="button" className="sm:ml-auto" onClick={() => setCreating(true)}>Nova ordem de produção</Button> : null}
        </div>
        {query.isPending || (query.isError && !query.data) || !query.data ? <QueryProblem query={query} loading="Carregando as ordens de produção…" /> : (
          <>
            <DataTable
              label="Ordens de produção"
              columns={columns}
              rows={query.data.items}
              getRowId={(row) => row.id}
              state="ready"
              emptyState={(
                <ScreenState
                  kind="empty"
                  headingLevel="h2"
                  title="Nenhuma ordem de produção"
                  description="Produza com “Nova ordem de produção”: os componentes saem do estoque e o produto pronto entra, com o custo calculado pelo servidor."
                  {...(canCreate ? { action: { label: "Fazer a primeira produção", onClick: () => setCreating(true) } } : {})}
                />
              )}
            />
            <Pager page={query.data.page} pageSize={query.data.pageSize || PAGE_SIZE} total={query.data.total} onPage={setPage} />
          </>
        )}
      </section>

      <BomsSection />

      {creating ? <ProductionOrderDialog open onOpenChange={(open) => { if (!open) setCreating(false); }} /> : null}
      {shownId ? <ProductionOrderDialog open orderId={shownId} onOpenChange={(open) => { if (!open) closeOrder(); }} /> : null}
      <ReasonDialog
        open={cancelling !== null}
        onOpenChange={(open) => { if (!open) setCancelling(null); }}
        title="Cancelar este rascunho de produção?"
        description={<span>Nada sai nem entra no estoque: o rascunho só deixa de valer. O motivo fica registrado.</span>}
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
            onSuccess: () => { toast.success("Rascunho de produção cancelado."); setCancelling(null); },
            onError: (error) => setProblem(inventoryErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
