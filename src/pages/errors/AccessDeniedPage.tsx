import { Link } from "react-router";
import { ShieldAlert, ArrowLeft } from "lucide-react";
import type { AppRole, Permission } from "@/types/auth";
import { APP_ROLE_LABELS } from "@/types/auth";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";
import { Button } from "@/components/ui/button";

interface Props {
  requiredPermission?: Permission;
  requiredRoles?: AppRole[];
}

export function AccessDeniedPage({ requiredPermission, requiredRoles }: Props) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-6 py-16 text-center">
      <div className="rounded-full bg-amber-50 p-4 text-amber-600 ring-1 ring-amber-200">
        <ShieldAlert className="h-8 w-8" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Acesso negado</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          Seu perfil atual não tem permissão para acessar esta área. Fale com um administrador da empresa
          se precisar de acesso.
        </p>
        {requiredPermission && (
          <p className="text-xs text-muted-foreground">
            Permissão necessária: <code className="rounded bg-muted px-1.5 py-0.5">{requiredPermission}</code>
          </p>
        )}
        {requiredRoles && requiredRoles.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Papéis permitidos: {requiredRoles.map((r) => APP_ROLE_LABELS[r]).join(", ")}
          </p>
        )}
      </div>
      <div className="flex items-center gap-3">
        <SofiaMascot variant="icon" state="warning" size="sm" animated />
        <span className="text-xs text-muted-foreground">
          Sofia: posso te encaminhar ao seu gestor.
        </span>
      </div>
      <Button asChild variant="secondary">
        <Link to="/dashboard">
          <ArrowLeft className="mr-2 h-4 w-4" /> Voltar ao Dashboard
        </Link>
      </Button>
    </div>
  );
}

export default AccessDeniedPage;
