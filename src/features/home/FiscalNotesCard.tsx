import { useId, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import { CURRENT_PHASE, isAvailable, type Phase } from "@/app/modules/types";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAccess } from "@/features/access/useAccess";
import type { FiscalEnvironment } from "@/features/fiscal/api";
import { countText } from "@/features/fiscal/format";
import { COUNTERS_ONLY, useFiscalDocuments, useReceivedCounters } from "@/features/fiscal/hooks";
import { SALES_PATH, fiscalReceivedPath } from "@/features/fiscal/paths";

import { homeErrorInfo } from "./api";
import { FISCAL_NOTES_CARD } from "./homeCards";

const LINK_CLASS = "inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const SEAL: Record<Exclude<FiscalEnvironment, "producao">, string> = {
  simulacao: "Simulação — sem valor fiscal",
  homologacao: "Homologação — sem valor fiscal",
};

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

function CountRow({ label, children, to, toLabel }: { label: string; children: ReactNode; to?: string; toLabel?: string }) {
  return (
    <div role="group" aria-label={label} className="flex min-w-0 items-baseline justify-between gap-3">
      {to ? (
        <Link to={to} aria-label={toLabel ?? label} className="inline-flex min-h-11 items-center text-sm text-muted-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{label}</Link>
      ) : (
        <span className="text-sm text-muted-foreground">{label}</span>
      )}
      <span className="text-right">{children}</span>
    </div>
  );
}

const Count = ({ value, alert }: { value: number; alert?: boolean }) => (
  <span className={`text-2xl font-semibold tabular-nums ${alert && value > 0 ? "text-destructive" : ""}`}>{countText(value)}</span>
);

export interface FiscalNotesCardProps {
  /** Fase atual; só os testes mudam (o cartão nasce na F4, junto com as telas de destino). */
  phase?: Phase;
}

/**
 * F4-I7 — cartão "Notas fiscais" do Início: pendentes, rejeitadas e NF-e a manifestar, com o número que o servidor contou.
 * Só para quem vê notas fiscais (a linha "A manifestar" pede também as notas recebidas); antes da F4 não aparece nem pede
 * nada. Cada linha carrega e falha sozinha e a falha nunca vira zero. Em simulação ou homologação o selo diz que não vale.
 */
export function FiscalNotesCard({ phase = CURRENT_PHASE }: FiscalNotesCardProps) {
  const titleId = useId();
  const { can } = useAccess();
  const shows = isAvailable(FISCAL_NOTES_CARD.availableFrom, phase) && FISCAL_NOTES_CARD.access.every((resource) => can(resource, "view"));
  const showsReceived = shows && can(FISCAL_NOTES_CARD.receivedAccess, "view");
  const notes = useFiscalDocuments(COUNTERS_ONLY, { enabled: shows });
  const received = useReceivedCounters(showsReceived);
  if (!shows) return null;

  const counters = notes.data?.counters;
  const empty = counters !== undefined
    && counters.pendentes + counters.autorizadas + counters.canceladas + counters.rejeitadas === 0
    && !counters.environment;
  const environment = counters?.environment;
  const seal = environment && environment !== "producao" ? SEAL[environment] : null;

  let notesBody: ReactNode;
  if (notes.isError) {
    notesBody = <ErrorBlock error={notes.error} onRetry={() => void notes.refetch()} />;
  } else if (!counters) {
    notesBody = <Loading />;
  } else if (empty) {
    notesBody = (
      <>
        <p className="text-sm">Nenhuma nota emitida ainda. Emita a primeira a partir de uma venda.</p>
        {can("fiscal", "create") ? <Link to={SALES_PATH} className={LINK_CLASS}>Emitir a partir de uma venda</Link> : null}
      </>
    );
  } else {
    notesBody = (
      <>
        <CountRow label="Pendentes"><Count value={counters.pendentes} /></CountRow>
        <CountRow label="Rejeitadas"><Count value={counters.rejeitadas} alert /></CountRow>
      </>
    );
  }

  let receivedBody: ReactNode = null;
  if (showsReceived) {
    if (received.isError) {
      receivedBody = <ErrorBlock error={received.error} onRetry={() => void received.refetch()} />;
    } else if (!received.data) {
      receivedBody = <CountRow label="A manifestar"><Loading /></CountRow>;
    } else {
      const due = received.data.dueIn7Days;
      receivedBody = (
        <div className="space-y-0.5">
          <CountRow label="A manifestar" to={fiscalReceivedPath("a_manifestar")} toLabel="Ver as notas a manifestar"><Count value={received.data.toManifest} /></CountRow>
          {due > 0 ? <p className="text-right text-xs text-muted-foreground">{due === 1 ? "1 vence em 7 dias" : `${countText(due)} vencem em 7 dias`}</p> : null}
        </div>
      );
    }
  }

  return (
    <article aria-labelledby={titleId} aria-busy={notes.isPending} className="flex h-full min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm">
      <h3 id={titleId} className="text-sm font-medium text-muted-foreground">{FISCAL_NOTES_CARD.title} <span className="whitespace-nowrap">· agora</span></h3>
      {seal ? <p className="inline-flex w-fit items-center rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs font-medium text-foreground">{seal}</p> : null}
      <div className="flex flex-1 flex-col gap-2">
        {notesBody}
        {receivedBody}
      </div>
      <p className="text-xs text-muted-foreground">De onde veio: {FISCAL_NOTES_CARD.source}</p>
      <Link to={FISCAL_NOTES_CARD.href} className={`${LINK_CLASS} mt-auto`} aria-label={`Abrir ${FISCAL_NOTES_CARD.title}`}>
        Abrir <ArrowRight className="h-4 w-4" aria-hidden="true" />
      </Link>
    </article>
  );
}
