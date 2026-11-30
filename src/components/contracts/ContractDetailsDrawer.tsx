import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Plus, Trash2, FileText, Send, Ban, Copy, ListPlus } from "lucide-react";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EmptyState } from "@/components/common/EmptyState";
import type {
  Contract,
  ContractEventType,
  ContractSection,
  ContractVersion,
} from "@/stores/contractsStore";
import { useCompanyStore } from "@/stores/companyStore";
import { useContacts } from "@/services/hooks/useContacts";
import { useCreateTask, useDeals, useFinanceHooks } from "@/services/hooks";
import type { PipelineDeal } from "@/types/domain";

const uid = () => Math.random().toString(36).slice(2, 10);
const fmt = (v: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(v);

interface Props {
  contract: Contract | null;
  onClose: () => void;
  onPatch: (id: string, patch: Partial<Contract>) => void;
}

export function ContractDetailsDrawer({ contract, onClose, onPatch }: Props) {
  const { data: contacts = [] } = useContacts();
  const companyName = useCompanyStore((s) => s.name);
  const companyCnpj = useCompanyStore((s) => s.cnpj);
  const { data: dealsData = [] } = useDeals();
  const deals = dealsData as PipelineDeal[];
  const createTask = useCreateTask();
  const addInvoiceMut = useFinanceHooks.useCreate();

  const [newSection, setNewSection] = useState({ title: "", body: "" });

  if (!contract) return null;

  const logEvent = (type: ContractEventType, message: string) => {
    const evt = { id: uid(), at: new Date().toISOString(), type, message };
    onPatch(contract.id, { events: [evt, ...(contract.events ?? [])].slice(0, 100) });
  };

  const addSection = () => {
    if (!newSection.title.trim()) return;
    const s: ContractSection = { id: uid(), title: newSection.title, body: newSection.body };
    onPatch(contract.id, { sections: [...(contract.sections ?? []), s] });
    setNewSection({ title: "", body: "" });
    logEvent("updated", `Seção "${s.title}" adicionada`);
  };

  const updateSection = (id: string, patch: Partial<ContractSection>) => {
    onPatch(contract.id, {
      sections: (contract.sections ?? []).map((s) => (s.id === id ? { ...s, ...patch } : s)),
    });
  };

  const removeSection = (id: string) => {
    onPatch(contract.id, {
      sections: (contract.sections ?? []).filter((s) => s.id !== id),
    });
    logEvent("updated", "Seção removida");
  };

  const saveVersion = () => {
    const v: ContractVersion = {
      id: uid(),
      at: new Date().toISOString(),
      label: `v${(contract.versions?.length ?? 0) + 1}`,
      sections: contract.sections ?? [],
    };
    onPatch(contract.id, { versions: [v, ...(contract.versions ?? [])] });
    logEvent("version", `Versão ${v.label} salva`);
    toast.success(`Versão ${v.label} salva`);
  };

  const restoreVersion = (v: ContractVersion) => {
    onPatch(contract.id, { sections: v.sections });
    logEvent("version", `Restaurado a partir de ${v.label}`);
    toast.success(`Restaurado ${v.label}`);
  };

  const link = (patch: Partial<Contract>, label: string) => {
    onPatch(contract.id, patch);
    logEvent("updated", `Vínculo: ${label}`);
  };

  const createRelatedTask = () => {
    createTask.mutate(
      {
        title: `Acompanhar contrato: ${contract.title}`,
        owner: "",
        priority: "Média",
        status: "Pendente",
        dueAt: contract.endDate ? new Date(contract.endDate).toISOString() : undefined,
        clientId: contract.clientId,
      },
      {
        onSuccess: () => {
          logEvent("task", "Tarefa criada");
          toast.success("Tarefa criada");
        },
        onError: () => toast.error("Nao foi possivel criar a tarefa"),
      },
    );
  };

  const generateInvoice = () => {
    addInvoiceMut.mutate(
      {
        customer: contract.clientName,
        description: `Fatura contrato: ${contract.title}`,
        amount: contract.value,
        dueAt: new Date(Date.now() + 86400000 * 14).toISOString(),
        status: "aberta",
      },
      {
        onSuccess: (inv: unknown) => {
          const id = (inv as { id?: string })?.id;
          if (id) link({ invoiceId: id }, "Fatura gerada");
          logEvent("invoiced", "Fatura gerada");
          toast.success("Fatura gerada e vinculada");
        },
      },
    );
  };

  const setStatus = (status: Contract["status"]) => {
    const patch: Partial<Contract> = { status };
    if (status === "Assinado") patch.signedAt = new Date().toISOString();
    onPatch(contract.id, patch);
    logEvent(
      status === "Assinado"
        ? "signed"
        : status === "Recusado"
          ? "declined"
          : status === "Cancelado"
            ? "cancelled"
            : status === "Vencido"
              ? "expired"
              : status === "Enviado"
                ? "sent"
                : "updated",
      `Status: ${status}`,
    );
  };

  const linkedDeal = deals.find((d) => d.id === contract.dealId);
  const linkedClient = contacts.find((c) => c.id === contract.clientId);
  

  return (
    <Sheet open={!!contract} onOpenChange={(o) => !o && onClose()}>
      <SheetContent className="w-full sm:max-w-2xl">
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <FileText className="h-4 w-4" /> {contract.title}
          </SheetTitle>
          <SheetDescription>
            {fmt(contract.value)} · {contract.startDate} → {contract.endDate}
          </SheetDescription>
        </SheetHeader>

        <ScrollArea className="mt-4 h-[calc(100vh-8rem)] pr-3">
          <Tabs defaultValue="detalhes">
            <TabsList className="w-full">
              <TabsTrigger value="detalhes" className="flex-1">Detalhes</TabsTrigger>
              <TabsTrigger value="secoes" className="flex-1">Seções</TabsTrigger>
              <TabsTrigger value="vinculos" className="flex-1">Vínculos</TabsTrigger>
              <TabsTrigger value="versoes" className="flex-1">Versões</TabsTrigger>
              <TabsTrigger value="timeline" className="flex-1">Timeline</TabsTrigger>
            </TabsList>

            <TabsContent value="detalhes" className="mt-4 space-y-3">
              <div>
                <Label>Status</Label>
                <Select value={contract.status} onValueChange={(v) => setStatus(v as Contract["status"])}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {(["Rascunho", "Enviado", "Assinado", "Recusado", "Cancelado", "Vencido"] as const).map((s) => (
                      <SelectItem key={s} value={s}>{s}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="contractdetailsdrawer-campo-1">Observações internas</Label>
                <Textarea id="contractdetailsdrawer-campo-1"
                  value={contract.notes ?? ""}
                  onChange={(e) => onPatch(contract.id, { notes: e.target.value })}
                  rows={4}
                />
              </div>
              <Separator />
              <div className="grid grid-cols-2 gap-2">
                <Button variant="outline" onClick={createRelatedTask}>
                  <ListPlus className="mr-1 h-4 w-4" /> Criar tarefa
                </Button>
                <Button variant="outline" onClick={generateInvoice}>
                  <Copy className="mr-1 h-4 w-4" /> Gerar fatura
                </Button>
                <Button
                  variant="outline"
                  className="text-rose-600"
                  onClick={() => setStatus("Cancelado")}
                >
                  <Ban className="mr-1 h-4 w-4" /> Cancelar contrato
                </Button>
              </div>
            </TabsContent>

            <TabsContent value="secoes" className="mt-4 space-y-3">
              {(contract.sections ?? []).length === 0 ? (
                <EmptyState
                  icon={FileText}
                  title="Nenhuma seção"
                  description="Adicione seções para estruturar o contrato."
                />
              ) : (
                <div className="space-y-2">
                  {(contract.sections ?? []).map((s) => (
                    <div key={s.id} className="rounded border border-border p-3">
                      <div className="flex items-center gap-2">
                        <Input
                          value={s.title}
                          onChange={(e) => updateSection(s.id, { title: e.target.value })}
                          className="font-medium"
                        />
                        <Button size="icon" variant="ghost" aria-label="Excluir" onClick={() => removeSection(s.id)}>
                          <Trash2 className="h-4 w-4 text-rose-600" />
                        </Button>
                      </div>
                      <Textarea
                        className="mt-2"
                        rows={4}
                        value={s.body}
                        onChange={(e) => updateSection(s.id, { body: e.target.value })}
                      />
                    </div>
                  ))}
                </div>
              )}
              <Separator />
              <div className="rounded border border-dashed border-border p-3 space-y-2">
                <Label htmlFor="contractdetailsdrawer-campo-2">Nova seção</Label>
                <Input id="contractdetailsdrawer-campo-2"
                  placeholder="Título"
                  value={newSection.title}
                  onChange={(e) => setNewSection((s) => ({ ...s, title: e.target.value }))}
                />
                <Textarea
                  placeholder="Conteúdo"
                  rows={3}
                  value={newSection.body}
                  onChange={(e) => setNewSection((s) => ({ ...s, body: e.target.value }))}
                />
                <div className="flex justify-between">
                  <Button size="sm" onClick={addSection}>
                    <Plus className="mr-1 h-4 w-4" /> Adicionar
                  </Button>
                  <Button size="sm" variant="secondary" onClick={saveVersion}>
                    Salvar versão
                  </Button>
                </div>
              </div>
            </TabsContent>

            <TabsContent value="vinculos" className="mt-4 space-y-3">
              <div>
                <Label>Cliente</Label>
                <Select
                  value={contract.clientId ?? "none"}
                  onValueChange={(v) => {
                    const c = contacts.find((x) => x.id === v);
                    link(
                      { clientId: v === "none" ? undefined : v, clientName: c?.name ?? contract.clientName },
                      c ? `Cliente ${c.name}` : "Cliente removido",
                    );
                  }}
                >
                  <SelectTrigger><SelectValue placeholder="Selecionar" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">— Nenhum —</SelectItem>
                    {contacts.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Empresa contratante</Label>
                <div className="rounded border border-border bg-muted/30 p-2 text-sm">
                  {companyName} {companyCnpj ? `· CNPJ ${companyCnpj}` : ""}
                </div>
                <p className="mt-1 text-xs text-muted-foreground">
                  Dados da empresa vêm de Configurações → Empresa.
                </p>
              </div>
              <div>
                <Label>Oportunidade (CRM)</Label>
                <Select
                  value={contract.dealId ?? "none"}
                  onValueChange={(v) => link({ dealId: v === "none" ? undefined : v }, "Oportunidade")}
                >
                  <SelectTrigger><SelectValue placeholder="Selecionar" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">— Nenhuma —</SelectItem>
                    {deals.map((d) => <SelectItem key={d.id} value={d.id}>{d.company}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div className="rounded border border-border bg-muted/30 p-3 text-xs space-y-1">
                {linkedClient && <div>Cliente: <strong>{linkedClient.name}</strong> · {linkedClient.email}</div>}
                {linkedDeal && <div>Oportunidade: <strong>{linkedDeal.company}</strong> · {fmt(linkedDeal.value)}</div>}
                {contract.invoiceId && <div>Fatura vinculada: {contract.invoiceId}</div>}
                {contract.envelopeId && <div>Envelope de assinatura: {contract.envelopeId}</div>}
                {!linkedClient && !linkedDeal && !contract.invoiceId && !contract.envelopeId && (
                  <span className="text-muted-foreground">Nenhum vínculo criado.</span>
                )}
              </div>
            </TabsContent>


            <TabsContent value="versoes" className="mt-4 space-y-2">
              {(contract.versions ?? []).length === 0 ? (
                <EmptyState
                  icon={FileText}
                  title="Sem versões salvas"
                  description="Salve versões pela aba Seções."
                />
              ) : (
                (contract.versions ?? []).map((v) => (
                  <div key={v.id} className="flex items-center justify-between rounded border border-border p-2 text-sm">
                    <div>
                      <Badge variant="outline" className="mr-2">{v.label}</Badge>
                      {new Date(v.at).toLocaleString("pt-BR")}
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => restoreVersion(v)}>
                      Restaurar
                    </Button>
                  </div>
                ))
              )}
            </TabsContent>

            <TabsContent value="timeline" className="mt-4 space-y-2">
              {(contract.events ?? []).length === 0 ? (
                <EmptyState icon={Send} title="Sem eventos" description="Ações registradas aparecerão aqui." />
              ) : (
                (contract.events ?? []).map((e) => (
                  <div key={e.id} className="flex items-start gap-2 rounded border border-border p-2 text-sm">
                    <Badge variant="outline" className="mt-0.5 text-[10px] uppercase">{e.type}</Badge>
                    <div className="flex-1">
                      <div>{e.message}</div>
                      <div className="text-xs text-muted-foreground">
                        {new Date(e.at).toLocaleString("pt-BR")}
                      </div>
                    </div>
                  </div>
                ))
              )}
            </TabsContent>
          </Tabs>
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}
