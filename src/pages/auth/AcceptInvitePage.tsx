import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { TeamApiClient } from "@/services/team.service";
import { ApiError } from "@/lib/api";

type InvitationPreview = Awaited<ReturnType<typeof TeamApiClient.previewInvitation>>;

export function AcceptInvitePage() {
  usePageTitle("Aceitar convite");
  const nav = useNavigate();
  const [params] = useSearchParams();
  const token = useMemo(() => params.get("token")?.trim() ?? "", [params]);
  const [preview, setPreview] = useState<InvitationPreview | null>(null);
  const [loading, setLoading] = useState(Boolean(token));
  const [submitting, setSubmitting] = useState(false);
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  useEffect(() => {
    let active = true;
    if (!token) {
      setLoading(false);
      return;
    }

    setLoading(true);
    TeamApiClient.previewInvitation(token)
      .then((result) => {
        if (!active) return;
        setPreview(result);
        setName(result.user.name);
      })
      .catch(() => {
        if (!active) return;
        toast.error("Convite invalido ou expirado.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  return (
    <AuthShell title="Aceitar convite" subtitle="Crie sua senha para entrar na empresa.">
      {!token ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>O link de convite esta incompleto.</p>
          <Button asChild className="w-full">
            <Link to="/auth/login">Ir para login</Link>
          </Button>
        </div>
      ) : loading ? (
        <div className="text-sm text-muted-foreground">Validando convite...</div>
      ) : !preview ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>Este convite nao esta mais disponivel.</p>
          <Button asChild className="w-full">
            <Link to="/auth/login">Ir para login</Link>
          </Button>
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
              nav(`/auth/login?email=${encodeURIComponent(preview.user.email)}`);
            } catch (error) {
              toast.error(invitationErrorMessage(error));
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
    </AuthShell>
  );
}

function invitationErrorMessage(error: unknown): string {
  const apiError = ApiError.from(error);
  const serverCode = typeof apiError.details?.serverCode === "string" ? apiError.details.serverCode : "";
  if (serverCode === "TEAM_INVITATION_INVALID") return "Este convite é inválido, expirou ou já foi utilizado.";
  // F0-D8f: 403 do backend quando o acesso da pessoa a esta empresa foi revogado.
  if (serverCode === "TEAM_INVITATION_COMPANY_ACCESS_REVOKED") return "Seu acesso a esta empresa foi revogado. Peça um novo convite ao responsável.";
  if (apiError.code === "validation") return "A senha não atende à política de segurança.";
  if (apiError.code === "conflict") return "Esta conta já foi ativada. Entre com seu e-mail e senha.";
  return "Não foi possível aceitar este convite. Tente novamente.";
}
