import { useId } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import { MetricValue } from "@/components/ds/MetricValue";
import { Skeleton } from "@/components/ui/skeleton";

import type { HomeCardDefinition, HomeCardState } from "./homeCards";

const BASIS_LABEL = { period: "no período", current: "agora" } as const;

export interface HomeCardProps {
  card: HomeCardDefinition;
  state: HomeCardState;
  /** "Tentar de novo" do estado indisponível: recarrega só o resumo, não a página. */
  onRetry: () => void;
}

/**
 * Um cartão do Início (F1-F4): título com o relógio do número, o valor nos estados honestos do
 * `MetricValue` (zero real, indisponível) e a fonte escrita no cartão, não só no `title`.
 */
export function HomeCard({ card, state, onRetry }: HomeCardProps) {
  const titleId = useId();
  return (
    <article aria-labelledby={titleId} className="flex h-full flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm">
      <h3 id={titleId} className="text-sm font-medium text-muted-foreground">
        {card.title} <span className="whitespace-nowrap">· {BASIS_LABEL[card.basis]}</span>
      </h3>
      {state.status === "carregando" ? (
        <div role="status" aria-label="Carregando valor"><Skeleton className="h-8 w-32" /></div>
      ) : state.status === "indisponivel" ? (
        <MetricValue status="indisponivel" format={card.format} source={card.source} action={{ label: "Tentar de novo", onClick: onRetry }} />
      ) : (
        <MetricValue status={state.status} value={state.value} format={card.format} source={card.source} />
      )}
      <p className="text-xs text-muted-foreground">Fonte: {card.source}</p>
      <Link
        to={card.href}
        className="mt-auto inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label={`Abrir ${card.title}`}
      >
        Abrir <ArrowRight className="h-4 w-4" aria-hidden="true" />
      </Link>
    </article>
  );
}
