import { useState } from "react";
import { Link, Navigate, useSearchParams } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { runtime } from "@/config/runtime";

export function InvitePage() {
  usePageTitle("Convidar usuário");
  const [params] = useSearchParams();
  const token = params.get("token")?.trim() ?? "";
  const [email, setEmail] = useState("");
  const backendRequired = runtime.USE_REST_API;

  // F1-B3 (A21): link de convite que chegou aqui com token é um aceite; a tela de aceite valida o
  // token e, se ele não vale mais, mostra "Este link não vale mais" com a saída.
  if (token) {
    return <Navigate to={`/auth/accept-invite?token=${encodeURIComponent(token)}`} replace />;
  }

  return (
    <AuthShell title="Convidar usuário" subtitle="Envie um convite para sua empresa.">
      <p className="mb-4 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
        Recebeu um convite que não vale mais? Peça a quem administra a empresa para enviar um novo convite.
      </p>
      {backendRequired ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>
            Convites são criados na área de Equipe, depois de entrar. O DZ23 envia o link de aceite
            para o e-mail da pessoa convidada.
          </p>
          <Button asChild className="w-full">
            <Link to="/settings">Entrar e abrir Equipe</Link>
          </Button>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            toast.success("Convite registrado no ambiente local.");
            setEmail("");
          }}
          className="space-y-4"
        >
          <Field id="email" label="E-mail do convidado" type="email" value={email} onChange={setEmail} />
          <Button type="submit" className="w-full">Registrar convite local</Button>
        </form>
      )}
    </AuthShell>
  );
}
