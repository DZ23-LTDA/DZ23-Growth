import { useMemo } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { useCreateDeal, useDeals, useUpdateDeal } from "@/services/hooks/usePipeline";
import { useContacts } from "@/services/hooks/useContacts";
import { useProducts } from "@/services/hooks/useProducts";
import type { DealPriority, PipelineDeal } from "@/types/domain";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";

interface Props { open: boolean; onOpenChange: (o: boolean) => void; deal?: PipelineDeal | null; defaultColumnId?: string }

const empty = {
  contact: "", company: "", phone: "", source: "WhatsApp", value: "",
  priority: "Média" as DealPriority, owner: "Ana Souza", columnId: "new",
  notes: "", nextTask: "", clientId: "none", productIds: [] as string[],
};

export function OpportunityFormDialog({ open, onOpenChange, deal, defaultColumnId }: Props) {
  const { data: columns = [] } = useDeals();
  const createDeal = useCreateDeal();
  const updateDeal = useUpdateDeal();
  const { data: clients = [] } = useContacts();
  const { data: products = [] } = useProducts();
  // A coluna do negócio só é procurada para edição. O rascunho compara por conteúdo, então uma nova
  // referência de `columns` a cada renderização não recarrega o formulário.
  const editingColumnId = deal ? columns.find((c) => c.deals.some((d) => d.id === deal.id))?.id ?? "new" : null;
  const initialForm = useMemo(() => (deal
    ? {
        contact: deal.contact,
        company: deal.company,
        phone: deal.phone,
        source: deal.source,
        value: String(deal.value),
        priority: deal.priority,
        owner: deal.owner,
        columnId: editingColumnId ?? "new",
        notes: deal.notes ?? "",
        nextTask: deal.nextTask ?? "",
        clientId: deal.clientId ?? "none",
        productIds: deal.productIds ?? [],
      }
    : { ...empty, columnId: defaultColumnId ?? "new" }), [deal, editingColumnId, defaultColumnId]);
  const draft = useDraftForm({ formKey: deal ? `oportunidades:editar:${deal.id}` : "oportunidades:novo", initial: initialForm, active: open });
  const { values: form, setValues: setForm } = draft;
  const close = () => draft.requestClose(() => onOpenChange(false));

  function pickClient(id: string) {
    if (id === "none") return setForm({ ...form, clientId: "none" });
    const c = clients.find((x) => x.id === id);
    if (!c) return;
    setForm({
      ...form,
      clientId: id,
      contact: c.name,
      company: c.company ?? form.company,
      phone: c.phone ?? form.phone,
    });
  }

  function toggleProduct(id: string) {
    setForm((f) => ({
      ...f,
      productIds: f.productIds.includes(id) ? f.productIds.filter((p) => p !== id) : [...f.productIds, id],
    }));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.contact.trim()) return toast.error("Nome do lead é obrigatório");
    const value = Number(form.value) || 0;
    const base = {
      contact: form.contact.trim(),
      company: form.company.trim() || form.contact.trim(),
      phone: form.phone.trim(),
      source: form.source,
      value,
      probability: 25,
      owner: form.owner,
      priority: form.priority,
      lastInteraction: "agora",
      nextTask: form.nextTask.trim() || undefined,
      hasWhatsapp: !!form.phone.trim(),
      notes: form.notes.trim() || undefined,
      clientId: form.clientId !== "none" ? form.clientId : undefined,
      productIds: form.productIds.length ? form.productIds : undefined,
    };
    try {
      if (deal) {
        await updateDeal.mutateAsync({ id: deal.id, patch: base });
        toast.success("Oportunidade atualizada");
      } else {
        await createDeal.mutateAsync({ columnId: form.columnId, data: base });
        toast.success("Oportunidade criada com sucesso");
      }
      draft.clearOnSave();
      onOpenChange(false);
    } catch {
      // The shared API layer presents the actionable error. Keep the form open
      // with the user's values so the operation can be retried safely.
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{deal ? "Editar oportunidade" : "Nova oportunidade"}</DialogTitle>
          <DialogDescription>Crie um lead no funil de vendas.</DialogDescription>
        </DialogHeader>
        <DraftRestoredNotice form={draft} />
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="Vincular contato existente" className="sm:col-span-2">
            <Select value={form.clientId} onValueChange={pickClient}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Nenhum (preencher manualmente)</SelectItem>
                {clients.map((c) => <SelectItem key={c.id} value={c.id}>{c.name} {c.company ? `· ${c.company}` : ""}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Nome do lead *"><Input value={form.contact} onChange={(e) => setForm({ ...form, contact: e.target.value })} /></Field>
          <Field label="Empresa"><Input value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} /></Field>
          <Field label="Telefone"><Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="+55 11 ..." /></Field>
          <Field label="Origem">
            <Select value={form.source} onValueChange={(v) => setForm({ ...form, source: v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {["WhatsApp", "Instagram", "Site", "Indicação", "Email"].map((o) => <SelectItem key={o} value={o}>{o}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Valor estimado (R$)"><Input type="number" value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} /></Field>
          <Field label="Prioridade">
            <Select value={form.priority} onValueChange={(v) => setForm({ ...form, priority: v as DealPriority })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="Alta">Alta</SelectItem>
                <SelectItem value="Média">Média</SelectItem>
                <SelectItem value="Baixa">Baixa</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Responsável"><Input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} /></Field>
          {!deal && (
            <Field label="Etapa inicial">
              <Select value={form.columnId} onValueChange={(v) => setForm({ ...form, columnId: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {columns.map((c) => <SelectItem key={c.id} value={c.id}>{c.title}</SelectItem>)}
                </SelectContent>
              </Select>
            </Field>
          )}
          <Field label="Próxima tarefa" className="sm:col-span-2"><Input value={form.nextTask} onChange={(e) => setForm({ ...form, nextTask: e.target.value })} /></Field>
          <Field label="Produtos vinculados" className="sm:col-span-2">
            <div className="flex flex-wrap gap-1.5 rounded-md border border-input bg-background p-2">
              {products.length === 0 && <span className="text-xs text-muted-foreground">Nenhum produto cadastrado.</span>}
              {products.map((p) => {
                const selected = form.productIds.includes(p.id);
                return (
                  <Badge
                    key={p.id}
                    variant={selected ? "default" : "outline"}
                    onClick={() => toggleProduct(p.id)}
                    className="cursor-pointer select-none"
                  >
                    {p.name}
                  </Badge>
                );
              })}
            </div>
          </Field>
          <Field label="Observações" className="sm:col-span-2">
            <Textarea rows={3} value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          </Field>
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={close}>Cancelar</Button>
            <Button type="submit" disabled={createDeal.isPending || updateDeal.isPending}>
              {deal ? "Salvar alterações" : "Criar oportunidade"}
            </Button>
          </DialogFooter>
        </form>
        <DraftFormGuard form={draft} />
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return <div className={`space-y-1.5 ${className ?? ""}`}><Label className="text-xs">{label}</Label>{children}</div>;
}
