import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useApiKeys, useCreateApiKey, useRevokeApiKey, useToggleApiKey } from "@/services/hooks/useDeveloper";
import type { ApiKeyPermission, ApiKeyUsageKind, DeveloperEnvironment } from "@/types/developer";
import { PUBLIC_SCOPES } from "../../../../backend/shared/src/public-scopes";
import { CopyButton, Labeled } from "../_shared";
import { ALL_PERMISSIONS } from "../_shared-constants";
import { friendlyMessage, toastFromApiError } from "@/lib/http/errorMapper";

const EMPTY_FORM: { name: string; description: string; environment: DeveloperEnvironment; usageKind: ApiKeyUsageKind | ""; permissions: ApiKeyPermission[]; expiresAt: string; ipAllowlist: string } = {
  name: "", description: "", environment: "sandbox", usageKind: "", permissions: [], expiresAt: "", ipAllowlist: "",
};
const USAGE: Record<ApiKeyUsageKind, { name: string; detail: string }> = {
  ia: { name: "Um assistente de IA", detail: "Lê até 20 mil linhas por dia." },
  sistema: { name: "Um sistema (loja, site ou outro programa)", detail: "Lê até 200 mil linhas por dia." },
};

export function ApiKeysTab() {
  const keysQuery = useApiKeys();
  const keys = keysQuery.data ?? [];
  const create = useCreateApiKey();
  const toggle = useToggleApiKey();
  const revoke = useRevokeApiKey();

  const [open, setOpen] = useState(false);
  const [oneTime, setOneTime] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);

  async function submit() {
    if (!form.name.trim()) return toast.error("Informe um nome");
    if (!form.usageKind) return toast.error("Diga quem vai usar esta chave");
    if (form.permissions.length === 0) return toast.error("Selecione pelo menos uma permissão");

    try {
      const r = await create.mutateAsync({
        name: form.name.trim(),
        description: form.description.trim() || undefined,
        environment: form.environment,
        usageKind: form.usageKind,
        permissions: form.permissions,
        expiresAt: form.expiresAt || undefined,
        ipAllowlist: form.ipAllowlist.split(",").map((s) => s.trim()).filter(Boolean),
      });
      setOneTime(r.oneTimeToken);
      setForm(EMPTY_FORM);
      toast.success("API Key criada");
    } catch (error) {
      toastFromApiError(error);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>API Keys</CardTitle>
          <Button size="sm" onClick={() => setOpen(true)}><Plus className="mr-1.5 h-4 w-4" />Nova API Key</Button>
        </CardHeader>
        <CardContent>
          {keysQuery.isError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>API Keys indisponíveis</AlertTitle>
              <AlertDescription>
                {friendlyMessage(keysQuery.error)}. A criação de chaves fica bloqueada até o contrato /api/developer/api-keys responder.
              </AlertDescription>
            </Alert>
          ) : keysQuery.isLoading ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Carregando chaves reais do backend...
            </div>
          ) : keys.length === 0 ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Nenhuma API Key criada ainda.
            </div>
          ) : (
            <Table>
              <TableHeader><TableRow>
                <TableHead>Nome</TableHead><TableHead>Token</TableHead><TableHead>Ambiente</TableHead>
                <TableHead>Quem usa</TableHead><TableHead>O que pode</TableHead><TableHead>Status</TableHead><TableHead className="text-right">Ações</TableHead>
              </TableRow></TableHeader>
              <TableBody>
                {keys.map((k) => (
                  <TableRow key={k.id}>
                    <TableCell>
                      <div className="font-medium">{k.name}</div>
                      {k.description && <div className="text-xs text-muted-foreground">{k.description}</div>}
                    </TableCell>
                    <TableCell><code className="text-xs">{k.maskedToken}</code></TableCell>
                    <TableCell><Badge variant={k.environment === "production" ? "default" : "secondary"}>{k.environment}</Badge></TableCell>
                    <TableCell className="text-xs text-muted-foreground">{k.usageKind === "sistema" ? "Sistema" : "Assistente de IA"}</TableCell>
                    <TableCell className="min-w-48 text-xs text-muted-foreground">{k.permissions.map((p) => PUBLIC_SCOPES[p]?.label ?? p).join(", ")}</TableCell>
                    <TableCell><Badge variant={k.active ? "default" : "outline"}>{k.active ? "Ativa" : "Inativa"}</Badge></TableCell>
                    <TableCell className="text-right">
                      <div className="flex justify-end gap-2">
                        <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate(k.id, { onError: (error) => toastFromApiError(error) })}>{k.active ? "Desativar" : "Ativar"}</Button>
                        <Button size="sm" variant="outline" disabled={revoke.isPending} onClick={() => {
                          if (confirm(`Revogar a chave "${k.name}"? Esta ação é permanente.`)) {
                            revoke.mutate(k.id, {
                              onSuccess: () => toast.success("Chave revogada"),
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
          <DialogHeader>
            <DialogTitle>Nova API Key</DialogTitle>
            <DialogDescription>A chave deixa outro programa usar o DZ23 em seu nome. Marque só o que ele precisa.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Labeled label="Nome da integração"><Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Labeled>
            <Labeled label="Descrição"><Textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Labeled>
            <fieldset>
              <legend className="mb-2 text-sm font-medium">Quem vai usar esta chave?</legend>
              <div className="grid gap-2">
                {(Object.keys(USAGE) as ApiKeyUsageKind[]).map((kind) => (
                  <label key={kind} className="flex min-h-6 items-start gap-2 text-sm">
                    <input type="radio" name="quem-usa-a-chave" className="mt-1" checked={form.usageKind === kind} onChange={() => setForm({ ...form, usageKind: kind })} />
                    <span>{USAGE[kind].name}<span className="block text-xs text-muted-foreground">{USAGE[kind].detail}</span></span>
                  </label>
                ))}
              </div>
              <p className="mt-2 text-xs text-muted-foreground">Depois de criada, a chave não muda de tipo. Para trocar, crie outra.</p>
            </fieldset>
            <div className="grid grid-cols-2 gap-3">
              <Labeled label="Ambiente">
                <Select value={form.environment} onValueChange={(v: DeveloperEnvironment) => setForm({ ...form, environment: v })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="sandbox">Sandbox</SelectItem>
                    <SelectItem value="production">Produção</SelectItem>
                  </SelectContent>
                </Select>
              </Labeled>
              <Labeled label="Expira em"><Input type="date" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} /></Labeled>
            </div>
            <Labeled label="IP allowlist (separe por vírgula)">
              <Input value={form.ipAllowlist} onChange={(e) => setForm({ ...form, ipAllowlist: e.target.value })} placeholder="0.0.0.0/0" />
            </Labeled>
            <div>
              <Label className="mb-2 block">O que ela pode fazer</Label>
              <div className="grid grid-cols-2 gap-2">
                {ALL_PERMISSIONS.map((p) => (
                  <label key={p} className="flex min-h-6 items-center gap-2 text-xs">
                    <Checkbox
                      checked={form.permissions.includes(p)}
                      onCheckedChange={(c) =>
                        setForm((f) => ({
                          ...f,
                          permissions: c ? [...f.permissions, p] : f.permissions.filter((x) => x !== p),
                        }))
                      }
                    />
                    {PUBLIC_SCOPES[p].label}
                  </label>
                ))}
              </div>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button disabled={create.isPending || keysQuery.isError} onClick={submit}>Criar chave</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!oneTime} onOpenChange={(o) => { if (!o) { setOneTime(null); setOpen(false); } }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Salve esta chave agora</DialogTitle>
            <DialogDescription>Ela será exibida apenas uma vez. Depois, ficará mascarada.</DialogDescription>
          </DialogHeader>
          <code className="block rounded-md border bg-muted/40 p-3 text-xs break-all">{oneTime}</code>
          <DialogFooter>
            {oneTime && <CopyButton value={oneTime} label="Copiar chave" />}
            <Button onClick={() => { setOneTime(null); setOpen(false); }}>Já salvei</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
