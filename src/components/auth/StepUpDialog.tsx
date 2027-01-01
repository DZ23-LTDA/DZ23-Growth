import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Fingerprint, Smartphone } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError } from "@/lib/http/ApiError";
import { setStepUpHandler, type StepUpChallenge, type StepUpOutcome } from "@/lib/http/stepUp";
import { AccountSecurityApiClient } from "@/services/auth/account-security-api-client";
import { PasskeyApiClient } from "@/services/auth/passkey-api-client";
import { suggestPasskeyName } from "@/services/auth/passkey-names";
import { PASSKEY_UNSUPPORTED, passkeyErrorMessage, passkeySupported, serverCodeOf } from "@/services/auth/passkey-errors";
import { TotpApiClient, secretFromOtpauthUrl, totpErrorMessage, totpServerCode } from "@/services/auth/totp-api-client";

type Step = "confirm" | "password" | "choose" | "passkey-confirm" | "totp-setup" | "totp-codes" | "totp-next";

function firstStep(challenge: StepUpChallenge): Step {
  if (challenge.methods.length > 0) return "confirm";
  return challenge.reauthentication === "password" ? "password" : "choose";
}

const SIGN_IN_AGAIN =
  "Esta chave de acesso não confere que é você neste aparelho. Para ligar o aplicativo autenticador: saia, entre de novo com a chave de acesso e a senha e, logo em seguida, ligue em Configurações, Segurança. Antes de sair, copie o que precisar: o que você digitou nesta ação não fica guardado.";

function failureMessage(error: unknown): string {
  const serverCode = serverCodeOf(error);
  if (serverCode === "AUTH_PASSWORD_CURRENT_INVALID") return "A senha não confere. Digite a senha que você usa para entrar.";
  if (serverCode === "LOGIN_BRUTE_FORCE_BLOCKED") return ApiError.from(error).message;
  if (totpServerCode(error)) {
    return totpServerCode(error) === "TOTP_CODE_INVALID" ? "Código incorreto. Digite o código que aparece agora ou um código de recuperação." : totpErrorMessage(error);
  }
  return passkeyErrorMessage(error, "Não foi possível confirmar agora. Tente de novo em instantes.");
}

/**
 * Confirmação de identidade, única no app. O cliente HTTP a abre quando o servidor responde 403 pedindo
 * confirmação; confirmada, o mesmo pedido é repetido, com o que a pessoa já tinha preenchido.
 */
export function StepUpDialog() {
  const [challenge, setChallenge] = useState<StepUpChallenge | null>(null);
  const [step, setStep] = useState<Step>("confirm");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [otpauthUrl, setOtpauthUrl] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolveRef = useRef<((outcome: StepUpOutcome) => void) | null>(null);
  const passwordRef = useRef("");
  const lastFocusRef = useRef<HTMLElement | null>(null);

  const finish = useCallback((outcome: StepUpOutcome) => {
    const resolve = resolveRef.current;
    resolveRef.current = null;
    passwordRef.current = "";
    setChallenge(null);
    setCode("");
    setPassword("");
    setOtpauthUrl("");
    setCodes([]);
    setError(null);
    resolve?.(outcome);
  }, []);

  useEffect(() => {
    // O botão que disparou a ação costuma ficar desativado enquanto espera: o foco é guardado antes disso.
    const remember = (event: FocusEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && !target.closest("[data-step-up]")) lastFocusRef.current = target;
    };
    document.addEventListener("focusin", remember);
    setStepUpHandler((next) => new Promise<StepUpOutcome>((resolve) => {
      resolveRef.current = resolve;
      setStep(firstStep(next));
      setChallenge(next);
    }));
    return () => {
      document.removeEventListener("focusin", remember);
      setStepUpHandler(null);
      resolveRef.current?.("cancelled");
    };
  }, []);

  function restoreFocus(event: Event) {
    const target = lastFocusRef.current;
    if (!target?.isConnected) return;
    event.preventDefault();
    if (!(target as HTMLButtonElement).disabled) return target.focus();
    const observer = new MutationObserver(() => {
      if ((target as HTMLButtonElement).disabled) return;
      observer.disconnect();
      if (document.activeElement === document.body) target.focus();
    });
    observer.observe(target, { attributes: true, attributeFilter: ["disabled"] });
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (failure) {
      setError(failureMessage(failure));
      setCode("");
    } finally {
      setBusy(false);
    }
  }

  const confirmWithPasskey = () => run(async () => {
    if (!passkeySupported()) return setError(PASSKEY_UNSUPPORTED);
    try {
      await PasskeyApiClient.stepUp();
    } catch (failure) {
      const noOtherWay = step === "passkey-confirm" || (challenge?.methods.length === 1 && challenge.methods[0] === "passkey");
      if (noOtherWay && serverCodeOf(failure) === "PASSKEY_VERIFICATION_REQUIRED") return setError(SIGN_IN_AGAIN);
      throw failure;
    }
    finish("confirmed");
  });

  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim()) return setError("Digite o código.");
    void run(async () => {
      await AccountSecurityApiClient.stepUpWithCode(code.trim());
      finish("confirmed");
    });
  };

  const submitPassword = (event: FormEvent) => {
    event.preventDefault();
    if (!password) return setError("Digite sua senha para continuar.");
    void run(async () => {
      await AccountSecurityApiClient.stepUpWithPassword(password);
      if (challenge?.code === "AUTH_REAUTH_REQUIRED") return finish("confirmed");
      passwordRef.current = password;
      setPassword("");
      setStep("choose");
    });
  };

  const createPasskey = () => run(async () => {
    if (!passkeySupported()) return setError(PASSKEY_UNSUPPORTED);
    await PasskeyApiClient.register(name.trim() || ((saved) => suggestPasskeyName(saved, [])), { skipStepUp: true });
    setStep("passkey-confirm");
  });

  const startTotp = () => run(async () => {
    const setup = await TotpApiClient.setup(passwordRef.current || undefined, { skipStepUp: true }).catch((failure: unknown) => {
      // Já há uma chave que não confere a pessoa: o servidor só aceita ligar o aplicativo depois de uma entrada nova.
      if (serverCodeOf(failure) !== "AUTH_STEP_UP_REQUIRED") throw failure;
      setError(SIGN_IN_AGAIN);
      return null;
    });
    if (!setup) return;
    setOtpauthUrl(setup.otpauthUrl);
    setStep("totp-setup");
  });

  const confirmTotp = (event: FormEvent) => {
    event.preventDefault();
    if (!code.trim()) return setError("Digite o código de 6 dígitos que aparece no aplicativo.");
    void run(async () => {
      const { recoveryCodes } = await TotpApiClient.confirm(code.trim(), { skipStepUp: true });
      setCode("");
      setCodes(recoveryCodes);
      setStep("totp-codes");
    });
  };

  const codeForm = (label: string, submit: (event: FormEvent) => void, button: string) => (
    <form onSubmit={submit} className="space-y-3" noValidate>
      <div className="space-y-1.5">
        <Label htmlFor="step-up-code">{label}</Label>
        <Input id="step-up-code" autoFocus autoComplete="one-time-code" autoCapitalize="off" spellCheck={false} maxLength={32}
          value={code} aria-describedby={error ? "step-up-error" : undefined} onChange={(event) => setCode(event.target.value)} />
      </div>
      <Button type="submit" className="w-full" disabled={busy}>{busy ? "Conferindo..." : button}</Button>
    </form>
  );

  const methods = challenge?.methods ?? [];
  const takesCode = methods.includes("totp") || methods.includes("recovery_code");

  return (
    <Dialog open={challenge !== null} onOpenChange={(open) => { if (!open) finish("cancelled"); }}>
      <DialogContent data-step-up className="max-w-md" onCloseAutoFocus={restoreFocus}>
        <DialogHeader>
          <DialogTitle>Confirme que é você</DialogTitle>
          <DialogDescription>
            {challenge && challenge.methods.length === 0 && challenge.code === "AUTH_STEP_UP_REQUIRED"
              ? "Esta ação é sensível e sua conta ainda não tem como confirmar a identidade. Cadastre agora; o que você preencheu continua na tela."
              : "Esta ação é sensível. Depois de confirmar, ela continua de onde parou."}
          </DialogDescription>
        </DialogHeader>

        {step === "confirm" ? (
          <div className="space-y-4">
            {methods.includes("passkey") ? (
              <Button type="button" className="w-full" disabled={busy} onClick={() => void confirmWithPasskey()}>
                <Fingerprint className="mr-2 h-4 w-4" aria-hidden="true" />Confirmar com chave de acesso
              </Button>
            ) : null}
            {takesCode ? codeForm(
              methods.includes("totp") ? "Código do aplicativo autenticador ou de recuperação" : "Código de recuperação",
              submitCode,
              "Confirmar código",
            ) : null}
          </div>
        ) : null}

        {step === "password" ? (
          <form onSubmit={submitPassword} className="space-y-3" noValidate>
            <div className="space-y-1.5">
              <Label htmlFor="step-up-password">Senha atual</Label>
              <Input id="step-up-password" type="password" autoFocus autoComplete="current-password" maxLength={256}
                value={password} aria-describedby={error ? "step-up-error" : undefined} onChange={(event) => setPassword(event.target.value)} />
            </div>
            <Button type="submit" className="w-full" disabled={busy}>{busy ? "Conferindo..." : "Continuar"}</Button>
          </form>
        ) : null}

        {step === "choose" ? (
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">Para a chave de acesso, prefira um aparelho com PIN, digital ou rosto.</p>
            <div className="space-y-1.5">
              <Label htmlFor="step-up-name">Nome da chave de acesso</Label>
              <Input id="step-up-name" maxLength={80} placeholder="Se ficar em branco, sugerimos um nome" value={name} onChange={(event) => setName(event.target.value)} />
            </div>
            <Button type="button" className="w-full" disabled={busy} onClick={() => void createPasskey()}>
              <Fingerprint className="mr-2 h-4 w-4" aria-hidden="true" />Criar chave de acesso
            </Button>
            <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => void startTotp()}>
              <Smartphone className="mr-2 h-4 w-4" aria-hidden="true" />Usar aplicativo autenticador
            </Button>
          </div>
        ) : null}

        {step === "passkey-confirm" ? (
          <div className="space-y-3 text-sm">
            <p role="status">Chave de acesso criada. Agora use-a uma vez para confirmar.</p>
            <Button type="button" autoFocus className="w-full" disabled={busy} onClick={() => void confirmWithPasskey()}>Confirmar com chave de acesso</Button>
            <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={() => void startTotp()}>Usar aplicativo autenticador</Button>
          </div>
        ) : null}

        {step === "totp-setup" ? (
          <div className="space-y-3 text-sm">
            <p>
              No aplicativo autenticador, adicione uma conta: <a className="font-medium underline" href={otpauthUrl}>abrir no aplicativo</a> ou digite esta chave:
              <code className="mt-1 block break-all rounded bg-muted px-2 py-1 font-mono">{secretFromOtpauthUrl(otpauthUrl)}</code>
            </p>
            {codeForm("Código do aplicativo", confirmTotp, "Ligar o aplicativo")}
          </div>
        ) : null}

        {step === "totp-codes" ? (
          <div className="space-y-3 text-sm">
            <p className="font-medium">Guarde estes códigos de recuperação em lugar seguro. Eles aparecem só agora.</p>
            <ul aria-label="Códigos de recuperação" className="grid grid-cols-1 gap-1 font-mono sm:grid-cols-2">
              {codes.map((item) => <li key={item}>{item}</li>)}
            </ul>
            <Button type="button" autoFocus className="w-full" onClick={() => { setError(null); setStep("totp-next"); }}>Já guardei os códigos</Button>
          </div>
        ) : null}

        {step === "totp-next" ? (
          <div className="space-y-3 text-sm">
            <p>Para confirmar, digite o próximo código do aplicativo: o que você acabou de usar não vale de novo (pode levar até 30 segundos).</p>
            {codeForm("Próximo código", submitCode, "Confirmar código")}
          </div>
        ) : null}

        {step === "confirm" && methods.includes("passkey") ? (
          <p className="text-sm text-muted-foreground">
            Perdeu o aparelho ou não reconhece a chave de acesso pedida? Saia e use Esqueci minha senha: todas as chaves ficam suspensas até você revisar cada uma.
          </p>
        ) : null}
        {step === "confirm" && takesCode ? (
          <p className="text-sm text-muted-foreground">
            Perdeu o aplicativo ou não reconhece o código pedido? Saia, use Esqueci minha senha e, no link do e-mail, toque em Perdi meu aparelho.
          </p>
        ) : null}
        {error ? <p id="step-up-error" role="alert" className="text-sm text-destructive">{error}</p> : null}
        <Button type="button" variant="ghost" onClick={() => finish("cancelled")}>Cancelar</Button>
      </DialogContent>
    </Dialog>
  );
}
