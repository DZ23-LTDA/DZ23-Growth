import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Plus, Trash2, Webhook as WebhookIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import {
  useApiEvents, useCreateWebhook, useDeleteWebhook, useTestWebhook,
  useToggleWebhook, useWebhooks,
} from "@/services/hooks/useDeveloper";
import type { DeveloperEnvironment, WebhookEventName } from "@/types/developer";
import { CopyButton, Labeled } from "../_shared";
import { friendlyMessage, toastFromApiError } from "@/lib/http/errorMapper";

export function WebhooksTab() {
  const webhooksQuery = useWebhooks();
  const webhooks = webhooksQuery.data ?? [];
  const create = useCreateWebhook();
  const del = useDeleteWebhook();
  const toggle = useToggleWebhook();
  const test = useTestWebhook();
  const [open, setOpen] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null);
  const { data: events = [] } = useApiEvents();
  const [form, setForm] = useState<{ name: string; url: string; environment: DeveloperEnvironment; events: WebhookEventName[] }>({
    name: "", url: "", environment: "sandbox", events: ["contact.created"],
  });

  async function submit() {
    if (!form.name.trim() || !form.url.trim()) return toast.error("Preencha nome e URL");
    if (form.events.length === 0) return toast.error("Selecione pelo menos um evento");
    const urlError = validateWebhookUrl(form.url, form.environment);
    if (urlError) return toast.error(urlError);

    try {
      const result = await create.mutateAsync({
        name: form.name.trim(),
        url: form.url.trim(),
        events: form.events,
        environment: form.environment,
        retryPolicy: "exponential",
        timeoutMs: 8000,
        headers: {},
        active: true,
      });
      if (result?.oneTimeSecret) setOneTimeSecret(result.oneTimeSecret);
      toast.success("Webhook criado");
      setForm({ name: "", url: "", environment: "sandbox", events: ["contact.created"] });
      setOpen(false);
    } catch (error) {
      toastFromApiError(error);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Webhooks</CardTitle>
          <Button size="sm" onClick={() => setOpen(true)}><Plus className="mr-1.5 h-4 w-4" />Novo webhook</Button>
        </CardHeader>
        <CardContent>
          {webhooksQuery.isError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Webhooks indisponíveis</AlertTitle>
              <AlertDescription>
                {friendlyMessage(webhooksQuery.error)}. A criação de webhooks fica bloqueada até o contrato /api/developer/webhooks responder.
              </AlertDescription>
            </Alert>
          ) : webhooksQuery.isLoading ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Carregando webhooks reais do backend...
            </div>
          ) : webhooks.length === 0 ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Nenhum webhook configurado.
            </div>
          ) : (
            <Table>
              <TableHeader><TableRow>
                <TableHead>Nome</TableHead><TableHead>URL</TableHead><TableHead>Eventos</TableHead>
                <TableHead>Status</TableHead><TableHead className="text-right">Ações</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {webhooks.map((w) => (
                  <TableRow key={w.id}>
                    <TableCell className="font-medium">{w.name}</TableCell>
                    <TableCell className="max-w-[260px] truncate text-xs"><code>{w.url}</code></TableCell>
                    <TableCell><Badge variant="secondary">{w.events.length} evento(s)</Badge></TableCell>
                    <TableCell><Badge variant={w.active ? "default" : "outline"}>{w.active ? "Ativo" : "Inativo"}</Badge></TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" disabled={test.isPending} onClick={async () => {
                          try {
                            const r = await test.mutateAsync({ id: w.id, event: w.events[0] });
                            if (r?.ok) toast.success(`Teste OK em ${r.durationMs}ms`);
                            else toast.error(`Falha (${r?.status})`);
                          } catch (error) {
                            toastFromApiError(error);
                          }
                        }}><WebhookIcon className="h-3.5 w-3.5" /></Button>
                        <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate({ id: w.id, active: !w.active }, { onError: (error) => toastFromApiError(error) })}>{w.active ? "Pausar" : "Ativar"}</Button>
                        <Button size="sm" variant="outline" disabled={del.isPending} onClick={() => {
                          if (confirm("Excluir webhook?")) {
                            del.mutate(w.id, {
                              onSuccess: () => toast.success("Removido"),
                              onError: (error) => toastFromApiError(error),
                            });
                          }
                        }}><Trash2 className="h-3.5 w-3.5" /></Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader><DialogTitle>Novo webhook</DialogTitle></DialogHeader>
          <div className="space-y-3">
            <Labeled label="Nome"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Labeled>
            <Labeled label="URL do endpoint"><Input value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} placeholder="https://meu-app.com/webhook" /></Labeled>
            <Labeled label="Ambiente">
              <Select value={form.environment} onValueChange={(v: DeveloperEnvironment) => setForm({ ...form, environment: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="sandbox">Sandbox</SelectItem>
                  <SelectItem value="production">Produção</SelectItem>
                </SelectContent>
              </Select>
            </Labeled>
            <div>
              <Label className="mb-2 block">Eventos assinados</Label>
              <div className="grid max-h-48 grid-cols-2 gap-1 overflow-auto rounded-md border p-2">
                {events.map((ev) => (
                  <label key={ev.name} className="flex items-center gap-2 text-xs">
                    <Checkbox
                      checked={form.events.includes(ev.name)}
                      onCheckedChange={(c) =>
                        setForm((f) => ({
                          ...f,
                          events: c ? [...f.events, ev.name] : f.events.filter((x) => x !== ev.name),
                        }))
                      }
                    />
                    <code>{ev.name}</code>
                  </label>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button disabled={create.isPending || webhooksQuery.isError} onClick={submit}>Criar webhook</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!oneTimeSecret} onOpenChange={(visible) => { if (!visible) setOneTimeSecret(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Salve este segredo do webhook agora</DialogTitle>
            <DialogDescription>Ele será exibido apenas uma vez. Depois, ficará mascarado.</DialogDescription>
          </DialogHeader>
          <code className="block rounded-md border bg-muted/40 p-3 text-xs break-all">{oneTimeSecret}</code>
          <DialogFooter>
            {oneTimeSecret && <CopyButton value={oneTimeSecret} label="Copiar segredo" />}
            <Button onClick={() => setOneTimeSecret(null)}>Já salvei</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function validateWebhookUrl(value: string, environment: DeveloperEnvironment): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "Informe uma URL válida.";
  }

  const localhost = ["localhost", "127.0.0.1", "::1"].includes(parsed.hostname);
  if (parsed.protocol === "https:") return null;
  if (environment === "sandbox" && localhost && parsed.protocol === "http:") return null;
  return "Webhooks de produção exigem HTTPS. Sandbox aceita HTTP apenas para localhost.";
}
