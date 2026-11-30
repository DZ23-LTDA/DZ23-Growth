import { Link } from "react-router";
import { LockKeyhole, Sparkles } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SofiaMascot } from "@/components/sofia/SofiaMascot";

export function FeatureLockedPage({
  featureKey,
  moduleId,
}: {
  featureKey: string;
  moduleId?: string;
}) {
  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center justify-center gap-6 py-16 text-center">
      <div className="rounded-full bg-amber-50 p-4 text-amber-600 ring-1 ring-amber-200">
        <LockKeyhole className="h-8 w-8" />
      </div>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight">Recurso bloqueado pelo plano</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          O recurso <strong>{featureKey}</strong>
          {moduleId ? <> do m&oacute;dulo <strong>{moduleId}</strong></> : null} n&atilde;o est&aacute;
          liberado para a licen&ccedil;a atual desta empresa.
        </p>
      </div>
      <div className="flex items-center gap-3">
        <SofiaMascot variant="icon" state="warning" size="sm" animated />
        <span className="text-xs text-muted-foreground">
          Sofia: posso ajudar a escolher o upgrade certo para liberar este fluxo.
        </span>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3">
        <Button asChild>
          <Link to={`/planos?feature=${encodeURIComponent(featureKey)}`}>
            <Sparkles className="mr-2 h-4 w-4" /> Ver planos e upgrade
          </Link>
        </Button>
        <Button asChild variant="secondary">
          <Link to="/dashboard">Voltar ao Dashboard</Link>
        </Button>
      </div>
    </div>
  );
}

export default FeatureLockedPage;
