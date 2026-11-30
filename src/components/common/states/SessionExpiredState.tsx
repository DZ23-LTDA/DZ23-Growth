import { Link } from "react-router";
import { LogIn, TimerOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { StateShell } from "./StateShell";

interface Props {
  redirectTo?: string;
}

export function SessionExpiredState({ redirectTo = "/auth/login" }: Props) {
  return (
    <StateShell
      icon={TimerOff}
      tone="info"
      title="Sessão expirada"
      description="Por segurança, sua sessão foi encerrada. Faça login novamente para continuar."
      action={
        <Button asChild size="sm">
          <Link to={redirectTo}>
            <LogIn className="mr-1.5 h-3.5 w-3.5" /> Entrar novamente
          </Link>
        </Button>
      }
    />
  );
}
