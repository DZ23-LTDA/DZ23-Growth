import { BusinessDayNotice } from "@/components/ds/BusinessDayNotice";
import { useBusinessDay } from "@/hooks/useBusinessDay";
import { useId, type ReactNode } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router";

import type { BranchProfileKey } from "@/app/modules/branch-profiles";
import { CURRENT_PHASE, type Phase } from "@/app/modules/types";
import { useAccess } from "@/features/access/useAccess";

import { HomeCountRow } from "./HomeCountRow";
import {
  useBelowMinimum,
  useEnterableNotes,
  useExpiringLots,
  usePosOverview,
  usePurchaseCounters,
  useServiceOrderCounts,
  useServiceOrdersToday,
} from "./operations-hooks";
import { OPERATIONS_CARDS, visibleOperationsCards, type OperationsCardDefinition, type OperationsCardId } from "./operationsCardRules";

const LINK_CLASS = "inline-flex min-h-11 items-center gap-1 text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

function CardShell({ card, children }: { card: OperationsCardDefinition; children: ReactNode }) {
  const titleId = useId();
  return (
    <article aria-labelledby={titleId} className="flex h-full min-w-0 flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm">
      <h3 id={titleId} className="text-sm font-medium text-muted-foreground">{card.title} <span className="whitespace-nowrap">· agora</span></h3>
      <div className="flex flex-1 flex-col gap-2">{children}</div>
      <p className="text-xs text-muted-foreground">De onde veio: {card.source}</p>
      <Link to={card.href} className={`${LINK_CLASS} mt-auto`} aria-label={`Abrir ${card.title}`}>
        Abrir <ArrowRight className="h-4 w-4" aria-hidden="true" />
      </Link>
    </article>
  );
}

/** Estoque: produtos abaixo do mínimo e lotes vencendo (números dos indicadores e dos alertas de validade do servidor). */
function StockCard() {
  const below = useBelowMinimum(true);
  const expiring = useExpiringLots(true);
  return (
    <CardShell card={OPERATIONS_CARDS.estoque}>
      <HomeCountRow label="Abaixo do mínimo" query={below} value={below.data ?? null} to="/dashboard/estoque?aba=indicadores" toLabel="Ver os produtos abaixo do mínimo" alert />
      <HomeCountRow label="Lotes vencendo" query={expiring} value={expiring.data?.count ?? null} to="/dashboard/estoque?aba=lotes" toLabel="Ver os lotes vencendo" alert />
    </CardShell>
  );
}

/** Compras: pedidos a aprovar, a receber e recebidos em parte (contadores do servidor) e notas esperando entrada. */
function PurchasesCard() {
  const { can } = useAccess();
  const showsNotes = can("fiscal_received", "view");
  const counters = usePurchaseCounters(true);
  const notes = useEnterableNotes(showsNotes);
  return (
    <CardShell card={OPERATIONS_CARDS.compras}>
      <HomeCountRow label="A aprovar" query={counters} value={counters.data?.aguardando_aprovacao ?? null} to="/dashboard/compras?aba=pedidos" toLabel="Ver os pedidos a aprovar" alert />
      <HomeCountRow label="Aprovados, a receber" query={counters} value={counters.data?.aprovado ?? null} to="/dashboard/compras?aba=recebimentos" toLabel="Ver os pedidos aprovados, a receber" />
      <HomeCountRow label="Recebidos em parte" query={counters} value={counters.data?.parcialmente_recebido ?? null} to="/dashboard/compras?aba=recebimentos" toLabel="Ver os pedidos recebidos em parte" />
      {showsNotes ? (
        <HomeCountRow label="Notas para dar entrada" query={notes} value={notes.data ?? null} to="/dashboard/compras?aba=notas" toLabel="Ver as notas para dar entrada" />
      ) : null}
    </CardShell>
  );
}

/** Caixa: turnos abertos, os abertos há mais de 14 h e as vendas offline com pendência (visão do servidor). */
function PosCard() {
  const overview = usePosOverview(true);
  const data = overview.data;
  const oldest = data?.openShifts.longOpen.items[0];
  return (
    <CardShell card={OPERATIONS_CARDS.caixa}>
      <HomeCountRow label="Turnos abertos" query={overview} value={data?.openShifts.count ?? null} to="/dashboard/caixa" toLabel="Ver os turnos abertos" />
      <HomeCountRow
        label={`Abertos há mais de ${data?.openShifts.longOpen.thresholdHours ?? 14} h`}
        query={overview}
        value={data?.openShifts.longOpen.count ?? null}
        to="/dashboard/caixa"
        toLabel={`Ver os turnos abertos há mais de ${data?.openShifts.longOpen.thresholdHours ?? 14} h`}
        alert
        note={oldest ? `O mais antigo: ${oldest.terminalName ?? "Caixa"}, de ${oldest.operator}, aberto há ${oldest.hoursOpen} h` : null}
      />
      <HomeCountRow label="Vendas offline pendentes" query={overview} value={data?.offlinePending.count ?? null} to="/dashboard/caixa" toLabel="Ver as vendas offline pendentes" alert />
    </CardShell>
  );
}

/** Ordens de serviço: abertas hoje e aguardando o aceite do cliente (números do servidor). */
function ServiceOrdersCard() {
  const today = useServiceOrdersToday(true);
  const businessDay = useBusinessDay();
  const counts = useServiceOrderCounts(true);
  return (
    <CardShell card={OPERATIONS_CARDS.ordens_servico}>
      {businessDay.state === "error" ? <BusinessDayNotice day={businessDay} /> : null}
      <HomeCountRow label="Abertas hoje" query={today} value={today.data ?? null} to="/dashboard/ordens-de-servico" toLabel="Ver as ordens de serviço abertas hoje" />
      <HomeCountRow label="Aguardando aceite" query={counts} value={counts.data?.aguardando_aceite ?? null} to="/dashboard/ordens-de-servico" toLabel="Ver as ordens aguardando aceite" alert />
    </CardShell>
  );
}

const CARDS: Readonly<Record<OperationsCardId, () => ReactNode>> = {
  estoque: () => <StockCard />,
  compras: () => <PurchasesCard />,
  caixa: () => <PosCard />,
  ordens_servico: () => <ServiceOrdersCard />,
};

export interface OperationsCardsProps {
  /** Ramo da empresa (decide quais cartões existem). */
  branch: BranchProfileKey;
  /** Fase atual; só os testes mudam (os cartões nascem na F5). */
  phase?: Phase;
}

/**
 * F5-H3 — cartões do Início da F5: Estoque, Compras, Caixa e Ordens de serviço. Cada um só para o ramo que usa a tela e para quem pode
 * ver a tela; antes da F5 não aparece nem pede nada. Cada linha carrega e falha sozinha e a falha nunca vira zero.
 */
export function OperationsCards({ branch, phase = CURRENT_PHASE }: OperationsCardsProps) {
  const { can } = useAccess();
  const cards = visibleOperationsCards(branch, (resource) => can(resource, "view"), phase);
  if (cards.length === 0) return null;
  return (
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      {cards.map((card) => <div key={card.id} className="min-w-0">{CARDS[card.id]()}</div>)}
    </div>
  );
}
