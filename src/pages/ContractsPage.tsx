import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";
import { LibraryBig } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CrudTable, StatusPill } from "@/components/common/CrudTable";
import { EntityFormDialog, type FieldDef } from "@/components/common/EntityFormDialog";
import { useContractsHooks, useFinanceHooks } from "@/services/hooks";
import { useEntityCrud } from "@/services/hooks/useEntityCrud";
import type { Contract, ContractStatus } from "@/types/entities";
import { usePageTitle } from "@/hooks/usePageTitle";
import { ContractDetailsDrawer } from "@/components/contracts/ContractDetailsDrawer";

const STATUSES: ContractStatus[] = ["Rascunho", "Enviado", "Assinado", "Recusado", "Cancelado", "Vencido"];
const fmt = (v: number) => new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);
const tone = (s: ContractStatus) => s === "Assinado" ? "green" : s === "Cancelado" || s === "Vencido" ? "red" : s === "Enviado" ? "blue" : "gray";

const fields: FieldDef[] = [
  { name: "title", label: "Título", type: "text", required: true, span: 2 },
  { name: "clientName", label: "Cliente", type: "text", required: true },
  { name: "value", label: "Valor", type: "number", required: true },
  { name: "startDate", label: "Início", type: "date", required: true },
  { name: "endDate", label: "Término", type: "date", required: true },
  { name: "status", label: "Status", type: "select", options: STATUSES.map((s) => ({ value: s, label: s })), required: true, span: 2 },
];

export function ContractsPage() {
  usePageTitle("Contratos");
  const navigate = useNavigate();
  const { items, create, update, remove } = useEntityCrud<Contract>(useContractsHooks);
  const addInvoiceMut = useFinanceHooks.useCreate();
  const addInvoice = (data: Record<string, unknown>) => addInvoiceMut.mutate(data);

  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Contract | null>(null);
  const [detail, setDetail] = useState<Contract | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((i) => {
      const mq = !q || i.title.toLowerCase().includes(q) || i.clientName.toLowerCase().includes(q);
      const ms = statusFilter === "all" || i.status === statusFilter;
      return mq && ms;
    });
  }, [items, search, statusFilter]);

  const invoice = (c: Contract) => {
    addInvoice({
      customer: c.clientName,
      description: `Fatura contrato: ${c.title}`,
      amount: c.value,
      direction: "receber",
      dueAt: new Date(Date.now() + 86400000 * 14).toISOString(),
      status: "aberta",
      origin: "contracts",
      contractId: c.id,
    });
    toast.success("Fatura gerada");
  };

  return (
    <>
      <div className="mb-3 flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          Gere contratos a partir da biblioteca oficial com variáveis e pré-visualização.
        </p>
        <Button variant="outline" size="sm" onClick={() => navigate("/contratos/modelos")}>
          <LibraryBig className="mr-1.5 h-3.5 w-3.5" /> Biblioteca de modelos
        </Button>
      </div>
      <CrudTable<Contract>
        title="Contratos"
        description="Modelos, geração e acompanhamento de assinatura."
        items={filtered}
        search={search}
        onSearchChange={setSearch}
        searchPlaceholder="Buscar por título ou cliente"
        isFiltered={search.trim().length > 0 || statusFilter !== "all"}
        emptyTitle="Nenhum contrato cadastrado"
        emptyDescription="Cadastre contratos para acompanhar vigência, partes e status."
        createLabel="Novo contrato"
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
        onDelete={(i) => remove(i.id)}
        extraActions={(i) => (
          <>
            <Button size="sm" variant="ghost" onClick={() => setDetail(i)}>Detalhes</Button>
            <Button size="sm" variant="ghost" onClick={() => invoice(i)}>Faturar</Button>
          </>
        )}
        columns={[
          { key: "t", header: "Título", render: (i) => <span className="font-medium">{i.title}</span> },
          { key: "c", header: "Cliente", render: (i) => i.clientName },
          { key: "v", header: "Valor", render: (i) => fmt(i.value) },
          { key: "p", header: "Período", render: (i) => `${i.startDate} → ${i.endDate}` },
          { key: "s", header: "Status", render: (i) => <StatusPill tone={tone(i.status)}>{i.status}</StatusPill> },
        ]}
      />
      <EntityFormDialog
        open={open} onOpenChange={setOpen}
        title={editing ? "Editar contrato" : "Novo contrato"}
        fields={fields}
        initial={editing ?? { status: "Rascunho", value: 0 }}
        onSubmit={(v) => {
          const data = {
            title: String(v.title ?? ""),
            clientName: String(v.clientName ?? ""),
            value: Number(v.value ?? 0),
            startDate: String(v.startDate ?? ""),
            endDate: String(v.endDate ?? ""),
            status: (v.status as ContractStatus) ?? "Rascunho",
          };
          if (editing) { update(editing.id, data); toast.success("Contrato atualizado"); }
          else { create(data); toast.success("Contrato criado"); }
        }}
      />
      <ContractDetailsDrawer
        contract={detail}
        onClose={() => setDetail(null)}
        onPatch={(id, patch) => {
          update(id, patch);
          setDetail((d) => (d && d.id === id ? { ...d, ...patch } : d));
        }}
      />
    </>
  );
}
