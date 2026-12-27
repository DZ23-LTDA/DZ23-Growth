import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useSearchParams } from "react-router";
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
import { loginErrorMessage } from "./loginErrorMessage";
import { selectableTenantsFromError, type SelectableTenant } from "./tenantSelection";
import { invitationTokenFromRoute, postLoginTarget } from "./loginRedirect";
import { useAuthStore } from "@/stores/authStore";
import { AuthApiClient } from "@/services/auth/auth-api-client";
import { mountGoogleSignInButton } from "@/services/auth/google-identity-client";
import { UnknownSecondFactor } from "@/components/auth/UnknownSecondFactor";
import { TotpRequiredError, totpErrorMessage, totpServerCode } from "@/services/auth/totp-api-client";

const REMEMBER_KEY = "dz23.login.remember";
export function LoginPage() {
  const defaultRoute = import.meta.env.VITE_APP_SHELL === "admin-master" ? "/" : "/dashboard";
  usePageTitle("Entrar");
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { signIn, signInWithPasskey, signInWithGoogleCredential, signInWithTotp, isAuthenticated, loading } = useAuth();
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
  const [totpChallenge, setTotpChallenge] = useState<{ challengeId: string; email: string | null } | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [totpError, setTotpError] = useState<string | null>(null);
  const totpInputRef = useRef<HTMLInputElement>(null);
  const totpChallengeRef = useRef<typeof totpChallenge>(null);
  totpChallengeRef.current = totpChallenge;
  useEffect(() => {
    if (totpChallenge) totpInputRef.current?.focus();
  }, [totpChallenge]);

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
    setTotpChallenge(null);
    setTotpCode("");
    setTotpError(null);
  }

  async function submitPasskey() {
    const submittedEmail = (emailInputRef.current?.value ?? email).trim();
    if (!submittedEmail) return toast.error("Informe o e-mail para usar sua passkey");
    if (busy) return;
    setBusy(true);
    try {
      await signInWithPasskey(submittedEmail);
      if (remember) localStorage.setItem(REMEMBER_KEY, submittedEmail);
      toast.success("Autenticação confirmada");
      redirectAfter();
    } catch (err) {
      toast.error(loginErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (isAuthenticated) {
    const auth = useAuthStore.getState();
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
                      onClick={() => void submitCredentials(tenant.slug)}
                    >
                      {tenant.name}
                    </Button>
                  </li>
                ))}
              </ul>
              <Button type="button" variant="ghost" size="sm" onClick={() => setTenantChoices([])}>
                Cancelar
              </Button>
            </section>
          ) : null}

          {totpChallenge ? (
            <form onSubmit={onSubmitTotp} className="space-y-4" aria-labelledby="totp-title" noValidate>
              <div>
                <h2 id="totp-title" className="text-sm font-medium">Verificação em duas etapas</h2>
                <p className="text-sm text-muted-foreground">
                  Digite o código de 6 dígitos que aparece no seu aplicativo autenticador. Sem o
                  celular? Use um código de recuperação.
                </p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="totp-code">Código de verificação</Label>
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
              <UnknownSecondFactor proof={{ challengeId: totpChallenge.challengeId }} />
              <Button type="button" variant="ghost" className="w-full" disabled={busy} onClick={cancelTotp}>
                Voltar
              </Button>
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
              <Fingerprint className="mr-2 h-4 w-4" />Entrar com passkey
            </Button>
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
