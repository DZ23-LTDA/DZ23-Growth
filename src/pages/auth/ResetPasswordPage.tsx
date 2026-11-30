import { useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { AuthApiClient } from "@/services/auth/auth-api-client";

export function ResetPasswordPage() {
  usePageTitle("Redefinir senha");
  const nav = useNavigate();
  const [params] = useSearchParams();
  const token = params.get("token")?.trim() ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);

  return (
    <AuthShell title="Redefinir senha">
      {!token ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>O link de redefinicao esta incompleto ou expirado.</p>
          <Button asChild className="w-full">
            <Link to="/auth/forgot">Solicitar novo link</Link>
          </Button>
        </div>
      ) : (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (password.length < 12) return toast.error("Minimo 12 caracteres");
            if (password !== confirm) return toast.error("As senhas nao coincidem");
            try {
              setSubmitting(true);
              await AuthApiClient.confirmPasswordReset({ token, password });
              toast.success("Senha redefinida. Entre novamente.");
              nav("/auth/login");
            } catch {
              toast.error("Nao foi possivel redefinir a senha.");
            } finally {
              setSubmitting(false);
            }
          }}
          className="space-y-4"
        >
          <Field id="password" label="Nova senha" type="password" value={password} onChange={setPassword} />
          <Field id="confirm" label="Confirmar senha" type="password" value={confirm} onChange={setConfirm} />
          <Button type="submit" className="w-full" disabled={submitting}>
            {submitting ? "Redefinindo..." : "Redefinir"}
          </Button>
        </form>
      )}
    </AuthShell>
  );
}
