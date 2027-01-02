import { useEffect, useRef, useState } from "react";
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
import { RecoveryCodesList } from "@/components/auth/RecoveryCodesList";
import { EmailProofNotice } from "@/components/auth/EmailProofNotice";
import { useAuthStore } from "@/stores/authStore";
import { ApiError } from "@/lib/http/ApiError";
import { PasskeyApiClient, type PasskeySummary } from "@/services/auth/passkey-api-client";
import { deviceWord, suggestPasskeyName } from "@/services/auth/passkey-names";
import { PASSKEY_UNSUPPORTED, passkeyErrorMessage, passkeySupported, serverCodeOf } from "@/services/auth/passkey-errors";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";

const LAST_METHOD =
  "Esta é a única forma de entrar na sua conta, por isso ela não foi removida. Adicione outra chave de acesso, ou crie uma senha por Esqueci minha senha na tela de entrada, e tente de novo.";

function removedMessage(revoked: number | undefined): string {
  return revoked ? `Chave de acesso removida. Outras sessões encerradas: ${revoked}.` : "Chave de acesso removida.";
}

/** `onCodesCreated`: a primeira chave trouxe os códigos de recuperação, e quem os mostra precisa se atualizar. */
export function PasskeysSection({ onCodesCreated }: { onCodesCreated?: () => void } = {}) {
  const companyZone = useCompanyZone();
  const supported = passkeySupported();
  const device = deviceWord();
  const [items, setItems] = useState<PasskeySummary[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<PasskeySummary | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [proofMissing, setProofMissing] = useState(false);
  const [canSendEmail, setCanSendEmail] = useState(true);
  const email = useAuthStore((state) => state.user?.email ?? "");
  const addRef = useRef<HTMLButtonElement>(null);
  // O foco volta só depois que os botões deixam de estar desativados.
  const focusNext = useRef<HTMLElement | null>(null);
  const removeButton = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    PasskeyApiClient.list()
      .then((result) => {
        if (!active) return;
        setItems(result.passkeys);
        // Explica o que falta antes de a pessoa tentar; o servidor continua sendo quem recusa.
        setProofMissing(result.emailProven === false);
        setCanSendEmail(result.canSendEmail !== false);
      })
      .catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; };
  }, [attempt]);

  useEffect(() => {
    if (busy || !focusNext.current) return;
    const target = focusNext.current;
    focusNext.current = null;
    (target.isConnected ? target : addRef.current)?.focus();
  }, [busy]);

  async function register() {
    setNotice(null);
    setBusy(true);
    focusNext.current = addRef.current;
    try {
      const { recoveryCodes, ...created } = await PasskeyApiClient.register(name.trim() || ((saved) => suggestPasskeyName(saved, (items ?? []).map((item) => item.name))));
      setItems((current) => [created, ...(current ?? [])]);
      void refreshSecondFactor().catch(() => undefined);
      setName("");
      if (recoveryCodes?.length) {
        setCodes(recoveryCodes);
        onCodesCreated?.();
      }
      toast.success("Chave de acesso criada. Você já pode entrar sem digitar a senha.");
    } catch (error) {
      if (serverCodeOf(error) === "AUTH_EMAIL_PROOF_REQUIRED") setProofMissing(true);
      else setNotice(passkeyErrorMessage(error, "A chave de acesso não foi criada. Tente de novo."));
    } finally { setBusy(false); }
  }

  async function remove(target: PasskeySummary) {
    setNotice(null);
    setBusy(true);
    focusNext.current = removeButton.current;
    try {
      const { revokedOtherSessions } = await PasskeyApiClient.remove(target.id);
      setItems((current) => (current ?? []).filter((item) => item.id !== target.id));
      focusNext.current = addRef.current;
      toast.success(removedMessage(revokedOtherSessions));
    } catch (error) {
      if (serverCodeOf(error) === "AUTH_LAST_SIGN_IN_METHOD") setNotice(LAST_METHOD);
      else if (serverCodeOf(error) === "PASSKEY_NOT_FOUND") setAttempt((value) => value + 1);
      else setNotice(passkeyErrorMessage(error, ApiError.from(error).message || "Não foi possível remover a chave de acesso."));
    } finally { setBusy(false); }
  }

  async function reactivate(target: PasskeySummary, button: HTMLElement) {
    setNotice(null);
    setBusy(true);
    focusNext.current = button;
    try {
      const saved = await PasskeyApiClient.reactivate(target.id);
      setItems((current) => (current ?? []).map((item) => (item.id === saved.id ? saved : item)));
      toast.success("Chave de acesso reativada.");
    } catch (error) {
      setNotice(passkeyErrorMessage(error, "Não foi possível reativar a chave de acesso. Tente de novo."));
    } finally { setBusy(false); }
  }

  function cancelRemoval(open: boolean) {
    if (open) return;
    setRemoving(null);
    const target = removeButton.current;
    setTimeout(() => { if (document.activeElement === document.body) target?.focus(); }, 0);
  }

  return (
    <SettingsSection title="Chaves de acesso" description="Entre com o rosto, a digital ou o PIN do aparelho, sem digitar a senha. A senha continua valendo.">
      <p className="text-sm text-muted-foreground">
        {device === "computador"
          ? "Dá para salvar neste computador (Windows Hello ou Touch ID) ou no celular, lendo o QR code que o navegador mostra. Vale cadastrar os dois."
          : `Dá para salvar neste ${device}, com a digital, o rosto ou o PIN, ou em outro aparelho, pela opção que o navegador mostra. Vale cadastrar dois.`}
      </p>
      <p role="note" className="rounded-md border p-3 text-sm">
        {device === "computador"
          ? "Em computador compartilhado, não salve a chave nele: quem souber o PIN daquele Windows pode entrar na sua conta. Ali, prefira usar a chave do celular pelo QR code."
          : `Se este ${device} é compartilhado, não salve a chave nele: quem souber o PIN de desbloqueio pode entrar na sua conta.`}
      </p>
      <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1.5"><Label htmlFor="access-key-name">Nome da chave de acesso</Label><Input id="access-key-name" value={name} maxLength={80} placeholder="Se ficar em branco, sugerimos um nome" onChange={(event) => setName(event.target.value)} /></div>
        <Button ref={addRef} disabled={busy || !supported || proofMissing} onClick={() => void register()}><Plus className="mr-2 h-4 w-4" aria-hidden="true" />Adicionar nova chave de acesso</Button>
      </div>
      {codes ? <RecoveryCodesList codes={codes} onDone={() => { setCodes(null); setTimeout(() => addRef.current?.focus(), 0); }} /> : null}
      {items?.some((item) => item.deviceType === "multiDevice") ? (
        <p className="text-sm text-muted-foreground">Sincronizada: ela acompanha a sua conta Google, Apple ou o seu gerenciador de senhas.</p>
      ) : null}
      {!supported ? <p className="text-sm text-muted-foreground">{PASSKEY_UNSUPPORTED} Use outro navegador ou aparelho para cadastrar.</p> : null}
      {proofMissing ? <EmailProofNotice email={email} canSend={canSendEmail} /> : null}
      {items?.some((item) => item.suspended) ? (
        <p role="note" className="rounded-md border p-3 text-sm">
          Você redefiniu a senha, e as chaves de acesso ficaram suspensas. Reative só as que você reconhece, usando o próprio aparelho, e remova as outras.
        </p>
      ) : null}
      {notice ? <Alert variant="destructive"><AlertDescription>{notice}</AlertDescription></Alert> : null}
      {loadFailed ? (
        <div role="alert" className="space-y-2 rounded-md border border-destructive/40 p-4 text-sm">
          <p>Não foi possível carregar as suas chaves de acesso.</p>
          <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Tentar de novo</Button>
        </div>
      ) : items === null ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando as chaves de acesso...</p>
      ) : items.length === 0 ? (
        <EmptyState icon={Fingerprint} title="Nenhuma chave de acesso" description="Adicione uma para entrar sem digitar a senha." />
      ) : (
        <ul aria-label="Suas chaves de acesso" className="divide-y rounded-md border">
          {items.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-3 p-3">
              <div className="rounded-full bg-muted p-2"><Fingerprint className="h-4 w-4" aria-hidden="true" /></div>
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium">{item.name}</p>
                <p className="text-xs text-muted-foreground">
                  Criada em {formatInstant(item.createdAt, companyZone, "data")} · {item.lastUsedAt ? `Último uso em ${formatInstant(item.lastUsedAt, companyZone, "data")}` : "Ainda não usada"}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">{item.suspended ? <Badge variant="destructive">Suspensa</Badge> : null}{item.deviceType === "multiDevice" ? <Badge variant="secondary">Sincronizada</Badge> : <Badge variant="outline">Só em um aparelho</Badge>}</div>
              </div>
              {item.suspended ? (
                <Button size="sm" variant="outline" disabled={busy || !supported} aria-label={`Reativar ${item.name}`} onClick={(event) => void reactivate(item, event.currentTarget)}>Reativar</Button>
              ) : null}
              <Button size="icon" variant="ghost" disabled={busy} aria-label={`Remover ${item.name}`} onClick={(event) => { removeButton.current = event.currentTarget; setRemoving(item); }}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <ConfirmDialog
        open={Boolean(removing)}
        onOpenChange={cancelRemoval}
        title="Remover chave de acesso?"
        description={`${removing?.suspended ? `"${removing.name}" está suspensa e deixa de aparecer aqui.` : `Você não vai mais entrar com "${removing?.name ?? ""}".`} Por segurança, as suas outras sessões (outros aparelhos e navegadores) serão encerradas; esta continua aberta.`}
        destructive
        confirmLabel="Remover"
        onConfirm={() => { if (removing) void remove(removing); }}
      />
    </SettingsSection>
  );
}
