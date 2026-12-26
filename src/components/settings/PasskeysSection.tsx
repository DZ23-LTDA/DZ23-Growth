import { useEffect, useState } from "react";
import { Fingerprint, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { ConfirmDialog } from "@/components/common/ConfirmDialog";
import { EmptyState } from "@/components/common/EmptyState";
import { SettingsSection } from "@/components/common/SettingsSection";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/http/ApiError";
import { PasskeyApiClient, type PasskeySummary } from "@/services/auth/passkey-api-client";

export function PasskeysSection() {
  const companyZone = useCompanyZone();
  const [items, setItems] = useState<PasskeySummary[]>([]);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<PasskeySummary | null>(null);
  const [needsProof, setNeedsProof] = useState(false);

  useEffect(() => {
    let active = true;
    PasskeyApiClient.list().then((result) => { if (active) setItems(result); }).catch(() => toast.error("Não foi possível carregar as passkeys."));
    return () => { active = false; };
  }, []);

  async function register() {
    setBusy(true);
    try {
      const created = await PasskeyApiClient.register(name.trim() || "Meu dispositivo");
      setItems((current) => [created, ...current]);
      setName("");
      toast.success("Passkey cadastrada. Você já pode entrar sem senha.");
    } catch (error) {
      if (ApiError.from(error).details?.serverCode === "AUTH_EMAIL_PROOF_REQUIRED") setNeedsProof(true);
      else toast.error("A passkey não foi cadastrada. Confirme a biometria ou PIN e tente novamente.");
    } finally { setBusy(false); }
  }

  async function remove() {
    if (!removing) return;
    setBusy(true);
    try {
      await PasskeyApiClient.remove(removing.id);
      setItems((current) => current.filter((item) => item.id !== removing.id));
      setRemoving(null);
      toast.success("Passkey removida.");
    } catch { toast.error("Não foi possível remover a passkey."); }
    finally { setBusy(false); }
  }

  return (
    <SettingsSection title="Passkeys" description="Entre usando biometria, reconhecimento facial, PIN do dispositivo ou chave de segurança — sem digitar sua senha.">
      <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1.5"><Label htmlFor="passkey-name">Nome deste dispositivo</Label><Input id="passkey-name" value={name} maxLength={80} placeholder="Ex.: Notebook do escritório" onChange={(event) => setName(event.target.value)} /></div>
        <Button disabled={busy} onClick={() => void register()}><Plus className="mr-2 h-4 w-4" />Adicionar passkey</Button>
      </div>
      {needsProof ? (
        <Alert>
          <AlertDescription>
            Ainda não dá para cadastrar uma passkey: falta confirmar que o e-mail desta conta é seu. Saia, use Esqueci minha senha na tela de entrada e
            crie outra senha pelo link que chega no e-mail, ou entre com o Google. Depois volte aqui e cadastre.
          </AlertDescription>
        </Alert>
      ) : null}
      {items.length === 0 ? <EmptyState icon={Fingerprint} title="Nenhuma passkey cadastrada" description="Adicione este dispositivo para habilitar o acesso sem senha." /> : <ul className="divide-y rounded-md border">{items.map((item) => <li key={item.id} className="flex items-center gap-3 p-3"><div className="rounded-full bg-muted p-2"><Fingerprint className="h-4 w-4" /></div><div className="min-w-0 flex-1"><p className="truncate text-sm font-medium">{item.name}</p><p className="text-xs text-muted-foreground">Criada em {formatInstant(item.createdAt, companyZone, "data")}</p></div>{item.backedUp ? <Badge variant="secondary">Sincronizada</Badge> : <Badge variant="outline">Neste dispositivo</Badge>}<Button size="icon" variant="ghost" aria-label={`Remover ${item.name}`} onClick={() => setRemoving(item)}><Trash2 className="h-4 w-4" /></Button></li>)}</ul>}
      <ConfirmDialog open={Boolean(removing)} onOpenChange={(open) => !open && setRemoving(null)} title="Remover passkey?" description="Este dispositivo deixará de autenticar a conta com esta passkey. As demais passkeys continuarão funcionando." destructive confirmLabel="Remover" onConfirm={() => void remove()} />
    </SettingsSection>
  );
}
