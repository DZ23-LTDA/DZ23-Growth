import type { ReactNode } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { countText } from "@/features/fiscal/format";

import { homeErrorInfo } from "./api";

/** Estado de uma leitura (o que `useQuery` devolve, só o que a linha usa). */
export interface CountQueryState {
  isError: boolean;
  isPending: boolean;
  error: unknown;
  refetch: () => unknown;
}

const LINK_CLASS = "inline-flex min-h-11 items-center text-sm text-muted-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function Loading() {
  return <div role="status" aria-label="Carregando valor"><Skeleton className="h-8 w-16" /></div>;
}

/** Erro da linha: a mensagem do servidor e "Tentar de novo" (só nela). Sem acesso (403), só a explicação. */
function ErrorBlock({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const info = homeErrorInfo(error);
  if (info.forbidden) return <p className="text-sm text-muted-foreground">{info.message}</p>;
  return (
    <div role="alert" className="space-y-2">
      <p className="text-sm">{info.message}</p>
      <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={onRetry}>Tentar de novo</Button>
    </div>
  );
}

export interface HomeCountRowProps {
  label: string;
  query: CountQueryState;
  /** O número desta linha, tirado do que o servidor devolveu; `null` = a resposta não trouxe (nunca vira zero). */
  value: number | null;
  /** Para onde a linha leva ("Ver os produtos abaixo do mínimo"). */
  to?: string;
  toLabel?: string;
  /** Destaca em vermelho quando maior que zero (pendência, atraso). */
  alert?: boolean;
  /** Complemento embaixo do número ("o mais antigo: Caixa 1, de Ana, há 15 h"). */
  note?: ReactNode;
}

/**
 * Uma linha de número do Início (F5-H3): carrega e falha sozinha, mostra o zero que o servidor contou (zero real) e nunca troca erro
 * por zero. O número é sempre o do servidor.
 */
export function HomeCountRow({ label, query, value, to, toLabel, alert, note }: HomeCountRowProps) {
  // Erro de rede ou resposta sem o número: nunca vira zero. Carregando: esqueleto.
  const failed = query.isError || (!query.isPending && value === null);
  const loading = !failed && (query.isPending || value === null);
  return (
    <div className="space-y-0.5">
      <div role="group" aria-label={label} className="flex min-w-0 items-baseline justify-between gap-3">
        {to ? <Link to={to} aria-label={toLabel ?? label} className={LINK_CLASS}>{label}</Link> : <span className="text-sm text-muted-foreground">{label}</span>}
        <span className="text-right">
          {loading ? <Loading /> : null}
          {!failed && !loading && value !== null ? (
            <span className={`text-2xl font-semibold tabular-nums ${alert && value > 0 ? "text-destructive" : ""}`}>{countText(value)}</span>
          ) : null}
        </span>
      </div>
      {failed ? <ErrorBlock error={query.error} onRetry={() => void query.refetch()} /> : null}
      {note && !failed && !loading ? <p className="text-right text-xs text-muted-foreground">{note}</p> : null}
    </div>
  );
}