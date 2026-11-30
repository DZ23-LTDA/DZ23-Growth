import { Link } from "react-router";
import { ShieldOff, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateShell } from "./StateShell";

interface Props {
  title?: string;
  description?: string;
  backTo?: string;
}

export function ForbiddenState({
  title = "Acesso restrito",
  description = "Você não tem permissão para ver este conteúdo. Fale com um administrador se precisar de acesso.",
  backTo = "/dashboard",
}: Props) {
  return (
    <StateShell
      icon={ShieldOff}
      tone="warning"
      headingLevel="h1"
      title={title}
      description={description}
      action={
        <Button asChild variant="secondary" size="sm">
          <Link to={backTo}>
            <ArrowLeft className="mr-1.5 h-3.5 w-3.5" /> Voltar
          </Link>
        </Button>
      }
    />
  );
}
