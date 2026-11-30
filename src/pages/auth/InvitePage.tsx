import { useState } from "react";
import { Link } from "react-router";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { AuthShell, Field } from "./LoginPage";
import { usePageTitle } from "@/hooks/usePageTitle";
import { runtime } from "@/config/runtime";

export function InvitePage() {
  usePageTitle("Convidar usuario");
  const [email, setEmail] = useState("");
  const backendRequired = runtime.USE_REST_API;

  return (
    <AuthShell title="Convidar usuario" subtitle="Envie um convite para sua empresa.">
      {backendRequired ? (
        <div className="space-y-4 text-sm text-muted-foreground">
          <p>
            Convites reais sao criados na area autenticada de Equipe, com usuario,
            membership, token hash-only e link de aceite gerados pelo backend DZ23.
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
