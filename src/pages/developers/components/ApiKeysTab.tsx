import { useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, KeyRound, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Checkbox } from "@/components/ui/checkbox";
import { useApiKeys, useCreateApiKey, useRevokeApiKey, useRotateApiKey, useToggleApiKey, useUpdateApiKey } from "@/services/hooks/useDeveloper";
import type { ApiKey, ApiKeyPermission, ApiKeyUsageKind, DeveloperEnvironment } from "@/types/developer";
import { PUBLIC_SCOPES } from "../../../../backend/shared/src/public-scopes";
import { CopyButton, Labeled } from "../_shared";
import { ALL_PERMISSIONS, ENVIRONMENT_NAME } from "../_shared-constants";
import { ApiError } from "@/lib/http/ApiError";
import { friendlyMessage, toastFromApiError } from "@/lib/http/errorMapper";

const EMPTY_FORM: { name: string; description: string; environment: DeveloperEnvironment; usageKind: ApiKeyUsageKind | ""; permissions: ApiKeyPermission[]; expiresAt: string; ipAllowlist: string } = {
  name: "", description: "", environment: "production", usageKind: "", permissions: [], expiresAt: "", ipAllowlist: "",
};
const USAGE: Record<ApiKeyUsageKind, { name: string; detail: string }> = {
  ia: { name: "Um assistente de IA", detail: "Lê até 20 mil linhas por dia." },
  sistema: { name: "Um sistema (loja, site ou outro programa)", detail: "Lê até 200 mil linhas por dia." },
};

function PermissionBoxes({ value, onChange }: { value: ApiKeyPermission[]; onChange: (next: ApiKeyPermission[]) => void }) {
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {ALL_PERMISSIONS.map((p) => (
        <label key={p} className="flex min-h-6 items-center gap-2 text-xs">
          <Checkbox checked={value.includes(p)} onCheckedChange={(c) => onChange(c ? [...value, p] : value.filter((x) => x !== p))} />
          {PUBLIC_SCOPES[p].label}
        </label>
      ))}
    </div>
  );
}

type Editing = { key: ApiKey; permissions: ApiKeyPermission[] };

export function ApiKeysTab() {
  const keysQuery = useApiKeys();
  const keys = keysQuery.data ?? [];
  const create = useCreateApiKey();
  const toggle = useToggleApiKey();
  const revoke = useRevokeApiKey();
  const update = useUpdateApiKey();
  const rotate = useRotateApiKey();

  const [open, setOpen] = useState(false);
  const [oneTime, setOneTime] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [editing, setEditing] = useState<Editing | null>(null);
  /** `resume`: mudança recusada que volta para a pessoa salvar depois de receber o segredo novo. */
  const [rotating, setRotating] = useState<{ key: ApiKey; resume: Editing | null } | null>(null);
  const [resume, setResume] = useState<Editing | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  function closeSecret() {
    setOneTime(null);
    setOpen(false);
    setEditing(resume);
    setResume(null);
  }

  async function savePermissions() {
    if (!editing) return;
    if (editing.permissions.length === 0) return setProblem("Marque pelo menos uma permissão.");
    setProblem(null);
    try {
      await update.mutateAsync({ id: editing.key.id, patch: { permissions: editing.permissions } });
      setEditing(null);
      toast.success("Permissões da chave atualizadas");
    } catch (error) {
      if (ApiError.from(error).details?.serverCode === "DEVELOPER_API_KEY_ROTATE_REQUIRED") {
        setRotating({ key: editing.key, resume: editing });
        setEditing(null);
        return;
      }
      setProblem(friendlyMessage(error));
    }
  }

  async function generateSecret() {
    if (!rotating) return;
    setProblem(null);
    try {
      const secret = await rotate.mutateAsync(rotating.key.id);
      setResume(rotating.resume);
      setRotating(null);
      setOneTime(secret);
    } catch (error) {
      setProblem(friendlyMessage(error));
    }
  }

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
      toast.success("Chave criada");
    } catch (error) {
      toastFromApiError(error);
    }
  }

  return (
    <>
      <Card>
        <CardHeader className="flex flex-row items-center justify-between space-y-0">
          <CardTitle>Chaves de integração</CardTitle>
          <Button size="sm" onClick={() => setOpen(true)}><Plus className="mr-1.5 h-4 w-4" />Nova chave de integração</Button>
        </CardHeader>
        <CardContent>
          {keysQuery.isError ? (
            <Alert variant="destructive">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Chaves de integração indisponíveis</AlertTitle>
              <AlertDescription>
                {friendlyMessage(keysQuery.error)}. Não dá para criar chave enquanto a lista não carregar. Atualize a página e tente de novo.
              </AlertDescription>
            </Alert>
          ) : keysQuery.isLoading ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Carregando as chaves...
            </div>
          ) : keys.length === 0 ? (
            <div className="rounded-md border border-dashed p-8 text-center text-sm text-muted-foreground">
              Nenhuma chave de integração criada ainda.
            </div>
          ) : (
            <Table>
              <TableHeader><TableRow>
                <TableHead>Nome</TableHead><TableHead>Chave</TableHead><TableHead>Tipo</TableHead>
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
                    <TableCell><Badge variant={k.environment === "production" ? "default" : "secondary"}>{ENVIRONMENT_NAME[k.environment]}</Badge></TableCell>
                    <TableCell className="text-xs text-muted-foreground">{k.usageKind === "sistema" ? "Sistema" : "Assistente de IA"}</TableCell>
                    <TableCell className="min-w-48 text-xs text-muted-foreground">{k.permissions.map((p) => PUBLIC_SCOPES[p]?.label ?? p).join(", ")}</TableCell>
                    <TableCell><Badge variant={k.active ? "default" : "outline"}>{k.active ? "Ativa" : "Inativa"}</Badge></TableCell>
                    <TableCell className="text-right">
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button size="sm" variant="outline" aria-label={`Mudar o que ${k.name} pode fazer`} onClick={() => { setProblem(null); setEditing({ key: k, permissions: k.permissions }); }}>Permissões</Button>
                        <Button size="sm" variant="outline" aria-label={`Gerar novo segredo de ${k.name}`} onClick={() => { setProblem(null); setRotating({ key: k, resume: null }); }}><KeyRound className="mr-1.5 h-3.5 w-3.5" />Gerar novo segredo</Button>
                        <Button size="sm" variant="outline" disabled={toggle.isPending} onClick={() => toggle.mutate(k.id, { onError: (error) => toastFromApiError(error) })}>{k.active ? "Desativar" : "Ativar"}</Button>
                        <Button size="sm" variant="outline" aria-label={`Revogar a chave ${k.name}`} disabled={revoke.isPending} onClick={() => {
                          if (confirm(`Revogar a chave "${k.name}"? Esta ação é permanente.`)) {
                            revoke.mutate(k.id, {
                              onSuccess: () => toast.success("Chave revogada"),
                              onError: (error) => toastFromApiError(error),
                            });
                          }
                        }}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></Button>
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
            <DialogTitle>Nova chave de integração</DialogTitle>
            <DialogDescription>A chave deixa outro programa usar o DZ23 em seu nome. Marque só o que ele precisa.</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Labeled label="Nome da integração">{(field) => <Input {...field} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />}</Labeled>
            <Labeled label="Descrição (opcional)">{(field) => <Textarea {...field} rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />}</Labeled>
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
            <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
              <Labeled
                label="Tipo de chave"
                hint={form.environment === "sandbox"
                  ? <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 p-2 text-foreground">Atenção: chave de teste só funciona em uma empresa marcada como empresa de teste. Em uma empresa de verdade, tudo o que o programa pedir com ela é recusado.</p>
                  : <p>Para a empresa que você usa no dia a dia. Em uma empresa marcada como empresa de teste, ela é recusada.</p>}
              >
                {(field) => (
                  <Select value={form.environment} onValueChange={(v: DeveloperEnvironment) => setForm({ ...form, environment: v })}>
                    <SelectTrigger {...field}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="production">{ENVIRONMENT_NAME.production}</SelectItem>
                      <SelectItem value="sandbox">{ENVIRONMENT_NAME.sandbox}</SelectItem>
                    </SelectContent>
                  </Select>
                )}
              </Labeled>
              <Labeled label="Vale até (opcional)">{(field) => <Input {...field} type="date" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} />}</Labeled>
            </div>
            <Labeled label="Endereços de internet (IP) liberados (opcional)" hint="Só esses endereços poderão usar a chave. Separe por vírgula; em branco, não há essa restrição.">
              {(field) => <Input {...field} value={form.ipAllowlist} onChange={(e) => setForm({ ...form, ipAllowlist: e.target.value })} placeholder="Ex.: 203.0.113.10" />}
            </Labeled>
            <fieldset>
              <legend className="mb-2 text-sm font-medium">O que ela pode fazer</legend>
              <PermissionBoxes value={form.permissions} onChange={(permissions) => setForm((f) => ({ ...f, permissions }))} />
            </fieldset>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button disabled={create.isPending || keysQuery.isError} onClick={submit}>Criar chave</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!editing} onOpenChange={(o) => { if (!o && !update.isPending) setEditing(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>O que esta chave pode fazer</DialogTitle>
            <DialogDescription>{editing?.key.name}: marque só o que ela precisa.</DialogDescription>
          </DialogHeader>
          {editing && <PermissionBoxes value={editing.permissions} onChange={(permissions) => setEditing({ ...editing, permissions })} />}
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={update.isPending} onClick={() => setEditing(null)}>Cancelar</Button>
            <Button disabled={update.isPending} onClick={savePermissions}>Salvar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!rotating} onOpenChange={(o) => { if (!o && !rotate.isPending) setRotating(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Gerar novo segredo?</DialogTitle>
            <DialogDescription>{rotating?.key.name}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2 text-sm">
            {rotating?.resume && <p>O segredo desta chave está com outra pessoa. Para mudar o que a chave pode, gere antes um segredo novo. Depois você volta para salvar a mudança.</p>}
            <p>O segredo antigo para de valer na hora. Quem usa esta chave precisa trocar pelo novo; até lá, o programa ligado a ela deixa de funcionar.</p>
            {rotating && !rotating.key.active && <p>Esta chave está inativa e volta a ficar ativa com o segredo novo.</p>}
            <p>O novo aparece uma vez só. Tenha onde guardar.</p>
          </div>
          {problem && <p role="alert" className="text-sm text-destructive">{problem}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={rotate.isPending} onClick={() => setRotating(null)}>Cancelar</Button>
            <Button disabled={rotate.isPending} onClick={generateSecret}>Gerar novo segredo</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!oneTime} onOpenChange={(o) => { if (!o) closeSecret(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Salve esta chave agora</DialogTitle>
            <DialogDescription>Ela será exibida apenas uma vez. Depois, ficará mascarada.</DialogDescription>
          </DialogHeader>
          <code className="block rounded-md border bg-muted/40 p-3 text-xs break-all">{oneTime}</code>
          <DialogFooter>
            {oneTime && <CopyButton value={oneTime} label="Copiar chave" />}
            <Button onClick={closeSecret}>Já salvei</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
