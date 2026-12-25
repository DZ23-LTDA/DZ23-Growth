import { useId, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { ReasonDialog } from "@/features/reconciliation/ReasonDialog";

import { COUNT_MAX_PRODUCTS, inventoryErrorInfo, type CountStatus, type InventoryCount } from "./api";
import { CountReview } from "./CountReview";
import { CountSheet } from "./CountSheet";
import { formatDateTimeBR, formatMoney, formatQty } from "./format";
import { useCancelCount, useCount, useCounts, useLocationLabel, useLocationOptions, useOpenCount, useProductNames, useProductUnits } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, Pager, ProductPicker, QueryProblem, type ProductChoice } from "./parts";

const PAGE_SIZE = 50;
/** Link combinado com o extrato (F2): `?aba=inventario&contagem=<id>` abre o inventário pelo id. */
const LINK_PARAM = "contagem";

const COUNT_STATUS_LABELS: Readonly<Record<CountStatus, string>> = {
  aberta: "Aberta",
  contando: "Em contagem",
  em_revisao: "Em revisão",
  aprovada: "Aprovada",
  cancelada: "Cancelada",
};

const ACTIVE: readonly CountStatus[] = ["aberta", "contando", "em_revisao"];

/** Novo inventário: depósito, contagem cega (padrão) e motivo. O servidor grava o retrato do saldo na abertura. */
function OpenCountDialog({ onOpenChange, onOpened }: { onOpenChange: (open: boolean) => void; onOpened: (countId: string) => void }) {
  const formId = useId();
  const locations = useLocationOptions();
  const open = useOpenCount();
  const key = useAttemptKey("inventario");
  const [locationId, setLocationId] = useState("");
  const [blind, setBlind] = useState(true);
  const [reason, setReason] = useState("");
  const [partial, setPartial] = useState(false);
  const [chosen, setChosen] = useState<ProductChoice[]>([]);
  const [problem, setProblem] = useState<string | null>(null);

  function addProduct(product: ProductChoice | null) {
    if (!product) return;
    setProblem(null);
    if (chosen.some((item) => item.id === product.id)) return;
    if (chosen.length >= COUNT_MAX_PRODUCTS) return setProblem(`Um inventário parcial conta no máximo ${COUNT_MAX_PRODUCTS} produtos. Para mais, conte o depósito inteiro.`);
    setChosen((current) => [...current, product]);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (open.isPending) return;
    setProblem(null);
    if (!locationId) return setProblem("Escolha o depósito que vai ser contado.");
    if (partial && chosen.length === 0) return setProblem("Escolha ao menos um produto para contar, ou desmarque “Contar só alguns produtos”.");
    const body = {
      locationId, blind,
      ...(partial ? { productIds: chosen.map((item) => item.id) } : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    };
    open.mutate({ idempotencyKey: key.keyFor(JSON.stringify(body)), ...body }, {
      onSuccess: (detail) => { key.reset(); toast.success("Inventário aberto. Pode começar a contar."); onOpened(detail.count.id); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  return (
    <SidePanel
      open
      onOpenChange={onOpenChange}
      title="Novo inventário"
      footer={(
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={open.isPending} aria-busy={open.isPending}>{open.isPending ? "Abrindo…" : "Abrir inventário"}</Button>
        </>
      )}
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <Field label="Depósito">
          <NativeSelect value={locationId} onChange={(event) => setLocationId(event.target.value)}>
            <option value="">Escolha o depósito</option>
            {locations.map((location) => <option key={location.id} value={location.id}>{location.label}</option>)}
          </NativeSelect>
        </Field>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 h-4 w-4" checked={blind} onChange={(event) => setBlind(event.target.checked)} />
          <span>
            <span className="font-medium">Contagem cega</span>
            <span className="block text-muted-foreground">Quem conta não vê o saldo do sistema. Recomendado: evita contar “para bater”.</span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1 h-4 w-4" checked={partial} onChange={(event) => { setPartial(event.target.checked); setProblem(null); }} />
          <span>
            <span className="font-medium">Contar só alguns produtos</span>
            <span className="block text-muted-foreground">{`Inventário parcial: a folha traz só os produtos escolhidos (até ${COUNT_MAX_PRODUCTS}). Sem marcar, conta o depósito inteiro.`}</span>
          </span>
        </label>
        {partial ? (
          <div className="space-y-2">
            <ProductPicker label="Acrescentar produto" value={null} onChange={addProduct} />
            {chosen.length > 0 ? (
              <ul aria-label="Produtos deste inventário" className="space-y-1">
                {chosen.map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-1.5 text-sm">
                    <span className="min-w-0 break-words">{item.name}</span>
                    <Button type="button" variant="outline" size="sm" aria-label={`Tirar ${item.name} do inventário`} onClick={() => setChosen((current) => current.filter((other) => other.id !== item.id))}>
                      Tirar
                    </Button>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-muted-foreground">Nenhum produto escolhido ainda.</p>}
          </div>
        ) : null}
        <Field label="Motivo (opcional)">
          <Input value={reason} maxLength={500} onChange={(event) => setReason(event.target.value)} />
        </Field>
        <p className="text-sm text-muted-foreground">O sistema guarda o saldo deste momento. Venda feita durante a contagem não vira falta.</p>
        <InlineError>{problem}</InlineError>
      </form>
    </SidePanel>
  );
}

/** Inventário aprovado ou cancelado: o que foi contado e, para quem vê custo, os valores REAIS do ajuste. */
function CountSummary({ count, costVisible }: { count: InventoryCount; costVisible: boolean }) {
  const companyZone = useCompanyZone();
  const productName = useProductNames();
  const unitOf = useProductUnits();
  return (
    <div className="space-y-3 text-sm">
      {count.status === "cancelada" ? <p>{`Cancelado${count.cancelReason ? `: ${count.cancelReason}` : "."} Nada foi ajustado.`}</p> : null}
      {count.status === "aprovada" ? <p>{`Aprovado em ${formatDateTimeBR(count.approvedAt, companyZone)}. O estoque foi ajustado ao que foi contado.`}</p> : null}
      {count.status === "aprovada" && costVisible && typeof count.approvedShortageCents === "number" ? (
        <p className="tabular-nums">{`Falta lançada: ${formatMoney(count.approvedShortageCents)} · Sobra lançada: ${formatMoney(count.approvedSurplusCents ?? 0)}`}</p>
      ) : null}
      <ul aria-label="Itens do inventário" className="space-y-2">
        {count.lines.map((line) => (
          <li key={line.lineId} className="rounded-md border border-border p-2">
            <p className="font-medium">{productName(line.productId)}</p>
            {typeof line.snapshotQtyMilli === "number" ? <p>{`Saldo no sistema: ${formatQty(line.snapshotQtyMilli, unitOf(line.productId))}`}</p> : null}
            <p>{line.countedQtyMilli === null ? "Não contado" : `Contado: ${formatQty(line.countedQtyMilli, unitOf(line.productId))}`}</p>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** O inventário aberto pelo id: a folha (contagem), a revisão (aprovação) ou o resumo, conforme a etapa no servidor. */
function CountDetail({ countId }: { countId: string }) {
  const detail = useCount(countId);
  if (detail.isPending) return <p role="status" className="text-sm text-muted-foreground">Carregando o inventário…</p>;
  if (detail.isError || !detail.data) return <InlineError>{inventoryErrorInfo(detail.error).message}</InlineError>;
  const { count, costVisible } = detail.data;
  if (count.status === "aberta" || count.status === "contando") return <CountSheet countId={countId} />;
  if (count.status === "em_revisao") return <CountReview countId={countId} />;
  return <CountSummary count={count} costVisible={costVisible} />;
}

/**
 * F5-F3 — aba Inventário: inventários do estoque (contagem cega, revisão com as diferenças e aprovação com prévia).
 * O link do extrato (`?contagem=<id>`) abre o inventário pelo id no servidor, esteja ele em que página for.
 */
export function CountsList() {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const canEdit = can("inventory", "edit");
  const canDelete = can("inventory", "delete");
  const [status, setStatus] = useState<"" | CountStatus>("");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<InventoryCount | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const linkedId = params.get(LINK_PARAM);
  const shownId = opened ?? linkedId;

  const query = useCounts({ ...(status ? { status } : {}), page, pageSize: PAGE_SIZE });
  const cancel = useCancelCount();
  const locationLabel = useLocationLabel();

  const closeDetail = () => {
    setOpened(null);
    if (linkedId) setParams((current) => { const next = new URLSearchParams(current); next.delete(LINK_PARAM); return next; }, { replace: true });
  };

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os inventários…" />;
  const data = query.data;
  if (!data) return <QueryProblem query={query} loading="Carregando os inventários…" />;

  const columns: Array<DataTableColumn<InventoryCount>> = [
    { id: "aberto", header: "Aberto em", cell: (row) => formatDateTimeBR(row.openedAt, companyZone) },
    { id: "deposito", header: "Depósito", cell: (row) => locationLabel(row.locationId) },
    { id: "tipo", header: "Contagem", cell: (row) => (row.blind ? "Cega" : "Com saldo à vista") },
    {
      id: "situacao", header: "Situação",
      cell: (row) => <Badge variant={row.status === "cancelada" ? "outline" : row.status === "aprovada" ? "default" : "secondary"}>{COUNT_STATUS_LABELS[row.status]}</Badge>,
    },
    { id: "itens", header: "Itens", cell: (row) => `${row.lines.filter((line) => line.counted).length} de ${row.lines.length} contados` },
    {
      id: "acoes", header: "Ações",
      cell: (row) => (
        <span className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={`Abrir inventário de ${locationLabel(row.locationId)}`} onClick={() => setOpened(row.id)}>Abrir</Button>
          {canDelete && ACTIVE.includes(row.status) ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Cancelar inventário de ${locationLabel(row.locationId)}`} onClick={() => { setProblem(null); setCancelling(row); }}>Cancelar</Button>
          ) : null}
        </span>
      ),
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Situação" className="w-full sm:w-48">
          <NativeSelect value={status} onChange={(event) => { setStatus(event.target.value as "" | CountStatus); setPage(1); }}>
            <option value="">Todas</option>
            {(Object.keys(COUNT_STATUS_LABELS) as CountStatus[]).map((value) => <option key={value} value={value}>{COUNT_STATUS_LABELS[value]}</option>)}
          </NativeSelect>
        </Field>
        {canEdit ? <Button type="button" className="sm:ml-auto" onClick={() => setCreating(true)}>Novo inventário</Button> : null}
      </div>

      <DataTable
        label="Inventários"
        columns={columns}
        rows={data.items}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhum inventário"
            description="Conte o que há no depósito com “Novo inventário”: a diferença para o sistema vira ajuste só depois de aprovada."
            {...(canEdit ? { action: { label: "Abrir o primeiro inventário", onClick: () => setCreating(true) } } : {})}
          />
        )}
      />
      <Pager page={data.page} pageSize={data.pageSize || PAGE_SIZE} total={data.total} onPage={setPage} />

      {creating ? <OpenCountDialog onOpenChange={(open) => { if (!open) setCreating(false); }} onOpened={(countId) => { setCreating(false); setOpened(countId); }} /> : null}
      {shownId ? (
        <SidePanel open onOpenChange={(open) => { if (!open) closeDetail(); }} title="Inventário">
          <CountDetail countId={shownId} />
        </SidePanel>
      ) : null}
      <ReasonDialog
        open={cancelling !== null}
        onOpenChange={(open) => { if (!open) setCancelling(null); }}
        title="Cancelar este inventário?"
        description={<span>Nada é ajustado no estoque: o inventário só deixa de valer. O motivo fica registrado.</span>}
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
            onSuccess: () => { toast.success("Inventário cancelado."); setCancelling(null); },
            onError: (error) => setProblem(inventoryErrorInfo(error).message),
          });
        }}
      />
    </div>
  );
}
