import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { AuthApiClient } from "@/services/auth/auth-api-client";

export function ForgotPasswordPage() {
  usePageTitle("Recuperar senha");
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);

  return (
    <AuthShell title="Recuperar senha" subtitle="Enviaremos um link para redefinir.">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            setSubmitting(true);
            await AuthApiClient.requestPasswordReset({ email });
            toast.success("Se o e-mail existir, enviaremos instrucoes.");
          } catch {
            toast.error("Nao foi possivel solicitar a redefinicao agora.");
          } finally {
            setSubmitting(false);
          }
        }}
        className="space-y-4"
      >
        <Field id="email" label="E-mail" type="email" value={email} onChange={setEmail} />
        <Button type="submit" className="w-full" disabled={submitting}>
          {submitting ? "Enviando..." : "Enviar link"}
        </Button>
      </form>
      <div className="mt-4 text-center text-xs text-muted-foreground">
        <Link to="/auth/login" className="hover:text-foreground">Voltar ao login</Link>
      </div>
    </AuthShell>
  );
}
