import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { TeamApiClient } from "@/services/team.service";
import { useAuthStore } from "@/stores/authStore";
import { openWithFreshSession } from "./loginRedirect";
import { ApiError } from "@/lib/api";
import { ScreenState } from "@/components/ds/ScreenState";
import { EXPIRED_LINK_ACTION, EXPIRED_LINK_TITLE, isExpiredLinkError } from "@/components/ds/useScreenState";

type InvitationPreview = Awaited<ReturnType<typeof TeamApiClient.previewInvitation>>;

export function AcceptInvitePage() {
  usePageTitle("Aceitar convite");
  const nav = useNavigate();
  const [params] = useSearchParams();
  const token = useMemo(() => params.get("token")?.trim() ?? "", [params]);
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  // F1-B3 (A21): sem token, ou token recusado pelo servidor, o link "não vale mais".
  const [status, setStatus] = useState<"loading" | "ready" | "expired" | "error">(token ? "loading" : "expired");
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const signedIn = useAuthStore((state) => state.isAuthenticated());
  const signedInEmail = useAuthStore((state) => state.user?.email ?? "");
  const loginRoute = `/auth/login?from=${encodeURIComponent(`/auth/accept-invite?token=${encodeURIComponent(token)}`)}`;

  useEffect(() => {
    let active = true;
    if (!token) {
      setStatus("expired");
      return;
    }

    setStatus("loading");
    TeamApiClient.previewInvitation(token)
      .then((result) => {
        if (!active) return;
        setPreview(result);
        setName(result.user.name);
        setStatus("ready");
      })
      .catch((error: unknown) => {
        if (!active) return;
        setStatus(isExpiredLinkError(error) ? "expired" : "error");
      });

    return () => {
      active = false;
    };
  }, [token, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  async function acceptWithSession() {
    try {
      setSubmitting(true);
      await TeamApiClient.acceptInvitation({ token });
      toast.success("Convite aceito. A nova empresa já aparece na sua lista.");
      openWithFreshSession("/select-company");
    } catch (error) {
      toast.error(invitationErrorMessage(error));
      if (isExpiredLinkError(error)) setStatus("expired");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      title="Aceitar convite"
      subtitle={signedIn ? "Confirme para participar da empresa." : "Crie sua senha para entrar na empresa."}
    >
      {status === "expired" && signedIn && token ? (
        <ScreenState
          kind="empty"
          title="Este convite já foi usado ou venceu"
          description="Se você acabou de entrar por ele, está tudo certo: a empresa já está na sua conta."
          action={{ label: "Ir para o sistema", to: "/dashboard" }}
          className="mt-4"
        />
      ) : status === "expired" ? (
        <ScreenState
          kind="error"
          title={EXPIRED_LINK_TITLE}
          description="Convites valem por tempo limitado e só podem ser usados uma vez. Peça a quem administra a empresa para enviar um novo convite."
          action={{ label: EXPIRED_LINK_ACTION, to: "/auth/invite" }}
          className="mt-4"
        />
      ) : status === "loading" ? (
        <ScreenState kind="loading" title="Validando convite…" className="mt-4" />
      ) : status === "error" || !preview ? (
        <ScreenState
          kind="error"
          title="Não foi possível validar o convite"
          description="Pode ser a conexão. Tente de novo em instantes."
          action={{ label: "Tentar de novo", onClick: retry }}
          className="mt-4"
        />
      ) : signedIn ? (
        <div className="space-y-4">
          <p className="text-sm">
            Convite para <strong>{preview.user.email}</strong>.
          </p>
          {signedInEmail.toLowerCase() === preview.user.email.toLowerCase() ? (
            <Button type="button" className="w-full" disabled={submitting} onClick={() => void acceptWithSession()}>
              {submitting ? "Aceitando..." : "Aceitar convite"}
            </Button>
          ) : (
            <p role="alert" className="text-sm text-muted-foreground">
              Você está com outra conta aberta ({signedInEmail}). Saia dela e abra o link de novo para aceitar.
            </p>
          )}
        </div>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!name.trim() || !password) {
              toast.error("Preencha nome e senha.");
              return;
            }
            if (password.length < 12) {
              toast.error("A senha precisa ter pelo menos 12 caracteres.");
              return;
            }
            if (password !== confirmPassword) {
              toast.error("As senhas não coincidem.");
              return;
            }

            try {
              setSubmitting(true);
              await TeamApiClient.acceptInvitation({
                token,
                name: name.trim(),
                password,
              });
              toast.success("Convite aceito. Entre com seu e-mail e senha.");
              // A conta nasceu aqui (o servidor recusa este formulário a quem já tem conta): a entrada convida a criar a chave.
              nav(`/auth/login?email=${encodeURIComponent(preview.user.email)}`, { state: { newAccount: { email: preview.user.email, needsEmailProof: true } } });
            } catch (error) {
              toast.error(invitationErrorMessage(error));
              if (isExpiredLinkError(error)) setStatus("expired");
            } finally {
              setSubmitting(false);
            }
          }}
          className="space-y-4"
        >
          <div className="space-y-1.5">
            <span className="text-sm font-medium">E-mail</span>
            <div className="rounded-md border bg-muted/40 px-3 py-2 text-sm">{preview.user.email}</div>
          </div>
          <Field id="name" label="Nome completo" value={name} onChange={setName} />
          <Field id="password" label="Senha (mínimo 12 caracteres)" type="password" value={password} onChange={setPassword} />
          <Field id="confirm-password" label="Confirme a senha" type="password" value={confirmPassword} onChange={setConfirmPassword} />
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Criando conta..." : "Criar conta"}
          </Button>
        </form>
      )}
      {!signedIn && token && (status === "ready" || status === "expired") ? (
        <p className="mt-4 text-center text-sm text-muted-foreground">
          Já tem conta?{" "}
          <Link
            to={loginRoute}
            // Conta ainda por nascer: entrando com o Google, o e-mail já vem comprovado.
            state={preview?.user.status === "pending" ? { newAccount: { email: preview.user.email, needsEmailProof: false } } : undefined}
            className="font-medium text-foreground hover:underline">
            Entrar para aceitar
          </Link>
        </p>
      ) : null}
    </AuthShell>
  );
}

function invitationErrorMessage(error: unknown): string {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : "";
  if (serverCode === "TEAM_INVITATION_INVALID" || isExpiredLinkError(apiError)) return "Este convite é inválido, expirou ou já foi utilizado.";
  // F0-D8f: 403 do backend quando o acesso da pessoa a esta empresa foi revogado.
  if (serverCode === "TEAM_INVITATION_COMPANY_ACCESS_REVOKED") return "Seu acesso a esta empresa foi revogado. Peça um novo convite ao responsável.";
  if (apiError.code === "validation") return "A senha não atende à política de segurança.";
  if (apiError.code === "conflict") return "Esta conta já foi ativada. Entre com seu e-mail e senha.";
  return "Não foi possível aceitar este convite. Tente novamente.";
}
