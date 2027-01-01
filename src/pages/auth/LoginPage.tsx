import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Eye, EyeOff, Fingerprint } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { AppLogo } from "@/components/layout/AppLogo";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useAuth } from "@/hooks/useAuth";
import { ApiError } from "@/lib/http/ApiError";
import { loginErrorMessage } from "./loginErrorMessage";
import { selectableTenantsFromError, type SelectableTenant } from "./tenantSelection";
import { invitationTokenFromRoute, postLoginTarget } from "./loginRedirect";
import { useAuthStore } from "@/stores/authStore";
import { AuthApiClient } from "@/services/auth/auth-api-client";
import { mountGoogleSignInButton } from "@/services/auth/google-identity-client";
import { PasskeyInvite } from "@/components/auth/PasskeyInvite";
import { accessKeyOffer } from "@/services/auth/access-key-offer";
import { LostDeviceHelp } from "@/components/auth/LostDeviceHelp";
import { PASSKEY_UNSUPPORTED, PasskeySecondStepError, passkeySupported, passkeyWasCancelled, serverCodeOf } from "@/services/auth/passkey-errors";
import { UnknownSecondFactor } from "@/components/auth/UnknownSecondFactor";
import { TotpRequiredError, totpErrorMessage, totpServerCode } from "@/services/auth/totp-api-client";

const REMEMBER_KEY = "dz23.login.remember";

const PASSWORD_FIRST = "Entrar com senha e chave de acesso";

/** Por que a chave de acesso não serviu, e o que fazer: sempre voltando à senha. */
function passkeyLoginMessage(error: unknown, passwordFirst: boolean): string {
  if (passkeyWasCancelled(error)) {
    return passwordFirst
      ? "Você cancelou ou o prazo acabou. Tente de novo com a chave por perto, ou entre só com a senha."
      : `O aparelho não achou a chave, você cancelou ou o prazo acabou. Se a sua chave não tem digital, rosto nem PIN, digite a senha e toque em ${PASSWORD_FIRST}.`;
  }
  switch (serverCodeOf(error)) {
    case "PASSKEY_CHALLENGE_INVALID":
    case "TOTP_CHALLENGE_INVALID":
      return "O prazo desta tentativa acabou. Comece de novo ou entre com a senha.";
    case "PASSKEY_AUTHENTICATION_INVALID":
      return "Não foi possível entrar com essa chave de acesso. Entre com a senha.";
    case "PASSKEY_VERIFICATION_REQUIRED":
      return "Esta chave não confere que é você (sem digital, rosto ou PIN) e a conta não tem senha nem segundo fator. Entre com o Google.";
    case "PASSKEY_NOT_FOUND":
      return "Sua conta não tem chave de acesso ativa. Entre só com a senha.";
    case "LOGIN_PASSWORD_INVALID":
      if (passwordFirst) return loginErrorMessage(error);
      return "Sua conta não participa dessa empresa. Comece de novo ou entre com a senha.";
    default:
      return loginErrorMessage(error);
  }
}
export function LoginPage() {
  const defaultRoute = import.meta.env.VITE_APP_SHELL === "admin-master" ? "/" : "/dashboard";
  usePageTitle("Entrar");
  const navigate = useNavigate();
  const [params] = useSearchParams();
  // Convite da chave de acesso antes do Início: conta recém-criada por convite, ou volta de quem comprovou o e-mail.
  const arrival = useLocation().state as { newAccount?: { email: string; needsEmailProof: boolean }; passwordReset?: boolean } | null;
  const [inviteClosed, setInviteClosed] = useState(false);
  function accessKeyInvite(enteredEmail: string | undefined) {
    const entered = (enteredEmail ?? "").toLowerCase();
    if (inviteClosed || !entered || !passkeySupported()) return null;
    if (arrival?.newAccount?.email.toLowerCase() === entered) return { email: entered, needsEmailProof: arrival.newAccount.needsEmailProof };
    return arrival?.passwordReset && accessKeyOffer.isFor(entered) ? { email: entered, needsEmailProof: false } : null;
  }
  const { signIn, signInWithPasskey, signInWithPasskeyStep, signInWithGoogleCredential, signInWithTotp, isAuthenticated, loading } = useAuth();
  const invitationToken = invitationTokenFromRoute(params.get("from"));
  const invitationArgs: [string?] = invitationToken ? [invitationToken] : [];
  const emailInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  // F1-FIX1: ref de callback em estado. O div do botão do Google some no passo do 2FA e volta
  // NOVO ao clicar "Voltar"; com o elemento nas dependências, o efeito remonta o botão nele.
  const [googleButtonContainer, setGoogleButtonContainer] = useState<HTMLDivElement | null>(null);
  const googleBusyRef = useRef(false);
  const googleSignInRef = useRef(signInWithGoogleCredential);
  const googleRedirectRef = useRef<() => void>(() => undefined);
  const googleTotpRef = useRef<(error: TotpRequiredError) => void>(() => undefined);
  googleSignInRef.current = (credential) => signInWithGoogleCredential(credential, ...invitationArgs);
  const [email, setEmail] = useState(() => localStorage.getItem(REMEMBER_KEY) ?? "");
  const [password, setPassword] = useState("");
  const [tenantChoices, setTenantChoices] = useState<SelectableTenant[]>([]);
  const [showPwd, setShowPwd] = useState(false);
  const [remember, setRemember] = useState(() => !!localStorage.getItem(REMEMBER_KEY));
  const [busy, setBusy] = useState(false);
  const [modal, setModal] = useState<null | "terms" | "privacy">(null);
  const [googleClientId, setGoogleClientId] = useState<string | null>(null);
  // F1-E3: senha certa de quem tem 2FA: falta o código do aplicativo (ou de recuperação).
  const [totpChallenge, setTotpChallenge] = useState<{ challengeId: string; email: string | null; codesOnly?: boolean } | null>(null);
  // Chave de acesso: empresa a escolher e senha a completar, no mesmo pedido já aberto pela chave.
  const [passkeyChallengeId, setPasskeyChallengeId] = useState<string | null>(null);
  /** A senha vem antes da chave: a escolha de empresa continua por aqui. */
  const [passwordFirst, setPasswordFirst] = useState(false);
  const [passwordStep, setPasswordStep] = useState<string | null>(null);
  const [passwordOption, setPasswordOption] = useState<string | null>(null);
  const [passkeyNotice, setPasskeyNotice] = useState<string | null>(null);
  const passkeyEmailRef = useRef("");
  const [totpCode, setTotpCode] = useState("");
  const [totpError, setTotpError] = useState<string | null>(null);
  const totpInputRef = useRef<HTMLInputElement>(null);
  const totpChallengeRef = useRef<typeof totpChallenge>(null);
  totpChallengeRef.current = totpChallenge;
  useEffect(() => {
    if (totpChallenge) totpInputRef.current?.focus();
  }, [totpChallenge]);
  // O aviso só existe depois que os campos voltam a ficar utilizáveis: o foco vai para a senha.
  useEffect(() => {
    if (passkeyNotice && !busy) passwordInputRef.current?.focus();
  }, [passkeyNotice, busy]);

  function askTotp(error: TotpRequiredError, submittedEmail: string | null) {
    setTenantChoices([]);
    setTotpCode("");
    setTotpError(null);
    setTotpChallenge({ challengeId: error.challengeId, email: submittedEmail });
  }
  useEffect(() => {
    let active = true;
    void AuthApiClient.googleConfig()
      .then((config) => { if (active && config.enabled && config.clientId) setGoogleClientId(config.clientId); })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    const container = googleButtonContainer;
    if (!googleClientId || !container) return;
    let active = true;
    void mountGoogleSignInButton(container, googleClientId, (credential) => {
      if (!active || googleBusyRef.current) return;
      googleBusyRef.current = true;
      setBusy(true);
      void googleSignInRef.current(credential)
        .then(() => {
          toast.success("Conta Google confirmada");
          googleRedirectRef.current();
        })
        .catch((err) => {
          if (err instanceof TotpRequiredError) {
            googleTotpRef.current(err);
            return;
          }
          toast.error(loginErrorMessage(err));
        })
        .finally(() => {
          googleBusyRef.current = false;
          if (active) setBusy(false);
        });
    }).catch((err) => {
      if (active) toast.error(loginErrorMessage(err));
    });
    return () => {
      active = false;
      container.replaceChildren();
    };
  }, [googleClientId, googleButtonContainer]);

  function redirectAfter() {
    const auth = useAuthStore.getState();
    // O convite é desenhado por esta tela: sair agora o pularia.
    if (accessKeyInvite(auth.user?.email)) return;
    navigate(postLoginTarget({
      requestedRoute: params.get("from") ?? params.get("redirect") ?? defaultRoute,
      onboardingRequired: auth.onboardingRequired,
      nextRoute: auth.nextRoute,
      backendRole: auth.user?.backendRole,
    }), { replace: true });
  }
  googleRedirectRef.current = redirectAfter;
  googleTotpRef.current = (error) => askTotp(error, null);

  async function submitCredentials(tenantSlug?: string) {
    const submittedEmail = (emailInputRef.current?.value ?? email).trim();
    const submittedPassword = passwordInputRef.current?.value ?? password;
    if (!submittedEmail || !submittedPassword) return toast.error("Informe e-mail e senha");
    if (busy) return;
    setBusy(true);
    setPasskeyNotice(null);
    setPasskeyChallengeId(null);
    setPasswordStep(null);
    setPasswordFirst(false);
    try {
      await signIn(submittedEmail, submittedPassword, tenantSlug, ...invitationArgs);
      if (remember) localStorage.setItem(REMEMBER_KEY, submittedEmail);
      else localStorage.removeItem(REMEMBER_KEY);
      setTenantChoices([]);
      toast.success("Bem-vindo de volta");
      redirectAfter();
    } catch (err) {
      // F1-E3: senha certa, mas a conta tem verificação em duas etapas.
      if (err instanceof TotpRequiredError) {
        askTotp(err, submittedEmail);
        return;
      }
      // The password was accepted; the API only needs to know which company.
      const choices = selectableTenantsFromError(err);
      if (choices) {
        setTenantChoices(choices);
        return;
      }
      setTenantChoices([]);
      toast.error(loginErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    await submitCredentials();
  }

  async function onSubmitTotp(e: React.FormEvent) {
    e.preventDefault();
    const challenge = totpChallengeRef.current;
    const code = (totpInputRef.current?.value ?? totpCode).trim();
    if (!challenge) return;
    if (!code) {
      setTotpError("Digite o código do aplicativo autenticador ou um código de recuperação.");
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      await signInWithTotp(challenge.challengeId, code);
      if (challenge.email) {
        if (remember) localStorage.setItem(REMEMBER_KEY, challenge.email);
        else localStorage.removeItem(REMEMBER_KEY);
      }
      setTotpChallenge(null);
      setPasswordOption(null);
      toast.success("Bem-vindo de volta");
      redirectAfter();
    } catch (err) {
      const message = totpErrorMessage(err);
      if (totpServerCode(err) === "TOTP_CHALLENGE_INVALID") {
        // O desafio morreu (expirou ou 5 erros): volta para a senha.
        setTotpChallenge(null);
        toast.error(message);
        return;
      }
      setTotpError(totpServerCode(err) ? message : loginErrorMessage(err));
      setTotpCode("");
      totpInputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  }

  function cancelTotp() {
    setPasswordOption(null);
    setTotpChallenge(null);
    setTotpCode("");
    setTotpError(null);
  }

  function resetPasskeyFlow() {
    setTenantChoices([]);
    setPasskeyChallengeId(null);
    setPasswordStep(null);
    setPasswordOption(null);
    setPasswordFirst(false);
  }

  function passkeyEntered() {
    resetPasskeyFlow();
    if (remember && passkeyEmailRef.current) localStorage.setItem(REMEMBER_KEY, passkeyEmailRef.current);
    toast.success("Bem-vindo de volta");
    redirectAfter();
  }

  /** Segundo fator, senha, escolha de empresa ou volta à senha com o motivo. */
  function passkeyFailed(err: unknown, afterPassword: boolean) {
    if (err instanceof PasskeySecondStepError) {
      setTenantChoices([]);
      setPasskeyChallengeId(null);
      const takesCode = err.methods.includes("totp") || err.methods.includes("recovery_code");
      if (!takesCode) {
        setPassword("");
        setPasswordStep(err.challengeId);
        return;
      }
      setPasswordOption(err.methods.includes("password") ? err.challengeId : null);
      setTotpCode("");
      setTotpError(null);
      setTotpChallenge({ challengeId: err.challengeId, email: passkeyEmailRef.current || null, codesOnly: !err.methods.includes("totp") });
      return;
    }
    const choices = selectableTenantsFromError(err);
    const challengeId = ApiError.from(err).details?.challengeId;
    if (choices && (afterPassword || typeof challengeId === "string")) {
      setPasskeyChallengeId(typeof challengeId === "string" ? challengeId : null);
      setPasswordFirst(afterPassword);
      setTenantChoices(choices);
      return;
    }
    // Senha errada ou bloqueio: continua no mesmo passo, com a mensagem do servidor.
    const code = serverCodeOf(err);
    if (code === "AUTH_PASSWORD_CURRENT_INVALID" || code === "LOGIN_BRUTE_FORCE_BLOCKED") {
      const remaining = ApiError.from(err).details?.remainingAttempts;
      setPassword("");
      setPasskeyNotice(code === "LOGIN_BRUTE_FORCE_BLOCKED"
        ? ApiError.from(err).message
        : `Senha incorreta.${typeof remaining === "number" ? ` Tentativas restantes: ${remaining}.` : ""}`);
      return;
    }
    resetPasskeyFlow();
    setPasskeyNotice(passkeyLoginMessage(err, afterPassword));
  }

  async function runPasskey(enter: () => Promise<unknown>, afterPassword = false) {
    if (busy) return;
    setBusy(true);
    setPasskeyNotice(null);
    try {
      await enter();
      passkeyEntered();
    } catch (err) {
      passkeyFailed(err, afterPassword);
    } finally {
      setBusy(false);
    }
  }

  async function submitPasskey() {
    const submittedEmail = (emailInputRef.current?.value ?? email).trim();
    if (!submittedEmail) {
      setPasskeyNotice("Informe o e-mail para usar sua chave de acesso.");
      emailInputRef.current?.focus();
      return;
    }
    if (!passkeySupported()) {
      setPasskeyNotice(`${PASSKEY_UNSUPPORTED} Entre com a senha.`);
      passwordInputRef.current?.focus();
      return;
    }
    resetPasskeyFlow();
    passkeyEmailRef.current = submittedEmail;
    await runPasskey(() => signInWithPasskey(submittedEmail));
  }

  /** Para a chave sem digital, rosto nem PIN: o navegador só a encontra depois que a senha confere. */
  async function submitPasswordFirst(tenantSlug?: string) {
    const submittedEmail = (emailInputRef.current?.value ?? email).trim();
    const submittedPassword = passwordInputRef.current?.value ?? password;
    if (!submittedEmail || !submittedPassword) {
      setPasskeyNotice(`Digite o e-mail e a senha e toque em ${PASSWORD_FIRST}.`);
      if (!submittedEmail) emailInputRef.current?.focus();
      return;
    }
    if (!passkeySupported()) return setPasskeyNotice(`${PASSKEY_UNSUPPORTED} Entre só com a senha.`);
    resetPasskeyFlow();
    passkeyEmailRef.current = submittedEmail;
    await runPasskey(() => signInWithPasskeyStep({ kind: "password_first", email: submittedEmail, password: submittedPassword, ...(tenantSlug ? { tenantSlug } : {}) }), true);
  }

  function chooseTenant(slug: string) {
    if (passwordFirst) return void submitPasswordFirst(slug);
    if (!passkeyChallengeId) return void submitCredentials(slug);
    void runPasskey(() => signInWithPasskeyStep({ kind: "tenant", challengeId: passkeyChallengeId, tenantSlug: slug }));
  }

  function onSubmitPasskeyPassword(e: React.FormEvent) {
    e.preventDefault();
    const value = passwordInputRef.current?.value ?? password;
    if (!value) return setPasskeyNotice("Digite sua senha para concluir a entrada.");
    if (passwordStep) void runPasskey(() => signInWithPasskeyStep({ kind: "password", challengeId: passwordStep, password: value }));
  }

  if (isAuthenticated) {
    const auth = useAuthStore.getState();
    const invite = accessKeyInvite(auth.user?.email);
    if (invite) {
      return (
        <main className="flex min-h-screen items-center justify-center bg-muted/40 px-4 py-6">
          <PasskeyInvite {...invite} onDone={() => { accessKeyOffer.forget(); setInviteClosed(true); }} />
        </main>
      );
    }
    return <Navigate to={postLoginTarget({
      requestedRoute: params.get("from") ?? params.get("redirect") ?? defaultRoute,
      onboardingRequired: auth.onboardingRequired,
      nextRoute: auth.nextRoute,
      backendRole: auth.user?.backendRole,
    })} replace />;
  }

  return (
    <div className="flex min-h-screen min-w-0 items-center justify-center overflow-x-hidden bg-muted/40 px-4 py-6 sm:p-6">
      <div className="min-w-0 w-full max-w-md">
        <div className="mb-5 flex justify-center sm:mb-6">
          <AppLogo variant="full" size={44} />
        </div>
        <div className="sofia-surface min-w-0 overflow-hidden p-4 sm:p-6">
          <h1 className="text-xl font-semibold tracking-tight">Acesse sua conta</h1>
          <p className="mb-5 mt-1 text-sm text-muted-foreground">
            Informe suas credenciais para continuar
          </p>

          {loading ? (
            <div role="status" className="mb-5 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Validando sua sessão anterior. Você já pode entrar novamente enquanto a validação continua.
            </div>
          ) : null}

          {tenantChoices.length > 0 ? (
            <section aria-labelledby="tenant-choice-title" className="mb-5 space-y-3 rounded-lg border p-4">
              <div>
                <h2 id="tenant-choice-title" className="text-sm font-medium">Escolha a empresa</h2>
                <p className="text-sm text-muted-foreground">
                  Sua conta tem acesso a mais de uma empresa. Selecione em qual deseja entrar.
                </p>
              </div>
              <ul className="space-y-2">
                {tenantChoices.map((tenant) => (
                  <li key={tenant.id}>
                    <Button
                      type="button"
                      variant="outline"
                      className="w-full justify-start"
                      disabled={busy}
                      onClick={() => chooseTenant(tenant.slug)}
                    >
                      {tenant.name}
                    </Button>
                  </li>
                ))}
              </ul>
              <Button type="button" variant="ghost" size="sm" onClick={resetPasskeyFlow}>
                Cancelar
              </Button>
            </section>
          ) : null}

          {passkeyNotice ? (
            <p id="passkey-notice" role="alert" className="mb-4 rounded-md border border-destructive/40 px-3 py-2 text-sm">{passkeyNotice}</p>
          ) : null}

          {totpChallenge ? (
            <form onSubmit={onSubmitTotp} className="space-y-4" aria-labelledby="totp-title" noValidate>
              <div>
                <h2 id="totp-title" className="text-sm font-medium">{totpChallenge.codesOnly ? "Falta um código de recuperação" : "Verificação em duas etapas"}</h2>
                <p className="text-sm text-muted-foreground">
                  {totpChallenge.codesOnly
                    ? "A chave de acesso foi aceita, mas este aparelho não conferiu que é você. Digite um dos códigos de recuperação que você guardou."
                    : "Digite o código de 6 dígitos que aparece no seu aplicativo autenticador. Sem o celular? Use um código de recuperação."}
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="totp-code">{totpChallenge.codesOnly ? "Código de recuperação" : "Código de verificação"}</Label>
                <Input
                  ref={totpInputRef}
                  id="totp-code"
                  name="totp-code"
                  autoComplete="one-time-code"
                  autoCapitalize="off"
                  spellCheck={false}
                  maxLength={32}
                  value={totpCode}
                  aria-invalid={totpError ? true : undefined}
                  aria-describedby={totpError ? "totp-error" : undefined}
                  onChange={(e) => setTotpCode(e.target.value)}
                />
                {totpError ? (
                  <p id="totp-error" role="alert" className="text-sm text-destructive">{totpError}</p>
                ) : null}
              </div>
              <Button type="submit" className="w-full" disabled={busy}>
                {busy ? "Conferindo..." : "Confirmar código"}
              </Button>
              {passwordOption ? (
                <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => { setTotpChallenge(null); setPassword(""); setPasswordStep(passwordOption); }}>
                  Usar minha senha
                </Button>
              ) : null}
              {totpChallenge.codesOnly ? null : <UnknownSecondFactor proof={{ challengeId: totpChallenge.challengeId }} />}
              <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={cancelTotp}>
                Voltar
              </Button>
            </form>
          ) : passwordStep ? (
            <form onSubmit={onSubmitPasskeyPassword} className="space-y-4" aria-labelledby="passkey-password-title" noValidate>
              <div>
                <h2 id="passkey-password-title" className="text-sm font-medium">Falta a sua senha</h2>
                <p className="text-sm text-muted-foreground">A chave de acesso foi aceita, mas este aparelho não conferiu que é você. Digite a senha para entrar.</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="password">Senha</Label>
                <Input id="password" ref={passwordInputRef} autoFocus type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <Button type="submit" className="w-full" disabled={busy}>{busy ? "Entrando..." : "Entrar"}</Button>
              <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={() => { resetPasskeyFlow(); setPasskeyNotice(null); setPassword(""); }}>Voltar</Button>
            </form>
          ) : (
            <>
            <form onSubmit={onSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="email">E-mail</Label>
                <Input
                  ref={emailInputRef}
                  id="email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <Label htmlFor="password">Senha</Label>
                  <Link
                    to="/auth/forgot"
                    className="text-xs text-muted-foreground hover:text-foreground"
                  >
                    Esqueceu a senha?
                  </Link>
                </div>
                <div className="relative">
                  <Input
                    id="password"
                    ref={passwordInputRef}
                    name="password"
                    type={showPwd ? "text" : "password"}
                    autoComplete="current-password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="pr-10"
                  />
                  <button
                    type="button"
                    aria-label={showPwd ? "Ocultar senha" : "Mostrar senha"}
                    onClick={() => setShowPwd((v) => !v)}
                    // 24x24 é o mínimo do critério 2.5.8: o ícone tem 16px e o padding
                    // sozinho não chegava lá.
                    className="absolute right-2 top-1/2 flex h-[24px] w-[24px] -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {showPwd ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <label className="flex items-center gap-2 text-sm text-muted-foreground">
                <Checkbox checked={remember} onCheckedChange={(v) => setRemember(!!v)} />
                Lembrar de mim neste dispositivo
              </label>

              <Button type="submit" className="w-full" disabled={busy}>
                {busy ? "Entrando..." : "Entrar"}
              </Button>
            </form>

            <div className="my-4 flex items-center gap-3 text-xs text-muted-foreground"><span className="h-px flex-1 bg-border" /><span>ou</span><span className="h-px flex-1 bg-border" /></div>
            {googleClientId && (
              <div className={busy ? "pointer-events-none mb-3 opacity-60" : "mb-3"} aria-label="Continuar com Google">
                <div ref={setGoogleButtonContainer} className="flex min-h-10 w-full justify-center" />
              </div>
            )}
            <Button type="button" variant="outline" className="w-full" disabled={busy} onClick={() => void submitPasskey()}>
              <Fingerprint className="mr-2 h-4 w-4" aria-hidden="true" />Entrar com chave de acesso
            </Button>
            <Button type="button" variant="ghost" className="mt-2 w-full" disabled={busy} aria-describedby="password-first-help" onClick={() => void submitPasswordFirst()}>
              {PASSWORD_FIRST}
            </Button>
            <p id="password-first-help" className="mt-1 text-center text-xs text-muted-foreground">
              Para chave que não tem digital, rosto nem PIN. Digite o e-mail e a senha acima; depois o navegador pede a chave.
            </p>
            <div className="mt-3"><LostDeviceHelp /></div>
            </>
          )}

          <p className="mt-5 text-center text-sm text-muted-foreground">
            Não tem conta?{" "}
            <Link to="/auth/register" className="font-medium text-foreground hover:underline">
              Escolher plano
            </Link>
          </p>

          <p className="mt-3 text-center text-[11px] text-muted-foreground">
            Ao continuar você aceita os{" "}
            <button className="underline" onClick={() => setModal("terms")}>
              Termos
            </button>{" "}
            e a{" "}
            <button className="underline" onClick={() => setModal("privacy")}>
              Política de Privacidade
            </button>
            .
          </p>
        </div>
      </div>

      <Dialog open={modal !== null} onOpenChange={(o) => !o && setModal(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {modal === "terms" && "Termos de Uso"}
              {modal === "privacy" && "Política de Privacidade"}
            </DialogTitle>
            <DialogDescription>
              Documento institucional resumido da DZ23 para uso da plataforma.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm text-muted-foreground">
            {modal === "terms" && (
              <>
                <p>
                  Ao acessar a DZ23, o usuário se compromete a utilizar a plataforma apenas para
                  operações lícitas da sua empresa, mantendo seus dados de acesso protegidos.
                </p>
                <p>
                  Recursos sujeitos a plano, limites e permissões são liberados conforme a licença
                  ativa da empresa. A DZ23 pode bloquear uso abusivo, tentativas de fraude ou
                  violação de segurança.
                </p>
              </>
            )}
            {modal === "privacy" && (
              <>
                <p>
                  A DZ23 trata dados de conta, operação e atendimento para autenticação, execução
                  dos serviços contratados, segurança, auditoria e suporte.
                </p>
                <p>
                  Dados sensíveis, tokens e credenciais são protegidos por controles técnicos e não
                  devem ser compartilhados em canais públicos. Solicitações LGPD podem ser feitas
                  pelos canais oficiais de atendimento.
                </p>
              </>
            )}
          </div>
          <div className="flex justify-end">
            <Button onClick={() => setModal(null)}>Ok</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function AuthShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-screen min-w-0 items-center justify-center overflow-x-hidden bg-muted/40 px-4 py-6 sm:p-6">
      <div className="min-w-0 w-full max-w-md">
        <div className="mb-5 flex justify-center sm:mb-6">
          <AppLogo variant="full" size={40} />
        </div>
        <div className="sofia-surface min-w-0 overflow-hidden p-4 sm:p-6">
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="mb-4 mt-1 text-sm text-muted-foreground">{subtitle}</p>}
          {children}
        </div>
      </div>
    </div>
  );
}

export function Field({
  id,
  label,
  type = "text",
  value,
  onChange,
}: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type={type} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}
