import { RefreshCw } from "lucide-react";
import { useId } from "react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useCompanyZone } from "@/contexts/company-zone";
import { ApiError } from "@/lib/http/ApiError";
import { cn } from "@/lib/utils";
import {
  PROVIDER_UNCONFIRMED_LABEL,
  describeCheckedAgo,
  formatProviderDateTime,
  providerHealthLabel,
  providerModeLabel,
  type ProviderHealthStatus,
  type ResolvedProviderStatusCard,
} from "@/pages/settings/integration-status";

import { useCheckProvider } from "./hooks";

const HEALTH_CLASS: Record<ProviderHealthStatus | "nao_verificado", string> = {
  // emerald-700 com texto branco tem contraste 5,0:1.
  ok: "border-transparent bg-emerald-700 text-white",
  degradado: "border-amber-300 bg-amber-50 text-amber-900",
  falha: "border-transparent bg-destructive text-destructive-foreground",
  nao_configurado: "border-border bg-secondary text-foreground",
  nao_verificado: "border-border bg-background text-muted-foreground",
};

function checkErrorMessage(error: unknown): string {
  if (error instanceof ApiError && error.message) return error.message;
  return "Não foi possível verificar agora. Tente de novo em alguns minutos.";
}

/**
 * F3-F1 — um cartão por provedor: modo ("Conectado", "Conectado, ainda não testado", "Simulador local
 * (só teste)", "Ainda não conectado", "Desligado"), saúde em palavras, "última verificação há X", quando funcionou pela última
 * vez, a próxima ação e "Verificar agora" (só com `settings.edit` e lista confirmada pelo servidor).
 */
export function ProviderHealthCard({ card, canCheck, now = new Date() }: { card: ResolvedProviderStatusCard; canCheck: boolean; now?: Date }) {
  const titleId = useId();
  const companyZone = useCompanyZone();
  const check = useCheckProvider();
  const health = card.health;
  const healthKey = health?.status ?? "nao_verificado";
  const lastSuccess = formatProviderDateTime(card.lastSuccessAt, companyZone);
  return (
    <article aria-labelledby={titleId} className="min-w-0">
      <Card className="h-full rounded-2xl border-border/80 bg-card shadow-sm">
        <CardContent className="flex h-full min-w-0 flex-col gap-3 p-5">
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
            <h3 id={titleId} className="min-w-0 break-words text-base font-bold leading-tight tracking-tight">{card.name}</h3>
            {card.confirmed ? (
              <Badge variant="outline" className="shrink-0 rounded-full px-2.5 font-medium">{providerModeLabel(card.mode, card.lastSuccessAt)}</Badge>
            ) : (
              <Badge variant="outline" className="shrink-0 rounded-full border-amber-300 bg-amber-50 px-2.5 font-medium text-amber-900">{PROVIDER_UNCONFIRMED_LABEL}</Badge>
            )}
          </div>
          <dl className="space-y-2 text-sm text-muted-foreground">
            <div className="flex justify-between gap-3">
              <dt>Saúde</dt>
              <dd>
                <Badge variant="outline" className={cn("rounded-full px-2.5 font-medium", HEALTH_CLASS[healthKey])}>{providerHealthLabel(health)}</Badge>
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt>Última verificação</dt>
              <dd className="text-right text-foreground">{describeCheckedAgo(health?.checkedAt, now)}</dd>
            </div>
            {lastSuccess ? (
              <div className="flex justify-between gap-3">
                <dt>Funcionou pela última vez</dt>
                <dd className="text-right text-foreground">{lastSuccess}</dd>
              </div>
            ) : null}
          </dl>
          {health?.message ? <p className="break-words text-xs leading-5 text-muted-foreground">{health.message}</p> : null}
          {card.nextAction ? <p className="break-words text-xs leading-5 text-foreground">{card.nextAction}</p> : null}
          {check.isError ? (
            <p role="alert" className="break-words text-xs leading-5 text-destructive">{checkErrorMessage(check.error)}</p>
          ) : null}
          {canCheck && card.confirmed ? (
            <div className="mt-auto pt-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="rounded-xl"
                disabled={check.isPending}
                aria-label={`Verificar agora: ${card.name}`}
                onClick={() => check.mutate(card.id)}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", check.isPending && "animate-spin")} aria-hidden="true" />
                {check.isPending ? "Verificando…" : "Verificar agora"}
              </Button>
            </div>
          ) : null}
        </CardContent>
      </Card>
    </article>
  );
}
