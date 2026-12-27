import { useState } from "react";
import { Copy, KeyRound, Plus, Trash2 } from "lucide-react";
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
import type { ApiKeyScope } from "@/types/settings-extra";
import { ApiKeysTab } from "@/pages/developers/components/ApiKeysTab";

const SCOPES: { id: ApiKeyScope; label: string }[] = [
  { id: "read", label: "Leitura" },
  { id: "write", label: "Escrita" },
  { id: "admin", label: "Administração" },
  { id: "billing", label: "Cobrança" },
  { id: "reports", label: "Relatórios" },
  { id: "webhooks", label: "Webhooks" },
];

export function ApiKeysSection() {
  const backendRequired = runtime.USE_REST_API;
  const { apiKeys, createApiKey, revokeApiKey } = useSettingsExtraStore();
  const [open, setOpen] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [form, setForm] = useState<{ name: string; scopes: ApiKeyScope[] }>({ name: "", scopes: ["read"] });
  const [reveal, setReveal] = useState<string | null>(null);

  function toggleScope(scope: ApiKeyScope) {
    setForm((f) => ({
      ...f,
      scopes: f.scopes.includes(scope) ? f.scopes.filter((s) => s !== scope) : [...f.scopes, scope],
    }));
  }

  function submit() {
    if (backendRequired) return toast.error("Não dá para criar chave por aqui. Use a tela de chaves de integração.");
    if (!form.name.trim()) return toast.error("Informe um nome para a chave");
    if (form.scopes.length === 0) return toast.error("Marque pelo menos uma permissão");
    const created = createApiKey(form);
    const full = `${created.prefix}_${Math.random().toString(36).slice(2, 18)}`;
    setReveal(full);
    setForm({ name: "", scopes: ["read"] });
    setOpen(false);
    toast.success("Chave criada", { description: "Copie agora — ela não será exibida novamente." });
  }

  if (backendRequired) {
    return <ApiKeysTab />;
  }

  return (
    <SettingsSection
      title="Chaves de integração"
      description="Chaves para outros programas usarem o DZ23."
      action={
        <Button size="sm" disabled={backendRequired} onClick={() => setOpen(true)}>
          <Plus className="mr-1.5 h-3.5 w-3.5" /> Nova chave
        </Button>
      }
    >
      {apiKeys.length === 0 ? (
        <EmptyState icon={KeyRound} title="Nenhuma chave criada" description="Crie uma chave para ligar outro programa ao DZ23." />
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <thead className="bg-secondary/60 text-xs uppercase text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left">Nome</th>
                <th className="px-3 py-2 text-left">Começo da chave</th>
                <th className="px-3 py-2 text-left">O que pode</th>
                <th className="px-3 py-2 text-left">Criada</th>
                <th className="px-3 py-2 text-left">Status</th>
                <th className="px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {apiKeys.map((k) => (
                <tr key={k.id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium">{k.name}</td>
                  <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{k.prefix}…</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap gap-1">
                      {k.scopes.map((s) => (
                        <Badge key={s} variant="secondary" className="text-[10px]">{SCOPES.find((scope) => scope.id === s)?.label ?? s}</Badge>
                      ))}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {format(new Date(k.createdAt), "dd/MM/yyyy")}
                  </td>
                  <td className="px-3 py-2">
                    {k.revoked ? (
                      <Badge variant="destructive">Revogada</Badge>
                    ) : (
                      <Badge variant="outline">Ativa</Badge>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {!k.revoked && (
                      <Button variant="ghost" size="icon" aria-label={`Revogar a chave ${k.name}`} disabled={backendRequired} onClick={() => setConfirmId(k.id)}>
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Nova chave de integração</DialogTitle>
            <DialogDescription>Escolha um nome e o que ela pode fazer.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label htmlFor="apikeyssection-campo-1">Nome</Label>
              <Input id="apikeyssection-campo-1"
                placeholder="Ex.: Integração ERP"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
              />
            </div>
            <fieldset>
              <legend className="mb-2 text-sm font-medium">O que ela pode fazer</legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {SCOPES.map((s) => (
                  <label key={s.id} className="flex items-center gap-2 rounded-md border border-border p-2 text-sm">
                    <Checkbox
                      checked={form.scopes.includes(s.id)}
                      onCheckedChange={() => toggleScope(s.id)}
                    />
                    <span>{s.label}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button onClick={submit} disabled={backendRequired}>Criar chave</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!reveal} onOpenChange={(v) => !v && setReveal(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Copie sua chave agora</DialogTitle>
            <DialogDescription>Por segurança, o valor completo não será exibido novamente.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">
            <span className="flex-1 break-all">{reveal}</span>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Copiar"
              onClick={() => {
                if (reveal) {
                  void navigator.clipboard.writeText(reveal);
                  toast.success("Chave copiada");
                }
              }}
            >
              <Copy className="h-4 w-4" />
            </Button>
          </div>
          <DialogFooter>
            <Button onClick={() => setReveal(null)}>Fechar</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={!!confirmId}
        onOpenChange={(v) => !v && setConfirmId(null)}
        title="Revogar chave de integração?"
        description="Integrações usando esta chave deixarão de funcionar imediatamente."
        destructive
        confirmLabel="Revogar"
        onConfirm={() => {
          if (confirmId) {
            if (backendRequired) {
              toast.error("Não dá para revogar por aqui. Use a tela de chaves de integração.");
              setConfirmId(null);
              return;
            }
            revokeApiKey(confirmId);
            toast.success("Chave revogada");
          }
          setConfirmId(null);
        }}
      />
    </SettingsSection>
  );
}
