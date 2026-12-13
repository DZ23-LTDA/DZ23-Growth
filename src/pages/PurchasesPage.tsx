import { useMemo, useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CrudTable, StatusPill } from "@/components/common/CrudTable";
import { EntityFormDialog, type FieldDef } from "@/components/common/EntityFormDialog";
import { type PurchaseOrder, type PurchaseStatus, type PurchaseEvent } from "@/stores/purchasesStore";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { usePartyClients } from "@/features/parties/lookups";
import { isoDateFromToday, useCreatePurchasePayable, type PurchasePayableInput } from "@/features/finance/purchase-payable";
import { useCatalogProducts } from "@/features/catalog/lookups";
import { usePurchasesHooks } from "@/services/hooks";
import { useRegisterMovement } from "@/services/hooks/useInventory";
import { useAccess } from "@/features/access/useAccess";
import { FISCAL_RECEIVED_PATH } from "@/features/fiscal/paths";

const STATUSES: PurchaseStatus[] = ["Rascunho", "Enviado", "Recebido", "Cancelado"];
const tone = (s: PurchaseStatus) => s === "Recebido" ? "green" : s === "Cancelado" ? "red" : s === "Enviado" ? "blue" : "gray";
const fmt = (v: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);
const now = () => new Date().toISOString();

export function PurchasesPage() {
  usePageTitle("Compras");
  const listQuery = usePurchasesHooks.useList();
  const { data: itemsData = [], isLoading } = listQuery;
  const { can } = useAccess();
  const items = itemsData as PurchaseOrder[];
  const createPurchaseMutation = usePurchasesHooks.useCreate();
  const createPurchase = Object.assign(
    (data: Partial<PurchaseOrder>) => createPurchaseMutation.mutate(data),
    createPurchaseMutation,
  );
  const updatePurchaseMutation = usePurchasesHooks.useUpdate();
  const updatePurchase = Object.assign(
    (id: string, patch: Partial<PurchaseOrder>) => updatePurchaseMutation.mutate({ id, patch }),
    updatePurchaseMutation,
  );
  const removePurchaseMutation = usePurchasesHooks.useRemove();
  const removePurchase = Object.assign((id: string) => removePurchaseMutation.mutate(id), removePurchaseMutation);

  // F1-FIX9: listas do formulário só para quem as vê (um 403 abria o aviso global "Acesso restrito").
  // F2-I4: o fornecedor vinculado vem do cadastro de fornecedores (`/api/parties?role=supplier`) e o
  // produto do catálogo novo (`/api/catalog/items`).
  const { data: suppliers = [] } = usePartyClients("supplier", { enabled: can("suppliers") });
  const { data: products = [] } = useCatalogProducts({ enabled: can("products"), type: ["produto", "kit"] });
  const createPayable = useCreatePurchasePayable();
  const payableOf = (p: PurchaseOrder): PurchasePayableInput => ({
    purchaseId: p.id,
    number: p.number,
    productName: p.productName,
    ...(p.supplierId ? { supplierId: p.supplierId } : {}),
    totalCents: Math.round(p.quantity * p.unitCost * 100),
    dueDate: isoDateFromToday(14),
    competenceDate: isoDateFromToday(0),
  });
  const registerMovement = useRegisterMovement();

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<PurchaseOrder | null>(null);
  const [timelineOf, setTimelineOf] = useState<PurchaseOrder | null>(null);

  // F1-G3: a paleta abre o pedido achado (`?registro=`); o menu "Novo" pede o formulário (`?novo=1`).
  useRecordFromUrl({
    records: items,
    ready: !isLoading,
    onOpen: (order) => { setEditing(order); setOpen(true); },
    onCreate: () => { setEditing(null); setOpen(true); },
    createResource: "purchases",
  });

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => {
      const mq = !q || i.number.toLowerCase().includes(q) || i.supplier.toLowerCase().includes(q);
      const ms = statusFilter === "all" || i.status === statusFilter;
      return mq && ms;
    });
  }, [items, search, statusFilter]);

  const appendTimeline = (p: PurchaseOrder, e: PurchaseEvent, patch: Partial<PurchaseOrder> = {}) => {
    updatePurchase.mutate({ id: p.id, patch: { ...patch, timeline: [...(p.timeline ?? []), e] } });
  };

  const approve = async (p: PurchaseOrder) => {
    const total = p.quantity * p.unitCost;
    let inv: { id: string };
    try {
      inv = await createPayable.mutateAsync(payableOf(p));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível gerar a conta a pagar. Tente de novo.");
      return;
    }
    appendTimeline(p, { at: now(), kind: "finance", message: `Conta a pagar criada (${fmt(total)})` }, {
      status: "Enviado",
      approvedAt: now(),
      invoiceId: inv.id,
    });
    toast.success("Compra aprovada — conta a pagar gerada");
  };

  const receive = async (p: PurchaseOrder) => {
    // Primeiro a conta a pagar (se ainda não havia): se o financeiro recusar, o estoque não se mexe.
    let extraPatch: Partial<PurchaseOrder> = { status: "Recebido", receivedAt: now() };
    let invMsg = "Sem produto vinculado — estoque não movimentado";
    if (p.productId) invMsg = `Entrada de ${p.quantity} un no estoque`;
    if (!p.invoiceId) {
      let inv: { id: string };
      try {
        inv = await createPayable.mutateAsync(payableOf(p));
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Não foi possível gerar a conta a pagar. Tente de novo.");
        return;
      }
      extraPatch = { ...extraPatch, invoiceId: inv.id };
    }
    if (p.productId) {
      // F2-I4: o saldo sobe pela movimentação de entrada (o servidor grava o estoque). Antes a tela
      // também regravava `stock` no produto antigo, contando a entrada duas vezes.
      registerMovement.mutate({
        productId: p.productId,
        type: "entrada",
        quantity: p.quantity,
        reason: `Recebimento compra ${p.number}`,
        reference: p.id,
      });
    }
    updatePurchase.mutate({
      id: p.id,
      patch: {
        ...extraPatch,
        timeline: [
          ...(p.timeline ?? []),
          { at: now(), kind: "inventory", message: invMsg },
          { at: now(), kind: "received", message: "Compra recebida" },
        ],
      },
    });
    toast.success("Compra recebida — estoque e financeiro atualizados");
  };

  const cancel = (p: PurchaseOrder) => {
    appendTimeline(p, { at: now(), kind: "status", message: "Compra cancelada" }, { status: "Cancelado" });
    toast.success("Compra cancelada");
  };

  return (
    <>
      {can("fiscal_received", "view") ? (
        <p className="mb-3 text-sm text-muted-foreground">
          Notas dos fornecedores?{" "}
          <Link to={FISCAL_RECEIVED_PATH} className="font-medium text-primary underline underline-offset-4 focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Notas fiscais recebidas</Link>
        </p>
      ) : null}
      <CrudTable<PurchaseOrder>
        title="Compras"
        description="Pedidos a fornecedores integrados a Financeiro, Estoque e Contatos."
        query={listQuery}
        canCreate={can("purchases", "create")}
        items={filtered}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Buscar por número ou fornecedor"
        isFiltered={search.trim().length > 0 || statusFilter !== "all"}
        emptyTitle="Nenhum pedido de compra registrado"
        emptyDescription="Crie um pedido para acompanhar fornecedores, status e recebimento."
        emptyFilteredTitle="Nenhum resultado para esse filtro"
        createLabel="Novo pedido"
        filters={
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="w-44"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Todos status</SelectItem>
              {STATUSES.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
            </SelectContent>
          </Select>
        }
        onCreate={() => { setEditing(null); setOpen(true); }}
        onEdit={(i) => { setEditing(i); setOpen(true); }}
        onDelete={(i) => removePurchase.mutate(i.id)}
        extraActions={(i) => (
          <>
            <Button size="sm" variant="ghost" onClick={() => setTimelineOf(i)}>Timeline</Button>
            {i.status === "Rascunho" && <Button size="sm" variant="ghost" onClick={() => approve(i)}>Aprovar</Button>}
            {(i.status === "Rascunho" || i.status === "Enviado") && (
              <Button size="sm" variant="ghost" onClick={() => receive(i)}>Receber</Button>
            )}
            {i.status !== "Recebido" && i.status !== "Cancelado" && (
              <Button size="sm" variant="ghost" onClick={() => cancel(i)}>Cancelar</Button>
            )}
          </>
        )}
        columns={[
          { key: "n", header: "Número", render: (i) => <span className="font-mono text-xs">{i.number}</span> },
          { key: "s", header: "Fornecedor", render: (i) => (
            <span className="font-medium">{i.supplier}{i.supplierId && <span className="ml-1 text-xs text-muted-foreground">· vinculado</span>}</span>
          ) },
          { key: "p", header: "Produto", render: (i) => i.productName },
          { key: "q", header: "Qtd", render: (i) => i.quantity },
          { key: "t", header: "Total", render: (i) => fmt(i.quantity * i.unitCost) },
          { key: "st", header: "Status", render: (i) => <StatusPill tone={tone(i.status)}>{i.status}</StatusPill> },
        ]}
      />

      <EntityFormDialog
        open={open} onOpenChange={setOpen}
        formKey={editing ? `compras:editar:${editing.id}` : "compras:novo"}
        title={editing ? "Editar pedido" : "Novo pedido"}
        fields={[
          { name: "number", label: "Número", type: "text", required: true },
          { name: "supplierId", label: "Fornecedor (cadastro)", type: "select",
            options: [{ value: "", label: "— livre —" }, ...suppliers.map((c) => ({ value: c.id, label: `${c.company ?? c.name}` }))] },
          { name: "supplier", label: "Fornecedor (nome livre)", type: "text", required: true },
          { name: "productId", label: "Produto (vincular)", type: "select",
            options: [{ value: "", label: "— livre —" }, ...products.map((p) => ({ value: p.id, label: p.name }))] },
          { name: "productName", label: "Produto (nome livre)", type: "text", required: true },
          { name: "quantity", label: "Quantidade", type: "number", required: true },
          { name: "unitCost", label: "Custo unitário", type: "number", required: true },
          { name: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: s })), required: true },
        ] as FieldDef[]}
        initial={editing ?? { status: "Rascunho", quantity: 1, unitCost: 0 }}
        onSubmit={(v) => {
          const supplierId = (v.supplierId as string) || undefined;
          const productId = (v.productId as string) || undefined;
          const linkedSupplier = supplierId ? suppliers.find((c) => c.id === supplierId) : null;
          const linkedProduct = productId ? products.find((p) => p.id === productId) : null;
          const data: Omit<PurchaseOrder, "id" | "createdAt"> = {
            number: String(v.number ?? ""),
            supplier: linkedSupplier?.company ?? linkedSupplier?.name ?? String(v.supplier ?? ""),
            supplierId,
            productName: linkedProduct?.name ?? String(v.productName ?? ""),
            productId,
            quantity: Number(v.quantity ?? 0),
            unitCost: Number(v.unitCost ?? 0),
            status: (v.status as PurchaseStatus) ?? "Rascunho",
          };
          if (editing) {
            updatePurchase.mutate({
              id: editing.id,
              patch: {
                ...data,
                timeline: [...(editing.timeline ?? []), { at: now(), kind: "note", message: "Pedido atualizado" }],
              },
            });
            toast.success("Pedido atualizado");
          } else {
            createPurchase.mutate({ ...data, timeline: [{ at: now(), kind: "created", message: "Pedido criado" }] });
            toast.success("Pedido criado");
          }
        }}
      />

      <Dialog open={!!timelineOf} onOpenChange={(o) => !o && setTimelineOf(null)}>
        <DialogContent>
          <DialogHeader><DialogTitle>Timeline · {timelineOf?.number}</DialogTitle></DialogHeader>
          <div className="space-y-2 max-h-96 overflow-auto">
            {(timelineOf?.timeline ?? []).length === 0 && (
              <p className="text-sm text-muted-foreground">Nenhum evento registrado.</p>
            )}
            {(timelineOf?.timeline ?? []).map((e, idx) => (
              <div key={idx} className="rounded-md border p-2 text-sm">
                <div className="text-xs text-muted-foreground">{new Date(e.at).toLocaleString("pt-BR")} · {e.kind}</div>
                <div>{e.message}</div>
              </div>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
