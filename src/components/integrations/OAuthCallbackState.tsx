import { CheckCircle2, Loader2, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

export type OAuthCallbackPhase = "pending" | "success" | "error";

interface Props {
  phase: OAuthCallbackPhase;
  providerName?: string;
  message?: string;
}

export function OAuthCallbackState({ phase, providerName, message }: Props) {
  const config = {
    pending: { Icon: Loader2, className: "text-primary animate-spin", title: "Finalizando conexão…" },
    success: { Icon: CheckCircle2, className: "text-emerald-500", title: `Conectado com ${providerName ?? "o provedor"}` },
    error: { Icon: XCircle, className: "text-destructive", title: "Não foi possível conectar" },
  }[phase];

  return (
    <div className="flex flex-col items-center gap-4 rounded-lg border border-border bg-card px-6 py-10 text-center">
      <config.Icon className={cn("h-10 w-10", config.className)} />
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{config.title}</h2>
        {message ? <p className="text-sm text-muted-foreground">{message}</p> : null}
      </div>
    </div>
  );
}
