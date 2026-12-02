import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Link2, ListChecks, StickyNote, History, Info, FileText, Handshake, ScrollText, User } from "lucide-react";
import { RecordHistory } from "@/components/ds/RecordHistory";
import { SidePanel } from "@/components/ds/SidePanel";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { EmptyState } from "@/components/common/EmptyState";
import type { Invoice, InvoiceStatus } from "@/stores/financeStore";
import { Link } from "react-router";
import { useCreateTask } from "@/services/hooks";
import { usePartyClients } from "@/features/parties/lookups";
import { useContracts } from "@/features/sales/hooks";
import { useOpportunityOptions } from "@/features/crm/lookups";
import { saleDocumentHref, saleOriginOf } from "@/features/sales-reports/api";
import { useUpdateFinanceItem } from "@/services/hooks/useFinance";
import { useFinanceMeta } from "@/services/finance.service";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";
import { useAccess } from "@/features/access/useAccess";

const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

const STATUS_LABEL: Record<InvoiceStatus, string> = {
  rascunho: "Rascunho",
  aberta: "Aberta",
  paga: "Paga",
  vencida: "Vencida",
  cancelada: "Cancelada",
};

interface Props {
  invoice: Invoice | null;
  onClose: () => void;
}

export function InvoiceDetailsDrawer({ invoice, onClose }: Props) {
  const activeModules = useEffectiveModuleActiveMap();
  const updateInvoice = useUpdateFinanceItem();
  const { categories, costCenters } = useFinanceMeta();
  // F1-FIX9: as listas de vínculo só para quem as vê. O painel fica montado na tela do Financeiro;
  // um 403 delas (Financeiro e Contador não veem contratos nem vendas) abria o aviso global
  // "Acesso restrito" por cima da tela.
  const { can } = useAccess();
  // F2-I4: cliente, contrato e oportunidade vêm dos domínios novos (pessoas, vendas, funil). O
  // vínculo guarda o mesmo id (os registros antigos foram copiados com o mesmo id na E3).
  const { data: clients = [] } = usePartyClients("customer", { enabled: can("customers") });
  const { data: contracts = [] } = useContracts({}, { enabled: activeModules.contracts === true && can("contracts") });
  const { data: deals = [] } = useOpportunityOptions({ enabled: can("sales") });
  const clientName = (id: string) => clients.find((c) => c.id === id)?.name;
  const contractLabel = (c: { number: number; partyId: string }) => {
    const name = clientName(c.partyId);
    return name ? `Contrato nº ${c.number} · ${name}` : `Contrato nº ${c.number}`;
  };
  const createTask = useCreateTask();

  const [notes, setNotes] = useState(invoice?.notes ?? "");
  const [taskTitle, setTaskTitle] = useState("");

  const linkedClient = useMemo(
    () => clients.find((c) => c.id === invoice?.clientId),
    [clients, invoice?.clientId],
  );
  const linkedContract = useMemo(
    () => contracts.find((c) => c.id === invoice?.contractId),
    [contracts, invoice?.contractId],
  );
  const linkedDeal = useMemo(
    () => deals.find((d) => d.id === invoice?.dealId),
    [deals, invoice?.dealId],
  );

  if (!invoice) return null;
  // F2-I4 (pendência da G8): título que nasceu da venda leva ao detalhe da venda.
  const saleOrigin = saleOriginOf(invoice as unknown as Record<string, unknown>);
  const saleLink = saleOrigin ? (
    <Link to={saleDocumentHref(saleOrigin.saleId)} className="font-medium text-primary underline underline-offset-4">
      {saleOrigin.saleNumber != null ? `Venda nº ${saleOrigin.saleNumber}` : "Ver a venda"}
    </Link>
  ) : null;

  const patch = (p: Partial<Invoice>) => {
    updateInvoice.mutate({ id: invoice.id, patch: p });
  };

  const saveNotes = () => {
    patch({ notes });
    toast.success("Notas salvas");
  };

  const link = (field: "clientId" | "contractId" | "dealId", value: string, label: string) => {
    patch({
      [field]: value || undefined,
      events: [
        ...(invoice.events ?? []),
        { at: new Date().toISOString(), kind: "link", message: `Vinculado a ${label}` },
      ],
    });
    toast.success(`Vínculo atualizado`);
  };

  const generateTask = () => {
    if (!taskTitle.trim()) return toast.error("Informe um título para a tarefa");
    createTask.mutate(
      {
        title: taskTitle.trim(),
        owner: "Financeiro",
        dueAt: invoice.dueAt,
        priority: invoice.status === "vencida" ? "Alta" : "Média",
        status: "Pendente",
      },
      {
        onSuccess: () => {
          patch({
            events: [
              ...(invoice.events ?? []),
              {
                at: new Date().toISOString(),
                kind: "task",
                message: `Tarefa criada: ${taskTitle.trim()}`,
              },
            ],
          });
          setTaskTitle("");
          toast.success("Tarefa criada e vinculada");
        },
        onError: () => toast.error("Não foi possível criar a tarefa"),
      },
    );
  };

  return (
    // F1-B7 (pendência da D4): painel lateral do design system, com a aba "Histórico" vinda da
    // trilha de auditoria (quem alterou o quê e quando). A "Linha do tempo" continua sendo a do
    // próprio lançamento (cobranças, vínculos, tarefas).
    <SidePanel open={!!invoice} onOpenChange={(v) => !v && onClose()} title={invoice.description}>
        <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
          <Badge variant={invoice.direction === "pagar" ? "destructive" : "secondary"}>
            {invoice.direction === "pagar" ? "A pagar" : "A receber"}
          </Badge>
          <span>
            {invoice.customer} · {brl(invoice.amount)} · vence {new Date(invoice.dueAt).toLocaleDateString("pt-BR")}
          </span>
          {saleLink}
        </div>

        <Tabs defaultValue="details" className="mt-4">
          <TabsList className="flex h-auto w-full flex-wrap justify-start">
            <TabsTrigger value="details"><Info className="h-4 w-4" /> Detalhes</TabsTrigger>
            <TabsTrigger value="links"><Link2 className="h-4 w-4" /> Vínculos</TabsTrigger>
            <TabsTrigger value="actions"><ListChecks className="h-4 w-4" /> Ações</TabsTrigger>
            <TabsTrigger value="timeline"><History className="h-4 w-4" /> Linha do tempo</TabsTrigger>
            <TabsTrigger value="historico"><ScrollText className="h-4 w-4" /> Histórico</TabsTrigger>
          </TabsList>

          <TabsContent value="details" className="space-y-3 pt-4">
            <div className="grid grid-cols-2 gap-3">
              <Row label="Status">
                <Select value={invoice.status} onValueChange={(v) => patch({ status: v as InvoiceStatus })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(Object.keys(STATUS_LABEL) as InvoiceStatus[]).map((s) => (
                      <SelectItem key={s} value={s}>{STATUS_LABEL[s]}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
              <Row label="Categoria">
                <Select value={invoice.category ?? ""} onValueChange={(v) => patch({ category: v })}>
                  <SelectTrigger><SelectValue placeholder="Sem categoria" /></SelectTrigger>
                  <SelectContent>
                    {categories.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Row>
              <Row label="Centro de custo">
                <Select value={invoice.costCenter ?? ""} onValueChange={(v) => patch({ costCenter: v })}>
                  <SelectTrigger><SelectValue placeholder="Sem centro" /></SelectTrigger>
                  <SelectContent>
                    {costCenters.map((c) => <SelectItem key={c} value={c}>{c}</SelectItem>)}
                  </SelectContent>
                </Select>
              </Row>
              <Row label="Origem">
                <Badge variant="outline">{invoice.origin ?? "manual"}</Badge>
              </Row>
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs text-muted-foreground flex items-center gap-1" htmlFor="invoicedetailsdrawer-campo-1">
                <StickyNote className="h-3 w-3" /> Notas internas
              </Label>
              <Textarea id="invoicedetailsdrawer-campo-1" rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} />
              <Button size="sm" onClick={saveNotes}>Salvar notas</Button>
            </div>
          </TabsContent>

          <TabsContent value="links" className="space-y-4 pt-4">
            {saleLink ? (
              <Row label={<span className="flex items-center gap-1"><Handshake className="h-3 w-3" /> Venda</span>}>
                <p className="text-sm">Este título veio da venda. {saleLink}</p>
              </Row>
            ) : null}
            <Row label={<span className="flex items-center gap-1"><User className="h-3 w-3" /> Cliente / Contato</span>}>
              <Select
                value={invoice.clientId ?? ""}
                onValueChange={(v) => link("clientId", v, clients.find((c) => c.id === v)?.name ?? "cliente")}
              >
                <SelectTrigger><SelectValue placeholder="Sem cliente vinculado" /></SelectTrigger>
                <SelectContent>
                  {clients.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{c.name} · {c.company ?? "—"}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {linkedClient && <p className="mt-1 text-xs text-muted-foreground">{linkedClient.email} · {linkedClient.phone}</p>}
            </Row>
            <Row label={<span className="flex items-center gap-1"><FileText className="h-3 w-3" /> Contrato</span>}>
              <Select
                value={invoice.contractId ?? ""}
                onValueChange={(v) => {
                  const c = contracts.find((x) => x.id === v);
                  link("contractId", v, c ? `Contrato nº ${c.number}` : "contrato");
                }}
              >
                <SelectTrigger><SelectValue placeholder="Sem contrato" /></SelectTrigger>
                <SelectContent>
                  {contracts.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{contractLabel(c)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {linkedContract && <p className="mt-1 text-xs text-muted-foreground">{contractLabel(linkedContract)} · Status: {linkedContract.status}</p>}
            </Row>
            <Row label={<span className="flex items-center gap-1"><Handshake className="h-3 w-3" /> Oportunidade</span>}>
              <Select
                value={invoice.dealId ?? ""}
                onValueChange={(v) => {
                  const d = deals.find((x) => x.id === v);
                  link("dealId", v, d ? d.title : "oportunidade");
                }}
              >
                <SelectTrigger><SelectValue placeholder="Sem oportunidade" /></SelectTrigger>
                <SelectContent>
                  {deals.map((d) => (
                    <SelectItem key={d.id} value={d.id}>{d.title} · {d.stageName}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {linkedDeal && <p className="mt-1 text-xs text-muted-foreground">{linkedDeal.title} · {brl(linkedDeal.valueCents / 100)} · {linkedDeal.stageName}</p>}
            </Row>
          </TabsContent>

          <TabsContent value="actions" className="space-y-4 pt-4">
            <div className="rounded-md border border-border p-3 space-y-2">
              <p className="text-sm font-medium">Criar tarefa vinculada</p>
              <p className="text-xs text-muted-foreground">
                Gera uma tarefa no módulo Tarefas com vencimento igual ao da cobrança.
              </p>
              <Input
                placeholder={`Ex.: Cobrar ${invoice.customer}`}
                value={taskTitle}
                onChange={(e) => setTaskTitle(e.target.value)}
              />
              <Button size="sm" onClick={generateTask}>Criar tarefa</Button>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Button variant="outline" onClick={() => patch({ status: "paga" })} disabled={invoice.status === "paga"}>
                Marcar paga
              </Button>
              <Button variant="outline" onClick={() => patch({ status: "vencida" })} disabled={invoice.status === "vencida"}>
                Marcar vencida
              </Button>
              <Button variant="outline" onClick={() => patch({ status: "cancelada" })} disabled={invoice.status === "cancelada"}>
                Cancelar
              </Button>
              <Button variant="outline" onClick={() => patch({ status: "aberta" })} disabled={invoice.status === "aberta"}>
                Reabrir
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="timeline" className="space-y-2 pt-4">
            {(invoice.events ?? []).length === 0 ? (
              <EmptyState title="Sem histórico" description="Ações realizadas aparecerão aqui." />
            ) : (
              <ol className="relative border-l border-border pl-4 space-y-3">
                {[...(invoice.events ?? [])].reverse().map((e, i) => (
                  <li key={i} className="text-sm">
                    <div className="absolute -left-1.5 mt-1.5 h-3 w-3 rounded-full bg-primary" />
                    <p className="font-medium">{e.message}</p>
                    <p className="text-xs text-muted-foreground">
                      {new Date(e.at).toLocaleString("pt-BR")} · {e.kind}
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </TabsContent>

          <TabsContent value="historico" className="pt-4">
            <RecordHistory resource="finance" recordId={invoice.id} />
          </TabsContent>
        </Tabs>
    </SidePanel>
  );
}

function Row({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <Label className="text-xs text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}
