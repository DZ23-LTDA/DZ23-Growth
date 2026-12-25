import { useMemo, useRef } from "react";
import { toast } from "sonner";
import { useCompanyZone } from "@/contexts/company-zone";
import { isDateOnly } from "@/lib/date-br";
import { isoToLocalInput, localInputToIso, type InstantZone } from "@/lib/instante";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useCreateTask, useUpdateTask } from "@/services/hooks";
import { usePartyClients } from "@/features/parties/lookups";
import { useOpportunityOptions } from "@/features/crm/lookups";
import { useAccess } from "@/features/access/useAccess";
import { useAuthStore } from "@/stores/authStore";
import type { Task, TaskPriority, TaskStatus } from "@/types/sofia";
import { rejeitarCampo, limparInvalido } from "@/lib/focus-invalid-field";
import { DraftFormGuard, DraftRestoredNotice } from "@/features/drafts/DraftFormGuard";
import { useDraftForm } from "@/features/drafts/useDraftForm";

interface Props {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  task?: Task | null;
  defaultClientId?: string;
  defaultDealId?: string;
}

// F2-I4: o responsável padrão é quem está logado (antes era um nome fictício fixo).
const empty = {
  title: "", description: "", clientId: "none", dealId: "none", owner: "", dueAt: "",
  priority: "Média" as TaskPriority, status: "Pendente" as TaskStatus,
};

/** O campo mostra a hora da EMPRESA (antes cortava o texto UTC: cada edição empurrava o prazo 3 horas). Prazo só com o dia abre à meia-noite. */
function dueAtField(dueAt: string | undefined, zone: InstantZone): string {
  if (!dueAt) return "";
  return isDateOnly(dueAt) ? `${dueAt}T00:00` : isoToLocalInput(dueAt, zone);
}

function dueAtToSend(field: string, zone: InstantZone): string | undefined {
  return field ? localInputToIso(field, zone) ?? undefined : undefined;
}

export function TaskFormDialog({ open, onOpenChange, task, defaultClientId, defaultDealId }: Props) {
  const companyZone = useCompanyZone();
  // F2-I4: cliente e oportunidade vêm de pessoas (`/api/parties`) e do funil (`/api/crm`), só para
  // quem pode vê-los (sem 403 abrindo o aviso global por cima da tarefa).
  const { can } = useAccess();
  const { data: clients = [] } = usePartyClients("customer", { enabled: open && can("customers", "view") });
  const { data: deals = [] } = useOpportunityOptions({ enabled: open && can("sales", "view") });
  const currentUserName = useAuthStore((state) => state.user?.name ?? "");
  const createTask = useCreateTask();
  const updateTask = useUpdateTask();
  const initialForm = useMemo(() => (task
    ? {
        title: task.title,
        description: task.description ?? "",
        clientId: task.clientId ?? "none",
        dealId: task.dealId ?? "none",
        owner: task.owner,
        dueAt: dueAtField(task.dueAt, companyZone),
        priority: task.priority,
        status: task.status,
      }
    : { ...empty, owner: currentUserName, clientId: defaultClientId ?? "none", dealId: defaultDealId ?? "none" }), [task, defaultClientId, defaultDealId, currentUserName, companyZone]);
  const draft = useDraftForm({ formKey: task ? `tarefas:editar:${task.id}` : "tarefas:novo", initial: initialForm, active: open });
  const { values: form, setValues: setForm } = draft;
  const close = () => draft.requestClose(() => onOpenChange(false));

  const tituloRef = useRef<HTMLInputElement>(null);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.title.trim()) {
      rejeitarCampo(tituloRef.current, "Título é obrigatório");
      return;
    }
    const data = {
      title: form.title.trim(),
      description: form.description.trim() || undefined,
      clientId: form.clientId !== "none" ? form.clientId : undefined,
      dealId: form.dealId !== "none" ? form.dealId : undefined,
      owner: form.owner,
      dueAt: dueAtToSend(form.dueAt, companyZone),
      priority: form.priority,
      status: form.status,
    };
    if (task) {
      updateTask.mutate(
        { id: task.id, patch: data },
        {
          onSuccess: () => {
            toast.success("Tarefa atualizada");
            draft.clearOnSave();
            onOpenChange(false);
          },
          onError: () => toast.error("Não foi possível atualizar a tarefa"),
        },
      );
      return;
    }
    createTask.mutate(data, {
      onSuccess: () => {
        toast.success("Tarefa criada com sucesso");
        draft.clearOnSave();
        onOpenChange(false);
      },
      onError: () => toast.error("Não foi possível criar a tarefa"),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{task ? "Editar tarefa" : "Nova tarefa"}</DialogTitle>
          <DialogDescription>Acompanhe atividades vinculadas a clientes e oportunidades.</DialogDescription>
        </DialogHeader>
        <DraftRestoredNotice form={draft} />
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
          <Field label="Título *" className="sm:col-span-2">
            <Input
              ref={tituloRef}
              value={form.title}
              onChange={(e) => { limparInvalido(tituloRef.current); setForm({ ...form, title: e.target.value }); }}
            />
          </Field>
          <Field label="Cliente">
            <Select value={form.clientId} onValueChange={(v) => setForm({ ...form, clientId: v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Nenhum</SelectItem>
                {clients.map((c) => <SelectItem key={c.id} value={c.id}>{c.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Oportunidade">
            <Select value={form.dealId} onValueChange={(v) => setForm({ ...form, dealId: v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Nenhuma</SelectItem>
                {deals.map((d) => <SelectItem key={d.id} value={d.id}>{d.title} · {d.stageName}</SelectItem>)}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Responsável">
            <Input value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} />
          </Field>
          <Field label="Data e hora">
            <Input type="datetime-local" value={form.dueAt} onChange={(e) => setForm({ ...form, dueAt: e.target.value })} />
          </Field>
          <Field label="Prioridade">
            <Select value={form.priority} onValueChange={(v) => setForm({ ...form, priority: v as TaskPriority })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="Alta">Alta</SelectItem>
                <SelectItem value="Média">Média</SelectItem>
                <SelectItem value="Baixa">Baixa</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Status" className="sm:col-span-2">
            <Select value={form.status} onValueChange={(v) => setForm({ ...form, status: v as TaskStatus })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="Pendente">Pendente</SelectItem>
                <SelectItem value="Em andamento">Em andamento</SelectItem>
                <SelectItem value="Concluída">Concluída</SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <Field label="Descrição" className="sm:col-span-2">
            <Textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={close}>Cancelar</Button>
            <Button type="submit">{task ? "Salvar alterações" : "Criar tarefa"}</Button>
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
