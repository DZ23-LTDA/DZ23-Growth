import { useEffect, useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { runtime } from "@/config/runtime";
import { AuthApiClient, type OwnApiKey } from "@/services/auth/auth-api-client";

const EMPTY = { current: "", next: "", confirm: "" };

/** Troca da própria senha. As chaves de API que a pessoa criou aparecem já marcadas para desligar junto: quem sabia a senha antiga pode tê-las. */
export function ChangePasswordDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [data, setData] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [keys, setKeys] = useState<OwnApiKey[] | "carregando" | "erro">("carregando");
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!open || !runtime.USE_REST_API) return;
    let active = true;
    setKeys("carregando");
    setKept(new Set());
    AuthApiClient.ownApiKeys().then((list) => { if (active) setKeys(list); }, () => { if (active) setKeys("erro"); });
    return () => { active = false; };
  }, [open]);

  const submit = async () => {
    if (data.next.length < 12) return toast.error("A nova senha deve ter ao menos 12 caracteres");
    if (data.next !== data.confirm) return toast.error("Confirmação não confere");
    if (!runtime.USE_REST_API) return toast.error("A alteração segura de senha exige conexão com o servidor.");
    setSaving(true);
    try {
      const result = await AuthApiClient.changePassword({
        currentPassword: data.current, newPassword: data.next, ...(Array.isArray(keys) ? { keepApiKeyIds: [...kept] } : {}),
      });
      const off = result.suspendedApiKeys.length;
      toast.success("Senha alterada com segurança", {
        description: [
          result.revokedOtherSessions > 0
            ? `${result.revokedOtherSessions} outra(s) sessão(ões) foram encerradas.`
            : "Esta sessão foi mantida; não havia outras sessões abertas.",
          ...(off > 0 ? [`${off} chave(s) de API desligada(s).`] : []),
        ].join(" "),
      });
      setData(EMPTY);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Não foi possível alterar a senha.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Alterar senha</DialogTitle>
          <DialogDescription>A alteração de senha é processada pelo serviço oficial de autenticação.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <Field label="Senha atual"><Input autoComplete="current-password" disabled={saving} type="password" value={data.current} onChange={(e) => setData({ ...data, current: e.target.value })} /></Field>
          <Field label="Nova senha"><Input autoComplete="new-password" disabled={saving} type="password" value={data.next} onChange={(e) => setData({ ...data, next: e.target.value })} /></Field>
          <Field label="Confirmar nova senha"><Input autoComplete="new-password" disabled={saving} type="password" value={data.confirm} onChange={(e) => setData({ ...data, confirm: e.target.value })} /></Field>
          <p className="text-xs text-muted-foreground">Use pelo menos 12 caracteres. Ao confirmar, outros dispositivos conectados serão desconectados automaticamente.</p>
          <OwnKeys
            keys={keys} kept={kept} disabled={saving}
            onToggle={(id) => setKept((current) => { const next = new Set(current); if (!next.delete(id)) next.add(id); return next; })}
          />
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button
            disabled={saving || !data.current || !data.next || !data.confirm || (runtime.USE_REST_API && keys === "carregando")}
            onClick={() => void submit()}
          >
            {saving ? "Alterando..." : "Confirmar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function OwnKeys({ keys, kept, disabled, onToggle }: { keys: OwnApiKey[] | "carregando" | "erro"; kept: ReadonlySet<string>; disabled: boolean; onToggle: (id: string) => void }) {
  const prefix = useId();
  if (keys === "erro") {
    return <p role="alert" className="text-sm">Não foi possível ver as chaves de API que você criou. Elas continuam ligadas: confira em Chaves de integração depois de trocar a senha.</p>;
  }
  if (keys === "carregando" || keys.length === 0) return null;
  return (
    <fieldset className="space-y-2 rounded-md border border-border p-3">
      <legend className="px-1 text-sm font-medium">Chaves de API que você criou</legend>
      <p className="text-xs text-muted-foreground">As marcadas desligam junto com a troca, e os sistemas que usam cada uma param de entrar. Desmarque só as que devem continuar.</p>
      <ul className="max-h-40 space-y-2 overflow-y-auto">
        {keys.map((key) => (
          <li key={key.id} className="flex items-start gap-2">
            <Checkbox id={`${prefix}-${key.id}`} disabled={disabled} checked={!kept.has(key.id)} onCheckedChange={() => onToggle(key.id)} />
            <label htmlFor={`${prefix}-${key.id}`} className="min-w-0 text-sm">
              Desligar {key.name} <code className="break-all text-xs text-muted-foreground">{key.maskedToken}</code>
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}
