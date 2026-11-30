import { useState } from "react";
import { Plus, Trash2, Webhook } from "lucide-react";
import { toast } from "sonner";
import { format } from "date-fns";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SettingsSection } from "@/components/common/SettingsSection";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { EmptyState } from "@/components/common/EmptyState";
import { runtime } from "@/config/runtime";
import { useSettingsExtraStore } from "@/stores/settingsExtraStore";
import type { WebhookEvent, WebhookStatus } from "@/types/settings-extra";
import { WebhooksTab } from "@/pages/developers/components/WebhooksTab";

const EVENTS: { id: WebhookEvent; label: string }[] = [
  { id: "lead.created", label: "Lead criado" },
  { id: "lead.updated", label: "Lead atualizado" },
  { id: "deal.stage_changed", label: "Negócio mudou de estágio" },
  { id: "invoice.paid", label: "Fatura paga" },
  { id: "invoice.overdue", label: "Fatura vencida" },
  { id: "message.received", label: "Mensagem recebida" },
  { id: "task.completed", label: "Tarefa concluída" },
  { id: "contract.signed", label: "Contrato assinado" },
];

const STATUS_TONE: Record<WebhookStatus, "outline" | "secondary" | "destructive"> = {
  active: "outline",
  paused: "secondary",
  failing: "destructive",
};

export function WebhooksSection() {
  const backendRequired = runtime.USE_REST_API;
  const { webhooks, createWebhook, setWebhookStatus, removeWebhook } = useSettingsExtraStore();
  const [open, setOpen] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [form, setForm] = useState<{ url: string; description: string; events: WebhookEvent[] }>({
    url: "",
    description: "",
    events: [],
  });

  function toggleEvent(ev: WebhookEvent) {
    setForm((f) => ({
      ...f,
      events: f.events.includes(ev) ? f.events.filter((x) => x !== ev) : [...f.events, ev],
    }));
  }

  function submit() {
    if (backendRequired) return toast.error("Webhooks requerem contrato backend oficial.");
    if (!/^https?:\/\/.+/.test(form.url)) return toast.error("URL inválida");
    if (form.events.length === 0) return toast.error("Selecione ao menos um evento");
    createWebhook(form);
    setForm({ url: "", description: "", events: [] });
    setOpen(false);
    toast.success("Webhook criado");
  }

  if (backendRequired) {
    return <WebhooksTab />;
  }

  return (
    <SettingsSection
      title="Webhooks"
      description="Receba eventos do sistema em endpoints HTTPS externos. Cada envio é assinado com o segredo do endpoint."
      action={
        <Button size="sm" disabled={backendRequired} onClick={() => setOpen(true)}>
          <Plus className="mr-1.5 h-3.5 w-3.5" /> Novo webhook
        </Button>
      }
    >
      {webhooks.length === 0 ? (
        <EmptyState icon={Webhook} title="Nenhum webhook cadastrado" description="Crie um endpoint para começar a receber eventos." />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {webhooks.map((w) => (
            <li key={w.id} className="flex flex-wrap items-center gap-3 px-3 py-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                <Webhook className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="truncate text-sm font-medium">{w.url}</p>
                  <Badge variant={STATUS_TONE[w.status]}>{w.status}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {w.description ?? "Sem descrição"} · {w.events.length} evento(s) · criado {format(new Date(w.createdAt), "dd/MM/yyyy")}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {w.events.slice(0, 4).map((e) => (
                    <Badge key={e} variant="secondary" className="text-[10px]">{e}</Badge>
                  ))}
                  {w.events.length > 4 && <Badge variant="outline" className="text-[10px]">+{w.events.length - 4}</Badge>}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={backendRequired}
                  onClick={() => {
                    const next: WebhookStatus = w.status === "active" ? "paused" : "active";
                    setWebhookStatus(w.id, next);
                    toast.success(next === "active" ? "Webhook ativado" : "Webhook pausado");
                  }}
                >
                  {w.status === "active" ? "Pausar" : "Ativar"}
                </Button>
                <Button variant="ghost" size="icon" aria-label="Remover" disabled={backendRequired} onClick={() => setConfirmId(w.id)}>
                  <Trash2 className="h-4 w-4 text-destructive" />
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Novo webhook</DialogTitle>
            <DialogDescription>Escolha o endpoint e os eventos que deseja receber.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="webhookssection-campo-1">URL do endpoint</Label>
              <Input id="webhookssection-campo-1"
                placeholder="https://exemplo.com/webhooks/dz23"
                value={form.url}
                onChange={(e) => setForm({ ...form, url: e.target.value })}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="webhookssection-campo-2">Descrição (opcional)</Label>
              <Input id="webhookssection-campo-2"
                placeholder="Ex.: ERP financeiro"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
              />
            </div>
            <div className="space-y-2">
              <Label>Eventos</Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {EVENTS.map((ev) => (
                  <label key={ev.id} className="flex items-center gap-2 rounded-md border border-border p-2 text-sm">
                    <Checkbox checked={form.events.includes(ev.id)} onCheckedChange={() => toggleEvent(ev.id)} />
                    <span className="flex-1">{ev.label}</span>
                    <code className="text-[10px] text-muted-foreground">{ev.id}</code>
                  </label>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button onClick={submit} disabled={backendRequired}>Criar webhook</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!confirmId}
        onOpenChange={(v) => !v && setConfirmId(null)}
        title="Remover webhook?"
        description="Você deixará de receber os eventos configurados para este endpoint."
        destructive
        confirmLabel="Remover"
        onConfirm={() => {
          if (confirmId) {
            if (backendRequired) {
              toast.error("Remocao de webhook requer contrato backend oficial.");
              setConfirmId(null);
              return;
            }
            removeWebhook(confirmId);
            toast.success("Webhook removido");
          }
          setConfirmId(null);
        }}
      />
    </SettingsSection>
  );
}
