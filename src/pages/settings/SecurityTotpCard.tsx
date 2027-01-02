import { useCallback, useEffect, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { toast } from "sonner";

import { SettingsSection } from "@/components/common/SettingsSection";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { refreshSecondFactor } from "@/services/auth/second-factor-state";
import {
  TotpApiClient,
  secretFromOtpauthUrl,
  totpErrorMessage,
  totpServerCode,
  type TotpReauthentication,
  type TotpStatus,
} from "@/services/auth/totp-api-client";
import { ApiError } from "@/lib/api";

/** Onde o erro aparece: no campo do código, no campo da senha ou no formulário (sem campo). */
type FieldError = { field: "code" | "password" | "form"; message: string };

/** Senha errada vai para o campo da senha; código errado, para o do código; o resto, para o formulário. */
function errorField(err: unknown): FieldError["field"] {
  if (ApiError.from(err).details?.serverCode === "AUTH_PASSWORD_CURRENT_INVALID") return "password";
  if (totpServerCode(err) === "TOTP_CODE_INVALID") return "code";
  return "form";
}

/*
 * F1-E3: cartão "Verificação em duas etapas" (Configurações > Segurança).
 * Ligar: o servidor gera o segredo (guardado cifrado) e devolve a URL otpauth; a pessoa cadastra no
 * aplicativo autenticador (link ou chave digitada), confirma com o primeiro código e recebe os 10
 * códigos de recuperação UMA vez. Desligar pede um código do aplicativo ou de recuperação.
 * F1-FIX1: ligar pede antes a senha atual.
 * F1-FIX3: desligar pede SÓ o código (aplicativo ou recuperação; a senha sozinha não basta). Conta só
 * com Google liga sem senha, com o login recente (menos de 5 minutos). O erro aparece no campo a que
 * se refere (código ou senha) e nada do que foi digitado é apagado: o campo fica selecionado.
 */

type View =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "ready"; status: TotpStatus }
  | { kind: "reauth"; reauthentication: TotpReauthentication }
  | { kind: "setup"; otpauthUrl: string }
  | { kind: "codes"; recoveryCodes: string[] }
  | { kind: "disable"; status: TotpStatus };

function groupSecret(secret: string): string {
  return secret.replace(/(.{4})/gu, "$1 ").trim();
}

/** `gate`: dentro da tela de ativação, que sai da frente quando a situação muda; por isso ela mesma atualiza, depois dos códigos guardados. */
export function SecurityTotpCard({ onEnabled, gate = false }: { onEnabled?: () => void; gate?: boolean } = {}) {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [error, setFieldError] = useState<FieldError | null>(null);
  const [busy, setBusy] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    setView({ kind: "loading" });
    try {
      setView({ kind: "ready", status: await TotpApiClient.status() });
    } catch {
      setView({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (view.kind === "setup" || view.kind === "disable") codeRef.current?.focus();
    if (view.kind === "reauth") passwordRef.current?.focus();
  }, [view.kind]);

  function resetForm() {
    setCode("");
    setPassword("");
    setFieldError(null);
  }

  /** Mostra o erro no campo certo, sem apagar o que foi digitado: foca e seleciona o campo. */
  function showError(field: FieldError["field"], message: string) {
    setFieldError({ field, message });
    const target = field === "password" ? passwordRef.current : field === "code" ? codeRef.current : null;
    if (target) {
      target.focus();
      target.select();
    }
  }

  async function startSetup(event: React.FormEvent, reauthentication: TotpReauthentication) {
    event.preventDefault();
    const needsPassword = reauthentication === "password";
    if (needsPassword && !password) return showError("password", "Digite sua senha atual para continuar.");
    setBusy(true);
    try {
      const { otpauthUrl } = await TotpApiClient.setup(needsPassword ? password : undefined);
      resetForm();
      setView({ kind: "setup", otpauthUrl });
    } catch (err) {
      showError(needsPassword && errorField(err) === "password" ? "password" : "form", totpErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmSetup(event: React.FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!value) return showError("code", "Digite o código de 6 dígitos que aparece no aplicativo.");
    setBusy(true);
    try {
      const { recoveryCodes } = await TotpApiClient.confirm(value);
      resetForm();
      setView({ kind: "codes", recoveryCodes });
      if (!gate) void refreshSecondFactor().catch(() => undefined);
      toast.success("Verificação em duas etapas ligada.");
    } catch (err) {
      showError(errorField(err) === "code" ? "code" : "form", totpErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function confirmDisable(event: React.FormEvent) {
    event.preventDefault();
    const value = code.trim();
    if (!value) return showError("code", "Digite um código do aplicativo ou de recuperação.");
    setBusy(true);
    try {
      await TotpApiClient.disable(value);
      resetForm();
      setView({ kind: "ready", status: { enabled: false, pendingSetup: false, recoveryCodesRemaining: 0 } });
      toast.success("Verificação em duas etapas desligada.");
    } catch (err) {
      showError(errorField(err) === "code" ? "code" : "form", totpErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function copyCodes(recoveryCodes: string[]) {
    try {
      await navigator.clipboard.writeText(recoveryCodes.join("\n"));
      toast.success("Códigos copiados.");
    } catch {
      toast.error("Não foi possível copiar. Anote os códigos à mão.");
    }
  }

  const codeField = (id: string, label: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        ref={codeRef}
        id={id}
        autoComplete="one-time-code"
        autoCapitalize="off"
        spellCheck={false}
        maxLength={32}
        value={code}
        aria-invalid={error?.field === "code" ? true : undefined}
        aria-describedby={error?.field === "code" ? `${id}-error` : undefined}
        onChange={(event) => setCode(event.target.value)}
        className="max-w-xs"
      />
      {error?.field === "code" ? <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error.message}</p> : null}
    </div>
  );

  /** Erro sem campo (indisponível, entrar de novo...). */
  const formError = (id: string) => (error?.field === "form"
    ? <p id={id} role="alert" className="text-sm text-destructive">{error.message}</p>
    : null);

  const passwordField = (id: string, label: string) => (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        ref={passwordRef}
        id={id}
        type="password"
        autoComplete="current-password"
        maxLength={256}
        value={password}
        aria-invalid={error?.field === "password" ? true : undefined}
        aria-describedby={error?.field === "password" ? `${id}-error` : undefined}
        onChange={(event) => setPassword(event.target.value)}
        className="max-w-xs"
      />
      {error?.field === "password" ? <p id={`${id}-error`} role="alert" className="text-sm text-destructive">{error.message}</p> : null}
    </div>
  );

  return (
    <SettingsSection
      title="Verificação em duas etapas"
      description="Além da senha, pede um código do aplicativo autenticador do seu celular para entrar na conta."
    >
      {view.kind === "loading" ? (
        <p role="status" className="text-sm text-muted-foreground">Carregando a verificação em duas etapas...</p>
      ) : null}

      {view.kind === "error" ? (
        <div role="alert" className="space-y-3 rounded-md border border-destructive/40 p-4 text-sm">
          <p>Não foi possível carregar a verificação em duas etapas. Confira sua conexão e tente de novo.</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>Tentar de novo</Button>
        </div>
      ) : null}

      {view.kind === "ready" && !view.status.enabled ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-4">
          <div className="space-y-1">
            <Badge variant="outline">Desligada</Badge>
            <p className="text-sm text-muted-foreground">
              Use um aplicativo como Google Authenticator, Microsoft Authenticator ou 1Password.
            </p>
          </div>
          <Button disabled={busy} onClick={() => { resetForm(); setView({ kind: "reauth", reauthentication: view.status.reauthentication ?? "password" }); }}>
            <ShieldCheck className="mr-2 h-4 w-4" />Ligar verificação em duas etapas
          </Button>
        </div>
      ) : null}

      {view.kind === "ready" && view.status.enabled ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border p-4">
          <div className="space-y-1">
            <Badge variant="secondary">Ligada</Badge>
            <p className="text-sm text-muted-foreground">
              Restam {view.status.recoveryCodesRemaining} códigos de recuperação. Cada um vale uma vez.
            </p>
          </div>
          <Button variant="outline" disabled={busy} onClick={() => { resetForm(); setView({ kind: "disable", status: view.status }); }}>
            Desligar
          </Button>
        </div>
      ) : null}

      {view.kind === "reauth" ? (
        <form onSubmit={(event) => void startSetup(event, view.reauthentication)} className="space-y-4" noValidate>
          {view.reauthentication === "password" ? (
            <>
              <p className="text-sm text-muted-foreground">
                Para sua segurança, confirme que é você: digite a senha que você usa para entrar.
              </p>
              {passwordField("totp-reauth-password", "Senha atual")}
            </>
          ) : (
            <p className="text-sm text-muted-foreground">
              Sua conta entrou com o Google e não tem senha. Para sua segurança, ligue a verificação em
              até 5 minutos depois de entrar; se passar disso, saia e entre de novo.
            </p>
          )}
          {formError("totp-reauth-error")}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>{busy ? "Conferindo..." : "Continuar"}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { resetForm(); void load(); }}>Cancelar</Button>
          </div>
        </form>
      ) : null}

      {view.kind === "setup" ? (
        <form onSubmit={(event) => void confirmSetup(event)} className="space-y-4" noValidate>
          <ol className="list-decimal space-y-2 pl-5 text-sm">
            <li>
              Abra o aplicativo autenticador e adicione uma conta.{" "}
              <a href={view.otpauthUrl} className="font-medium underline">Abrir no aplicativo autenticador</a>
              {" "}(no celular) ou digite esta chave:
              <code className="mt-1 block break-all rounded bg-muted px-2 py-1 font-mono text-sm">
                {groupSecret(secretFromOtpauthUrl(view.otpauthUrl))}
              </code>
            </li>
            <li>Digite abaixo o código de 6 dígitos que o aplicativo mostrar.</li>
          </ol>
          {codeField("totp-setup-code", "Código do aplicativo")}
          {formError("totp-setup-error")}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy}>{busy ? "Conferindo..." : "Confirmar e ligar"}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { resetForm(); void load(); }}>Cancelar</Button>
          </div>
        </form>
      ) : null}

      {view.kind === "codes" ? (
        <div className="space-y-3 rounded-md border border-border p-4">
          <p className="text-sm font-medium">
            Guarde estes códigos em lugar seguro. Eles aparecem só agora e cada um permite entrar uma vez
            se você perder o celular.
          </p>
          <ul aria-label="Códigos de recuperação" className="grid grid-cols-1 gap-1 font-mono text-sm sm:grid-cols-2">
            {view.recoveryCodes.map((item) => <li key={item}>{item}</li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" onClick={() => void copyCodes(view.recoveryCodes)}>Copiar códigos</Button>
            <Button onClick={() => {
              setView({ kind: "ready", status: { enabled: true, pendingSetup: false, recoveryCodesRemaining: view.recoveryCodes.length } });
              onEnabled?.();
            }}>
              Já guardei os códigos
            </Button>
          </div>
        </div>
      ) : null}

      {view.kind === "disable" ? (
        <form onSubmit={(event) => void confirmDisable(event)} className="space-y-4" noValidate>
          <p className="text-sm text-muted-foreground">
            Para desligar, digite o código que aparece agora no aplicativo autenticador. Se perdeu o
            celular, use um código de recuperação.
          </p>
          {codeField("totp-disable-code", "Código para desligar")}
          {formError("totp-disable-error")}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="destructive" disabled={busy}>{busy ? "Conferindo..." : "Confirmar e desligar"}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={() => { resetForm(); setView({ kind: "ready", status: view.status }); }}>Cancelar</Button>
          </div>
        </form>
      ) : null}
    </SettingsSection>
  );
}
