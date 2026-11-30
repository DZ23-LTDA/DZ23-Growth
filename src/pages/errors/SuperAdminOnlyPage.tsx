import { Link } from "react-router";
import { Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";

export function SuperAdminOnlyPage() {
  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-6 py-16 text-center">
      <div className="rounded-full bg-slate-900/5 p-4 text-slate-800 ring-1 ring-slate-200">
        <Lock className="h-8 w-8" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Área restrita</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          Esta área é exclusiva da equipe interna DZ23 (Super Admin da plataforma). Se você acredita que
          deveria ter acesso, contate o time da plataforma.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <SofiaMascot variant="icon" state="warning" size="sm" animated />
        <span className="text-xs text-muted-foreground">Sofia: só Super Admin DZ23 entra aqui.</span>
      </div>
      <Button asChild variant="secondary">
        <Link to="/dashboard">Voltar ao Dashboard</Link>
      </Button>
    </div>
  );
}

export default SuperAdminOnlyPage;
