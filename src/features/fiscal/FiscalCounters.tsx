import type { FiscalCounters as Counters, FiscalStatusGroup } from "./api";
import { EnvironmentTotalsNote } from "./EnvironmentTotalsNote";
import { brl, countText } from "./format";

export interface FiscalCountersProps {
  counters: Counters;
  /** Notas que batem com todos os filtros, inclusive o estado (o servidor conta). */
  total: number;
  /** Há filtro de estado: o total do servidor só tem as notas daquele estado, então o do período soma os quatro grupos. */
  statusFiltered: boolean;
}

/**
 * Totalizadores do período: Pendentes, Autorizadas, Canceladas, Rejeitadas e Total — valor e quantidade. Os números e os
 * valores vêm do servidor, que conta e soma com os mesmos filtros da lista (período, tipo, estabelecimento, cliente e busca)
 * e só as notas que o perfil vê. A tela só mostra; nunca recalcula a partir das linhas da página. Sem o valor do servidor,
 * mostra só a quantidade. FIX-CODEX-O6 (D2): os contadores são de UM ambiente só; a tela diz qual e avisa os que ficaram
 * fora — e então o total do período é o do ambiente (soma dos quatro grupos), não o da lista inteira.
 */
export function FiscalCounters({ counters, total, statusFiltered }: FiscalCountersProps) {
  const othersLeftOut = (counters.otherEnvironments ?? []).length > 0;
  const periodTotal = statusFiltered || othersLeftOut ? counters.pendentes + counters.autorizadas + counters.canceladas + counters.rejeitadas : total;
  const amounts = counters.amountsCents;
  const cards: Array<{ label: string; value: number; group: FiscalStatusGroup | "total"; tone: string }> = [
    { label: "Pendentes", value: counters.pendentes, group: "pendentes", tone: "text-warning" },
    { label: "Autorizadas", value: counters.autorizadas, group: "autorizadas", tone: "text-success" },
    { label: "Canceladas", value: counters.canceladas, group: "canceladas", tone: "text-foreground" },
    { label: "Rejeitadas", value: counters.rejeitadas, group: "rejeitadas", tone: "text-danger" },
    { label: "Total do período", value: periodTotal, group: "total", tone: "text-foreground" },
  ];
  return (
    <div role="group" aria-label="Totais do período" className="space-y-3 rounded-lg border border-border p-3">
      <EnvironmentTotalsNote environment={counters.environment} others={counters.otherEnvironments} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {cards.map((card) => (
          <dl key={card.label} className="min-w-0 space-y-1">
            <dt className="text-sm text-muted-foreground">{card.label}</dt>
            {amounts ? <dd className={`break-words text-lg font-semibold tabular-nums ${card.tone}`}>{brl(amounts[card.group])}</dd> : null}
            <dd className={amounts ? "text-sm tabular-nums text-muted-foreground" : `text-xl font-semibold tabular-nums ${card.tone}`}>
              {countText(card.value)}
              <span className="ml-1 text-xs font-normal text-muted-foreground">{card.value === 1 ? "nota" : "notas"}</span>
            </dd>
          </dl>
        ))}
      </div>
    </div>
  );
}
