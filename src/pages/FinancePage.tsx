import { useId, useMemo, useState } from "react";
import { Check, Mail, MessageCircle, Plus, Trash2, XCircle, TrendingUp, TrendingDown, Wallet, AlertTriangle, Search, Eye } from "lucide-react";
import { toast } from "sonner";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import { EmptyState } from "@/components/common/EmptyState";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  useFinance,
  useCreateFinanceItem,
  useUpdateFinanceItem,
  useDeleteFinanceItem,
  useSetInvoiceStatus,
  useSendCharge,
} from "@/services/hooks/useFinance";
import type { Invoice, InvoiceDirection, InvoiceStatus } from "@/services/finance.service";
import { useFinanceMeta, withCostCenterId } from "@/services/finance.service";
import { InvoiceDetailsDrawer } from "@/components/finance/InvoiceDetailsDrawer";
import { usePageTitle } from "@/hooks/usePageTitle";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { formatFinanceDueDate } from "@/lib/date-fields";
import { chaveDoMes, hojeLocal, mesDoVencimento } from "@/lib/date-br";
import { SaleOriginLink } from "@/features/sales-reports/SaleLinks";
import { saleDocumentHref, saleOriginOf } from "@/features/sales-reports/api";
import { Link } from "react-router";

const STATUS_LABEL: Record<InvoiceStatus, string> = {
  rascunho: "Rascunho",
  aberta: "Aberta",
  paga: "Paga",
  vencida: "Vencida",
  cancelada: "Cancelada",
};

const STATUS_VARIANT: Record<InvoiceStatus, "default" | "secondary" | "destructive" | "outline"> = {
  rascunho: "outline",
  aberta: "secondary",
  paga: "default",
  vencida: "destructive",
  cancelada: "outline",
};

const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dirOf = (i: Invoice): InvoiceDirection => i.direction ?? "receber";

export function FinancePage() {
  usePageTitle("Financeiro");
  const financeQuery = useFinance();
  const { data: invoices = [], isLoading } = financeQuery;
  const { can } = useAccess();
  const canCreateReceivable = can("finance_receivables", "create");
  const canCreatePayable = can("finance_payables", "create");
  // F2-FIX5: editar/excluir só aparecem para quem pode; o servidor continua sendo quem decide.
  const canEditReceivable = can("finance_receivables", "edit");
  const canDeleteReceivable = can("finance_receivables", "delete");
  const canEditPayable = can("finance_payables", "edit");
  const canDeletePayable = can("finance_payables", "delete");
  const createM = useCreateFinanceItem();
  const updateM = useUpdateFinanceItem();
  const removeM = useDeleteFinanceItem();
  const setStatusM = useSetInvoiceStatus();
  const sendChargeM = useSendCharge();

  const {
    categories,
    costCenters,
    costCenterEntries,
    catalogStatus,
    addCategory,
    removeCategory,
    addCostCenter,
    removeCostCenter,
  } = useFinanceMeta();

  const [tab, setTab] = useState<"dashboard" | "receber" | "pagar" | "cashflow" | "categorias">("dashboard");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<InvoiceStatus | "todas">("todas");
  const [categoryFilter, setCategoryFilter] = useState<string>("todas");
  const [costCenterFilter, setCostCenterFilter] = useState<string>("todos");
  const [periodDays, setPeriodDays] = useState<string>("all");

  const [editing, setEditing] = useState<Invoice | null>(null);
  const [creating, setCreating] = useState<InvoiceDirection | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [detail, setDetail] = useState<Invoice | null>(null);

  // F1-G3: a paleta abre o lançamento achado (`?registro=`); o menu "Novo" pede Nova receita
  // (`?novo=1&tipo=receber`) ou Nova despesa (`?novo=1&tipo=pagar`).
  useRecordFromUrl({
    records: invoices,
    ready: !isLoading,
    onOpen: setDetail,
    onCreate: (variant) => { setEditing(null); setCreating(variant === "pagar" ? "pagar" : "receber"); },
    createResource: (variant) => (variant === "pagar" ? "finance_payables" : "finance_receivables"),
  });

  const applyFilters = (list: Invoice[], direction?: InvoiceDirection) => {
    const q = search.trim().toLowerCase();
    const now = Date.now();
    const days = periodDays === "all" ? Infinity : Number(periodDays);
    return list.filter((i) => {
      if (direction && dirOf(i) !== direction) return false;
      if (statusFilter !== "todas" && i.status !== statusFilter) return false;
      if (categoryFilter !== "todas" && i.category !== categoryFilter) return false;
      if (costCenterFilter !== "todos" && i.costCenter !== costCenterFilter) return false;
      if (days !== Infinity) {
        const delta = (new Date(i.dueAt).getTime() - now) / 86400000;
        if (Math.abs(delta) > days) return false;
      }
      if (q) {
        const hay = `${i.customer} ${i.description} ${i.category ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  };

  const kpis = useMemo(() => {
    const rec = invoices.filter((i) => dirOf(i) === "receber");
    const pag = invoices.filter((i) => dirOf(i) === "pagar");
    const sum = (arr: Invoice[]) => arr.reduce((s, i) => s + i.amount, 0);
    const received = sum(rec.filter((i) => i.status === "paga"));
    const openReceivable = sum(rec.filter((i) => i.status === "aberta"));
    const overdueReceivable = sum(rec.filter((i) => i.status === "vencida"));
    const openPayable = sum(pag.filter((i) => i.status === "aberta"));
    const paidOut = sum(pag.filter((i) => i.status === "paga"));
    const overduePayable = sum(pag.filter((i) => i.status === "vencida"));
    const forecast30 = sum(
      rec.filter((i) => {
        if (i.status !== "aberta") return false;
        const d = (new Date(i.dueAt).getTime() - Date.now()) / 86400000;
        return d >= 0 && d <= 30;
      }),
    );
    return {
      received,
      openReceivable,
      overdueReceivable,
      openPayable,
      paidOut,
      overduePayable,
      forecast30,
      balance: received - paidOut,
    };
  }, [invoices]);

  const cashflow = useMemo(() => {
    const buckets: { label: string; entrada: number; saida: number }[] = [];
    const start = new Date();
    start.setDate(1);
    for (let m = -2; m <= 3; m++) {
      const ref = new Date(start.getFullYear(), start.getMonth() + m, 1);
      const label = ref.toLocaleDateString("pt-BR", { month: "short", year: "2-digit" });
      const entrada = invoices
        .filter((i) => dirOf(i) === "receber" && mesDoVencimento(i.dueAt) === chaveDoMes(ref))
        .reduce((s, i) => s + i.amount, 0);
      const saida = invoices
        .filter((i) => dirOf(i) === "pagar" && mesDoVencimento(i.dueAt) === chaveDoMes(ref))
        .reduce((s, i) => s + i.amount, 0);
      buckets.push({ label, entrada, saida });
    }
    return buckets;
  }, [invoices]);

  const maxFlow = Math.max(1, ...cashflow.map((b) => Math.max(b.entrada, b.saida)));

  return (
    <div className="space-y-6">
      <PageHeader
        title="Financeiro"
        description="Contas a receber, a pagar, fluxo de caixa e integração com CRM, contratos e tarefas."
        actions={canCreatePayable || canCreateReceivable ? (
          <>
            {canCreatePayable ? (
              <Button variant="outline" onClick={() => setCreating("pagar")}>
                <Plus className="h-4 w-4" /> Conta a pagar
              </Button>
            ) : null}
            {canCreateReceivable ? (
              <Button onClick={() => setCreating("receber")}>
                <Plus className="h-4 w-4" /> Conta a receber
              </Button>
            ) : null}
          </>
        ) : undefined}
      />

      <ScreenBody
        query={financeQuery}
        loadingTitle="Carregando lançamentos…"
        isEmpty={(data) => Array.isArray(data) && data.length === 0}
        keepContentWhenEmpty
        empty={{
          title: "Nenhum lançamento ainda",
          description: "Lance a primeira conta a receber ou a pagar para ver o fluxo de caixa.",
          action: canCreateReceivable
            ? { label: "Lançar conta a receber", onClick: () => setCreating("receber") }
            : canCreatePayable
              ? { label: "Lançar conta a pagar", onClick: () => setCreating("pagar") }
              : undefined,
        }}
      >
      <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)}>
        <TabsList className="grid w-full grid-cols-5 md:w-auto">
          <TabsTrigger value="dashboard">Visão geral</TabsTrigger>
          <TabsTrigger value="receber">A receber</TabsTrigger>
          <TabsTrigger value="pagar">A pagar</TabsTrigger>
          <TabsTrigger value="cashflow">Fluxo de caixa</TabsTrigger>
          <TabsTrigger value="categorias">Categorias</TabsTrigger>
        </TabsList>

        {/* DASHBOARD */}
        <TabsContent value="dashboard" className="space-y-4 pt-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi label="Recebido" value={kpis.received} icon={<TrendingUp className="h-4 w-4 text-success" />} tone="positive" />
            <Kpi label="A receber (aberto)" value={kpis.openReceivable} icon={<Wallet className="h-4 w-4" />} />
            <Kpi label="Vencido a receber" value={kpis.overdueReceivable} icon={<AlertTriangle className="h-4 w-4 text-destructive" />} tone="negative" />
            <Kpi label="Previsto (30d)" value={kpis.forecast30} icon={<Wallet className="h-4 w-4" />} />
            <Kpi label="Pago" value={kpis.paidOut} icon={<TrendingDown className="h-4 w-4" />} />
            <Kpi label="A pagar (aberto)" value={kpis.openPayable} icon={<Wallet className="h-4 w-4" />} />
            <Kpi label="Vencido a pagar" value={kpis.overduePayable} icon={<AlertTriangle className="h-4 w-4 text-destructive" />} tone="negative" />
            <Kpi label="Saldo (recebido − pago)" value={kpis.balance} icon={<Wallet className="h-4 w-4" />} tone={kpis.balance >= 0 ? "positive" : "negative"} />
          </div>

          <Card>
            <CardContent className="p-5">
              <p className="text-sm font-medium mb-3">Fluxo de caixa · próximos meses</p>
              {isLoading ? (
                <Skeleton className="h-40 w-full" />
              ) : (
                <div className="space-y-3">
                  {cashflow.map((b) => (
                    <div key={b.label} className="space-y-1">
                      <div className="flex justify-between text-xs text-muted-foreground">
                        <span>{b.label}</span>
                        <span>+{brl(b.entrada)} · −{brl(b.saida)}</span>
                      </div>
                      <div className="flex gap-1 h-2">
                        <div className="bg-emerald-500 rounded-sm" style={{ width: `${(b.entrada / maxFlow) * 50}%` }} />
                        <div className="bg-destructive rounded-sm" style={{ width: `${(b.saida / maxFlow) * 50}%` }} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* A RECEBER */}
        <TabsContent value="receber" className="space-y-3 pt-4">
          <Filters
            search={search} setSearch={setSearch}
            statusFilter={statusFilter} setStatusFilter={setStatusFilter}
            categoryFilter={categoryFilter} setCategoryFilter={setCategoryFilter}
            costCenterFilter={costCenterFilter} setCostCenterFilter={setCostCenterFilter}
            periodDays={periodDays} setPeriodDays={setPeriodDays}
            categories={categories} costCenters={costCenters}
          />
          <InvoiceTable
            isLoading={isLoading}
            items={applyFilters(invoices, "receber")}
            onEdit={canEditReceivable ? setEditing : undefined}
            onDelete={canDeleteReceivable ? setConfirmId : undefined}
            onDetail={setDetail}
            onStatus={(id, status, msg) => setStatusM.mutate({ id, status }, { onSuccess: () => toast.success(msg) })}
            onCharge={(id, channel, name) =>
              sendChargeM.mutate(
                { id, channel },
                {
                  onSuccess: () => toast.success(`Cobranca enviada para ${name} via ${channel}.`),
                  onError: () =>
                    toast.info("Envio de cobranca bloqueado: configure o provider de comunicacao/cobranca no backend."),
                },
              )
            }
          />
        </TabsContent>

        {/* A PAGAR */}
        <TabsContent value="pagar" className="space-y-3 pt-4">
          <Filters
            search={search} setSearch={setSearch}
            statusFilter={statusFilter} setStatusFilter={setStatusFilter}
            categoryFilter={categoryFilter} setCategoryFilter={setCategoryFilter}
            costCenterFilter={costCenterFilter} setCostCenterFilter={setCostCenterFilter}
            periodDays={periodDays} setPeriodDays={setPeriodDays}
            categories={categories} costCenters={costCenters}
          />
          <InvoiceTable
            isLoading={isLoading}
            items={applyFilters(invoices, "pagar")}
            payable
            onEdit={canEditPayable ? setEditing : undefined}
            onDelete={canDeletePayable ? setConfirmId : undefined}
            onDetail={setDetail}
            onStatus={(id, status, msg) => setStatusM.mutate({ id, status }, { onSuccess: () => toast.success(msg) })}
            onCharge={() => toast.message("Envio de cobrança se aplica apenas a contas a receber")}
          />
        </TabsContent>

        {/* CASHFLOW */}
        <TabsContent value="cashflow" className="space-y-3 pt-4">
          <Card>
            <CardContent className="p-5 space-y-4">
              <p className="text-sm font-medium">Entradas vs Saídas</p>
              {cashflow.map((b) => (
                <div key={b.label} className="grid grid-cols-4 gap-3 items-center text-sm">
                  <span className="text-muted-foreground">{b.label}</span>
                  <span className="text-success">+{brl(b.entrada)}</span>
                  <span className="text-destructive">−{brl(b.saida)}</span>
                  <span className={b.entrada - b.saida >= 0 ? "text-success" : "text-destructive"}>
                    = {brl(b.entrada - b.saida)}
                  </span>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        {/* CATEGORIAS */}
        <TabsContent value="categorias" className="space-y-3 pt-4">
          {catalogStatus === "error" && (
            <Card className="border-amber-200 bg-amber-50">
              <CardContent className="flex items-start gap-3 p-4 text-sm text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 text-amber-700" />
                <div>
                  <p className="font-medium">Catálogo financeiro indisponível</p>
                  <p className="text-amber-800">
                    Não foi possível carregar categorias e centros de custo agora. Tente novamente mais tarde.
                  </p>
                </div>
              </CardContent>
            </Card>
          )}
          <div className="grid gap-3 md:grid-cols-2">
          <ListEditor
            title="Categorias"
            items={categories}
            disabled={catalogStatus === "loading" || catalogStatus === "error"}
            onAdd={async (v) => { await addCategory(v); toast.success("Categoria adicionada"); }}
            onRemove={async (v) => { await removeCategory(v); toast.message("Categoria removida"); }}
          />
          <ListEditor
            title="Centros de custo"
            items={costCenters}
            disabled={catalogStatus === "loading" || catalogStatus === "error"}
            onAdd={async (v) => { await addCostCenter(v); toast.success("Centro de custo adicionado"); }}
            onRemove={async (v) => { await removeCostCenter(v); toast.message("Centro de custo removido"); }}
          />
          </div>
        </TabsContent>
      </Tabs>
      </ScreenBody>

      <InvoiceDialog
        open={!!creating || !!editing}
        direction={editing ? dirOf(editing) : (creating ?? "receber")}
        onOpenChange={(v) => { if (!v) { setCreating(null); setEditing(null); } }}
        initial={editing}
        categories={categories}
        costCenters={costCenters}
        onSubmit={(raw) => {
          const data = withCostCenterId(raw, costCenterEntries);
          if (editing) {
            updateM.mutate({ id: editing.id, patch: data }, { onSuccess: () => toast.success("Lançamento atualizado") });
          } else {
            createM.mutate(data, { onSuccess: () => toast.success("Lançamento criado") });
          }
          setCreating(null); setEditing(null);
        }}
      />

      <ConfirmDialog
        open={!!confirmId}
        onOpenChange={(v) => !v && setConfirmId(null)}
        title="Excluir lançamento?"
        destructive
        confirmLabel="Excluir"
        onConfirm={() => { if (confirmId) { removeM.mutate(confirmId, { onSuccess: () => toast.success("Excluído") }); } setConfirmId(null); }}
      />

      <InvoiceDetailsDrawer invoice={detail} onClose={() => setDetail(null)} />
    </div>
  );
}

function Kpi({ label, value, icon, tone = "neutral" }: { label: string; value: number; icon: React.ReactNode; tone?: "positive" | "negative" | "neutral" }) {
  const color = tone === "positive" ? "text-success" : tone === "negative" ? "text-destructive" : "text-foreground";
  return (
    <Card>
      <CardContent className="p-4">
        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>{label}</span>{icon}
        </div>
        <p className={`mt-1 text-xl font-semibold ${color}`}>{brl(value)}</p>
      </CardContent>
    </Card>
  );
}

function Filters(props: {
  search: string; setSearch: (v: string) => void;
  statusFilter: InvoiceStatus | "todas"; setStatusFilter: (v: InvoiceStatus | "todas") => void;
  categoryFilter: string; setCategoryFilter: (v: string) => void;
  costCenterFilter: string; setCostCenterFilter: (v: string) => void;
  periodDays: string; setPeriodDays: (v: string) => void;
  categories: string[]; costCenters: string[];
}) {
  return (
    <div className="flex flex-wrap gap-2 items-center">
      <div className="relative">
        <Search className="absolute left-2 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
        <Input className="h-9 pl-7 w-56" aria-label="Buscar cliente ou descrição" placeholder="Buscar cliente/descrição" value={props.search} onChange={(e) => props.setSearch(e.target.value)} />
      </div>
      <Select value={props.statusFilter} onValueChange={(v) => props.setStatusFilter(v as InvoiceStatus | "todas")}>
        <SelectTrigger className="h-9 w-36" aria-label="Filtrar por situação"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="todas">Todos status</SelectItem>
          {(Object.keys(STATUS_LABEL) as InvoiceStatus[]).map((s) => (
            <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Select value={props.categoryFilter} onValueChange={props.setCategoryFilter}>
        <SelectTrigger className="h-9 w-40" aria-label="Filtrar por categoria"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="todas">Todas categorias</SelectItem>
          {props.categories.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={props.costCenterFilter} onValueChange={props.setCostCenterFilter}>
        <SelectTrigger className="h-9 w-40" aria-label="Filtrar por centro de custo"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="todos">Todos centros</SelectItem>
          {props.costCenters.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
        </SelectContent>
      </Select>
      <Select value={props.periodDays} onValueChange={props.setPeriodDays}>
        <SelectTrigger className="h-9 w-36" aria-label="Filtrar por vencimento"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="all">Todo o período</SelectItem>
          <SelectItem value="7">± 7 dias</SelectItem>
          <SelectItem value="30">± 30 dias</SelectItem>
          <SelectItem value="90">± 90 dias</SelectItem>
        </SelectContent>
      </Select>
    </div>
  );
}

function InvoiceTable({
  items, isLoading, payable, onEdit, onDelete, onDetail, onStatus, onCharge,
}: {
  items: Invoice[];
  isLoading: boolean;
  payable?: boolean;
  onEdit?: (i: Invoice) => void;
  onDelete?: (id: string) => void;
  onDetail: (i: Invoice) => void;
  onStatus: (id: string, status: InvoiceStatus, msg: string) => void;
  onCharge: (id: string, channel: "whatsapp" | "email", customer: string) => void;
}) {
  return (
    <Card>
      <CardContent className="p-0">
        {isLoading ? (
          <div className="p-4 space-y-2">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
        ) : items.length === 0 ? (
          <EmptyState title="Nenhum lançamento" description="Ajuste os filtros ou crie um novo lançamento." className="m-6" />
        ) : (<>
          <div className="hidden overflow-x-auto md:block" data-testid="finance-desktop-table">
            <table className="w-full text-sm">
              <thead className="bg-secondary/60 text-xs uppercase text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left">{payable ? "Fornecedor" : "Cliente"}</th>
                  <th className="px-3 py-2 text-left">Descrição</th>
                  <th className="px-3 py-2 text-left">Categoria</th>
                  <th className="px-3 py-2 text-right">Valor</th>
                  <th className="px-3 py-2 text-left">Vencimento</th>
                  <th className="px-3 py-2 text-left">Status</th>
                  <th className="px-3 py-2" />
                </tr>
              </thead>
              <tbody>
                {items.map((inv) => (
                  <tr key={inv.id} className="border-t border-border hover:bg-muted/30">
                    <td className="px-3 py-2 font-medium">{inv.customer}</td>
                    <td className="px-3 py-2 text-muted-foreground">
                      <span className="block">{inv.description}</span>
                      <SaleOriginLink record={inv} />
                    </td>
                    <td className="px-3 py-2 text-xs">{inv.category ?? "—"}</td>
                    <td className="px-3 py-2 text-right">{brl(inv.amount)}</td>
                    <td className="px-3 py-2">{formatFinanceDueDate(inv.dueAt)}</td>
                    <td className="px-3 py-2">
                      <Badge variant={STATUS_VARIANT[inv.status]}>{STATUS_LABEL[inv.status]}</Badge>
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex justify-end gap-1">
                        <Button size="sm" variant="ghost" onClick={() => onDetail(inv)}>
                          <Eye className="h-4 w-4" /> Detalhes
                        </Button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button size="sm" variant="ghost">Ações</Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            {onEdit ? <DropdownMenuItem onClick={() => onEdit(inv)}>Editar</DropdownMenuItem> : null}
                            <DropdownMenuItem onClick={() => onStatus(inv.id, "paga", "Marcada como paga")}>
                              <Check className="h-4 w-4" /> Marcar paga
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => onStatus(inv.id, "vencida", "Marcada como vencida")}>
                              <XCircle className="h-4 w-4" /> Marcar vencida
                            </DropdownMenuItem>
                            {!payable && (
                              <>
                                <DropdownMenuItem
                                  disabled
                                  title="Configure um provedor de cobrança no backend para habilitar este envio"
                                  onClick={(event) => event.preventDefault()}
                                >
                                  <MessageCircle className="h-4 w-4" /> Cobrar por WhatsApp
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled
                                  title="Configure um provedor de cobrança no backend para habilitar este envio"
                                  onClick={(event) => event.preventDefault()}
                                >
                                  <Mail className="h-4 w-4" /> Cobrar por e-mail
                                </DropdownMenuItem>
                              </>
                            )}
                            {onDelete && !saleOriginOf(inv) ? (
                              <DropdownMenuItem onClick={() => onDelete(inv.id)} className="text-destructive">
                                <Trash2 className="h-4 w-4" /> Excluir
                              </DropdownMenuItem>
                            ) : null}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <InvoiceMobileList
            items={items}
            payable={payable}
            onEdit={onEdit}
            onDelete={onDelete}
            onDetail={onDetail}
            onStatus={onStatus}
          />
        </>)}
      </CardContent>
    </Card>
  );
}

export function InvoiceMobileList({ items, payable, onEdit, onDelete, onDetail, onStatus }: {
  items: Invoice[];
  payable?: boolean;
  onEdit?: (invoice: Invoice) => void;
  onDelete?: (id: string) => void;
  onDetail: (invoice: Invoice) => void;
  onStatus: (id: string, status: InvoiceStatus, message: string) => void;
}) {
  return <div className="space-y-3 p-3 md:hidden" data-testid="finance-mobile-list">
    {items.map((invoice) => <article key={invoice.id} className="rounded-xl border bg-card p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0"><p className="text-xs text-muted-foreground">{payable ? "Fornecedor" : "Cliente"}</p><h3 className="truncate font-semibold">{invoice.customer}</h3></div>
        <Badge variant={STATUS_VARIANT[invoice.status]}>{STATUS_LABEL[invoice.status]}</Badge>
      </div>
      <p className="mt-2 text-sm">{invoice.description}</p>
      <SaleOriginLink record={invoice} />
      <div className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div><p className="text-xs text-muted-foreground">Valor</p><p className="font-semibold">{brl(invoice.amount)}</p></div>
        <div><p className="text-xs text-muted-foreground">Vencimento</p><p>{formatFinanceDueDate(invoice.dueAt)}</p></div>
      </div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => onDetail(invoice)}><Eye className="mr-1 h-4 w-4" />Detalhes</Button>
        {onEdit ? <Button size="sm" variant="outline" onClick={() => onEdit(invoice)}>Editar</Button> : null}
        {invoice.status !== "paga" ? <Button size="sm" variant="outline" onClick={() => onStatus(invoice.id, "paga", "Marcada como paga")}><Check className="mr-1 h-4 w-4" />Paga</Button> : null}
        {onDelete && !saleOriginOf(invoice) ? <Button size="sm" variant="ghost" className="text-destructive" onClick={() => onDelete(invoice.id)}><Trash2 className="mr-1 h-4 w-4" />Excluir</Button> : null}
      </div>
    </article>)}
  </div>;
}

function ListEditor({ title, items, disabled = false, onAdd, onRemove }: {
  title: string; items: string[]; disabled?: boolean; onAdd: (v: string) => Promise<void> | void; onRemove: (v: string) => Promise<void> | void;
}) {
  const [value, setValue] = useState("");
  const unavailableMessage = `${title} indisponível no momento.`;
  return (
    <Card>
      <CardContent className="p-5 space-y-3">
        <p className="text-sm font-medium">{title}</p>
        <div className="flex gap-2">
          <Input
            value={value}
            disabled={disabled}
            onChange={(e) => setValue(e.target.value)}
            placeholder={disabled ? unavailableMessage : `Nova ${title.toLowerCase()}`}
          />
          <Button
            disabled={disabled}
            onClick={() => {
              const next = value.trim();
              if (!next) return;
              void Promise.resolve(onAdd(next))
                .then(() => setValue(""))
                .catch((error) => toast.error(error instanceof Error ? error.message : unavailableMessage));
            }}
          >
            Adicionar
          </Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {items.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              {disabled ? "Carregando ou temporariamente indisponível." : "Nenhum item."}
            </span>
          ) : items.map((it) => (
            <Badge key={it} variant="secondary" className="gap-1">
              {it}
              <button
                disabled={disabled}
                onClick={() => {
                  void Promise.resolve(onRemove(it)).catch((error) => toast.error(error instanceof Error ? error.message : unavailableMessage));
                }}
                className="ml-1 text-muted-foreground hover:text-destructive disabled:cursor-not-allowed disabled:opacity-50"
              >
                ×
              </button>
            </Badge>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

function InvoiceDialog({
  open, onOpenChange, initial, direction, categories, costCenters, onSubmit,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initial: Invoice | null;
  direction: InvoiceDirection;
  categories: string[];
  costCenters: string[];
  onSubmit: (data: Partial<Invoice>) => void;
}) {
  const initialForm = useMemo(() => ({
    customer: initial?.customer ?? "",
    description: initial?.description ?? "",
    amount: initial?.amount ?? 0,
    dueAt: initial?.dueAt?.slice(0, 10) ?? hojeLocal(),
    status: (initial?.status ?? "aberta") as InvoiceStatus,
    category: initial?.category ?? "",
    costCenter: initial?.costCenter ?? "",
  }), [initial]);
  // F1-G3: o formulário aberto pelo menu "Novo" (Nova receita / Nova despesa) usa o rascunho
  // único da F1-H1: salvo por empresa e usuário, e "Descartar edições?" só com mudança real.
  const draft = useDraftForm({
    formKey: initial ? `financeiro:editar:${initial.id}` : `financeiro:novo:${direction}`,
    initial: initialForm,
    active: open,
  });
  const { values: form, setValues: setForm } = draft;
  const close = () => draft.requestClose(() => onOpenChange(false));
  // F2-G8: título que nasceu da venda (F2-C5) trava valor e cliente; o servidor responde 409
  // RECEIVABLE_FROM_SALE_LOCKED se mudarem. Baixa, vencimento, categoria e centro de custo seguem livres.
  const saleOrigin = initial ? saleOriginOf(initial) : null;
  const lockedNoteId = useId();
  const saleLabel = saleOrigin?.saleNumber != null ? `Venda nº ${saleOrigin.saleNumber}` : "venda";
  return (
    <Dialog open={open} onOpenChange={(v) => (v ? onOpenChange(true) : close())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {initial ? "Editar lançamento" : direction === "pagar" ? "Nova conta a pagar" : "Nova conta a receber"}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {direction === "pagar" ? "Registre uma conta que a empresa vai pagar." : "Registre um valor que a empresa vai receber."}
          </DialogDescription>
        </DialogHeader>
        <DraftRestoredNotice form={draft} />
        {saleOrigin ? (
          <p id={lockedNoteId} className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
            Este título veio da {saleLabel}. Altere pela venda.{" "}
            <Link to={saleDocumentHref(saleOrigin.saleId)} className="font-medium text-primary underline underline-offset-4">
              {saleOrigin.saleNumber != null ? `Venda nº ${saleOrigin.saleNumber}` : "Ver a venda"}
            </Link>
          </p>
        ) : null}
        <div className="space-y-3">
          <Field label={direction === "pagar" ? "Fornecedor" : "Cliente"}>
            {(id) => (
              <Input id={id} value={form.customer} disabled={!!saleOrigin} aria-describedby={saleOrigin ? lockedNoteId : undefined}
                onChange={(e) => setForm({ ...form, customer: e.target.value })} />
            )}
          </Field>
          <Field label="Descrição">
            {(id) => <Input id={id} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />}
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Valor (R$)">
              {(id) => (
                <Input id={id} type="number" min={0} step={0.01} value={form.amount} disabled={!!saleOrigin}
                  aria-describedby={saleOrigin ? lockedNoteId : undefined}
                  onChange={(e) => setForm({ ...form, amount: Number(e.target.value) })} />
              )}
            </Field>
            <Field label="Vencimento">
              {(id) => <Input id={id} type="date" value={form.dueAt} onChange={(e) => setForm({ ...form, dueAt: e.target.value })} />}
            </Field>
            <Field label="Categoria">
              {(id) => (
                <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}>
                  <SelectTrigger id={id}><SelectValue placeholder="Selecionar" /></SelectTrigger>
                  <SelectContent>
                    {categories.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <Field label="Centro de custo">
              {(id) => (
                <Select value={form.costCenter} onValueChange={(v) => setForm({ ...form, costCenter: v })}>
                  <SelectTrigger id={id}><SelectValue placeholder="Selecionar" /></SelectTrigger>
                  <SelectContent>
                    {costCenters.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </Field>
          </div>
          <Field label="Status">
            {(id) => (
              <Select value={form.status} onValueChange={(v) => setForm({ ...form, status: v as InvoiceStatus })}>
                <SelectTrigger id={id}><SelectValue /></SelectTrigger>
                <SelectContent>
                  {(Object.keys(STATUS_LABEL) as InvoiceStatus[]).map((s) => (
                    <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={close}>Cancelar</Button>
          <Button
            onClick={() => {
              if (!form.customer.trim()) return toast.error("Informe o nome");
              if (form.amount <= 0) return toast.error("Valor deve ser maior que zero");
              if (!form.dueAt || Number.isNaN(new Date(form.dueAt).getTime())) return toast.error("Informe o vencimento");
              draft.clearOnSave();
              const { customer, amount, ...free } = form;
              onSubmit({
                // F2-G8: título da venda não manda valor, cliente nem direção (travados no servidor).
                ...(saleOrigin ? free : { ...free, customer, amount, direction }),
                dueAt: new Date(form.dueAt).toISOString(),
                category: form.category || undefined,
                costCenter: form.costCenter || undefined,
              });
            }}
          >
            Salvar
          </Button>
        </DialogFooter>
      </DialogContent>
      <DraftFormGuard form={draft} />
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => React.ReactNode }) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id} className="text-xs text-muted-foreground">{label}</Label>
      {children(id)}
    </div>
  );
}
