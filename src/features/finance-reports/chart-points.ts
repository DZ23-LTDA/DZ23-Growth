import type { CashFlowRow, CashGranularity } from "./api";
import { periodLabel, periodTick } from "./format";

export interface ChartPoint {
  period: string;
  label: string;
  tick: string;
  realizedIn: number;
  plannedIn: number;
  /** Saídas ficam abaixo do zero. */
  realizedOut: number;
  plannedOut: number;
  closingRealized: number;
  closingProjected: number;
}

/** Os pontos do gráfico são os centavos das linhas da tabela, sem conta nenhuma no meio. */
export function buildChartPoints(rows: readonly CashFlowRow[], granularity: CashGranularity): ChartPoint[] {
  return rows.map((row) => ({
    period: row.period,
    label: periodLabel(row.period, granularity),
    tick: periodTick(row.period, granularity),
    realizedIn: row.realizedInCents,
    plannedIn: row.plannedInCents,
    realizedOut: -row.realizedOutCents,
    plannedOut: -row.plannedOutCents,
    closingRealized: row.closingRealizedCents,
    closingProjected: row.closingProjectedCents,
  }));
}
