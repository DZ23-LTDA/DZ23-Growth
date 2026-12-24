import { AlertTriangle, ArrowRight, Bot } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { DashboardInsightDto, DashboardInsightReasonCode } from "@/services/dashboard.service";

/**
 * Explains, in plain Portuguese, why Sofia has nothing to say. The dashboard
 * never fills the gap with invented prose, so the reason is shown instead.
 */
const UNAVAILABLE_REASON: Record<DashboardInsightReasonCode, string> = {
  SOFIA_LLM_UNAVAILABLE:
    "A Sofia está fora do ar no momento. Os números do painel continuam corretos e atualizados.",
  SOFIA_OUTPUT_INVALID:
    "A Sofia não conseguiu montar o resumo desta vez. Tente novamente em alguns instantes.",
  SOFIA_OUTPUT_UNGROUNDED:
    "O resumo foi descartado porque citava um dado que não está no painel. Preferimos não mostrar nada a mostrar algo incorreto.",
  DASHBOARD_DATA_UNAVAILABLE:
    "Ainda não há dados autorizados no período para a Sofia resumir.",
};

interface Props {
  insight: DashboardInsightDto | undefined;
  loading: boolean;
  error: boolean;
  /** Resposta do servidor quando o limite de análises por hora acabou. */
  limitMessage?: string;
  onRetry: () => void;
}

/**
 * A cold summary costs a round trip to the model, measured at five to twenty
 * seconds in production. Three grey bars for twenty seconds read as a frozen
 * panel, so once the wait stops being instantaneous the card says what it is
 * waiting for. It is the same wait either way — the difference is whether the
 * owner can tell the product is working.
 */
const AVISO_DE_ESPERA_MS = 3_000;

export function SofiaExecutiveSummary({ insight, loading, error, limitMessage, onRetry }: Props) {
  const [esperaLonga, setEsperaLonga] = useState(false);

  useEffect(() => {
    if (!loading) {
      setEsperaLonga(false);
      return;
    }
    const id = setTimeout(() => setEsperaLonga(true), AVISO_DE_ESPERA_MS);
    return () => clearTimeout(id);
  }, [loading]);

  return (
    <Card className="rounded-xl" aria-labelledby="sofia-summary-title">
      <CardHeader>
        <CardTitle id="sofia-summary-title" className="flex items-center gap-2 text-base">
          <Bot className="h-4 w-4 text-primary" aria-hidden="true" /> Resumo da Sofia
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? (
          <div className="space-y-2" role="status" aria-label="Carregando o resumo da Sofia">
            <Skeleton className="h-5 w-4/5 rounded" />
            <Skeleton className="h-4 w-full rounded" />
            <Skeleton className="h-4 w-3/5 rounded" />
            {esperaLonga ? (
              <p className="pt-1 text-sm text-muted-foreground">
                A Sofia está lendo os números do painel. Isso leva alguns segundos.
              </p>
            ) : null}
          </div>
        ) : error ? (
          <div className="space-y-3" role="alert">
            <p className="text-sm text-muted-foreground">
              {limitMessage ?? "Não foi possível falar com a Sofia agora. Nenhum número do painel foi afetado."}
            </p>
            <Button variant="outline" onClick={onRetry}>Tentar novamente</Button>
          </div>
        ) : insight?.status === "available" && insight.headline ? (
          <>
            <p className="text-sm leading-relaxed">{insight.headline}</p>

            {insight.highlights.length > 0 ? (
              <ul className="space-y-1.5 text-sm text-muted-foreground">
                {insight.highlights.map((item) => (
                  <li key={item} className="flex gap-2">
                    <span aria-hidden="true">•</span>
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {insight.risks.length > 0 ? (
              <div className="space-y-1.5">
                <h3 className="flex items-center gap-1.5 text-sm font-medium">
                  <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden="true" />
                  Pontos de atenção
                </h3>
                <ul className="space-y-1.5 text-sm text-muted-foreground">
                  {insight.risks.map((item) => (
                    <li key={item} className="flex gap-2">
                      <span aria-hidden="true">•</span>
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {insight.suggestedActions.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {insight.suggestedActions.map((action) => (
                  <Button key={action.href} asChild variant="outline" size="sm">
                    <Link to={action.href}>{action.label}</Link>
                  </Button>
                ))}
              </div>
            ) : null}

            {insight.basedOn.unavailableDatasets.length > 0 ? (
              <p className="text-xs text-muted-foreground">
                A Sofia não considerou dados sem permissão para o seu perfil.
              </p>
            ) : null}
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            {UNAVAILABLE_REASON[insight?.reasonCode ?? "SOFIA_LLM_UNAVAILABLE"]}
          </p>
        )}

        <Button asChild className="w-full sm:w-auto">
          <Link to="/dashboard/sofia">
            Abrir Sofia <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </Button>
      </CardContent>
    </Card>
  );
}
