import { useMemo, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { usePageTitle } from "@/hooks/usePageTitle";
import { AuthShell, Field } from "./LoginPage";

export function FirstLoginPage() {
  usePageTitle("Primeiro acesso");
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = useMemo(() => params.get("token") ?? "", [params]);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!token) return toast.error("Link de acesso invalido.");
    if (password.length < 12) return toast.error("A senha precisa ter pelo menos 12 caracteres.");
    if (password !== confirm) return toast.error("As senhas nao coincidem.");

    setBusy(true);
    try {
      await api.post(
        "/api/onboarding/complete",
        { token, password },
        { skipAuth: true, retry: false },
      );
      toast.success("Senha criada. Faca login para entrar no seu workspace.");
      navigate("/auth/login", { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Nao foi possivel concluir o primeiro acesso.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Crie sua senha"
      subtitle="Seu workspace foi ativado. Defina a senha do owner para acessar o DZ23."
    >
      {!token ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>Este link de primeiro acesso esta incompleto ou expirou.</p>
          <Button asChild className="w-full">
            <Link to="/auth/login">Voltar para login</Link>
          </Button>
        </div>
      ) : (
        <form onSubmit={onSubmit} className="space-y-4">
          <Field id="password" label="Nova senha" type="password" value={password} onChange={setPassword} />
          <Field id="confirm" label="Confirmar senha" type="password" value={confirm} onChange={setConfirm} />
          <Button type="submit" className="w-full" disabled={busy}>
            {busy ? "Criando acesso..." : "Criar senha e continuar"}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
