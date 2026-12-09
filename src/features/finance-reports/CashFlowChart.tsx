import { useId, useRef, type CSSProperties } from "react";
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";

import type { CashFlowRow, CashGranularity } from "./api";
import { buildChartPoints, type ChartPoint } from "./chart-points";
import { formatCents } from "./format";
import { useChartWidth } from "./use-chart-width";

const hatch = (side: "in" | "out"): CSSProperties => ({
  backgroundImage: `repeating-linear-gradient(45deg, var(--viz-${side}) 0 2px, transparent 2px 5px)`,
  border: `1px solid var(--viz-${side})`,
});

/** Amostra de cada item: cheio (realizado), hachurado (previsto), linha contínua (saldo) e tracejada (projetado). */
const LEGEND: ReadonlyArray<{ name: string; swatch: CSSProperties }> = [
  { name: "Entradas realizadas", swatch: { background: "var(--viz-in)" } },
  { name: "Entradas previstas", swatch: hatch("in") },
  { name: "Saídas realizadas", swatch: { background: "var(--viz-out)" } },
  { name: "Saídas previstas", swatch: hatch("out") },
  { name: "Saldo realizado", swatch: { height: 0, borderTop: "2px solid var(--color-foreground)" } },
  { name: "Saldo projetado", swatch: { height: 0, borderTop: "2px dashed var(--color-foreground)" } },
];

const compact = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL", notation: "compact", maximumFractionDigits: 1 });

interface TooltipProps { active?: boolean; payload?: Array<{ payload: ChartPoint }> }

function ChartTooltip({ active, payload }: TooltipProps) {
  const point = active ? payload?.[0]?.payload : undefined;
  if (!point) return null;
  const rows: Array<[string, number]> = [
    ["Entradas realizadas", point.realizedIn], ["Entradas previstas", point.plannedIn],
    ["Saídas realizadas", -point.realizedOut], ["Saídas previstas", -point.plannedOut],
    ["Saldo realizado", point.closingRealized], ["Saldo projetado", point.closingProjected],
  ];
  return (
    <div className="rounded-md border border-border bg-background p-3 text-sm shadow-md">
      <p className="mb-1 font-medium text-foreground">{point.label}</p>
      <dl className="space-y-0.5">
        {rows.map(([name, value]) => (
          <div key={name} className="flex justify-between gap-6">
            <dt className="text-muted-foreground">{name}</dt>
            <dd className="tabular-nums text-foreground">{formatCents(value)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export interface CashFlowChartProps {
  rows: readonly CashFlowRow[];
  granularity: CashGranularity;
  /** Id da tabela com os mesmos números (o gráfico aponta para ela). */
  tableId: string;
}

/**
 * F3-I5 — gráfico do fluxo de caixa: barras de entradas (para cima) e saídas (para baixo), realizado cheio e previsto
 * hachurado, e duas linhas de saldo (realizado contínuo, projetado tracejado) no MESMO eixo em reais. Cor nunca é a única
 * pista: o previsto é hachurado, o projetado é tracejado, e há legenda com os seis nomes. Para leitor de tela é uma imagem com
 * resumo falado que aponta para a tabela equivalente.
 */
export function CashFlowChart({ rows, granularity, tableId }: CashFlowChartProps) {
  const patternId = useId().replace(/:/gu, "");
  const points = buildChartPoints(rows, granularity);
  const first = points[0];
  const last = points[points.length - 1];
  const summary = first && last
    ? `Gráfico do fluxo de caixa de ${first.label} a ${last.label}: saldo realizado no fim ${formatCents(last.closingRealized)}; saldo projetado no fim ${formatCents(last.closingProjected)}. Os valores estão na tabela abaixo.`
    : "Gráfico do fluxo de caixa sem dados.";
  const dots = points.length <= 36;
  const box = useRef<HTMLDivElement | null>(null);
  const width = useChartWidth(box);

  return (
    <div className="space-y-2 [--viz-in:#257de0] [--viz-out:#f47230] dark:[--viz-in:#338ced] dark:[--viz-out:#e76624]">
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-foreground" aria-label="Legenda do gráfico">
        {LEGEND.map((item) => (
          <li key={item.name} className="flex items-center gap-2">
            <span aria-hidden="true" className="inline-block h-3 w-4 shrink-0 rounded-sm" style={item.swatch} />
            {item.name}
          </li>
        ))}
      </ul>
      <div ref={box} role="img" aria-label={summary} aria-describedby={tableId} className="h-72 min-w-0 overflow-hidden">
          <ComposedChart width={width} height={288} data={points} stackOffset="sign" margin={{ left: 0, right: 12, top: 8, bottom: 0 }} accessibilityLayer={false}>
            <defs>
              {(["in", "out"] as const).map((side) => (
                <pattern key={side} id={`${patternId}-${side}`} patternUnits="userSpaceOnUse" width="6" height="6" patternTransform="rotate(45)">
                  <rect width="6" height="6" fill={`var(--viz-${side})`} fillOpacity="0.15" />
                  <line x1="0" y1="0" x2="0" y2="6" stroke={`var(--viz-${side})`} strokeWidth="2" />
                </pattern>
              ))}
            </defs>
            <CartesianGrid stroke="var(--color-border)" vertical={false} />
            <XAxis dataKey="tick" tickLine={false} axisLine={false} stroke="var(--color-muted-foreground)" interval="preserveStartEnd" minTickGap={16} />
            <YAxis tickLine={false} axisLine={false} stroke="var(--color-muted-foreground)" tickFormatter={compact} width={84} />
            <ReferenceLine y={0} stroke="var(--color-muted-foreground)" />
            <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--color-muted)", fillOpacity: 0.4 }} />
            <Bar dataKey="realizedIn" name="Entradas realizadas" stackId="fluxo" fill="var(--viz-in)" stroke="var(--color-background)" isAnimationActive={false} />
            <Bar dataKey="plannedIn" name="Entradas previstas" stackId="fluxo" fill={`url(#${patternId}-in)`} stroke="var(--viz-in)" isAnimationActive={false} />
            <Bar dataKey="realizedOut" name="Saídas realizadas" stackId="fluxo" fill="var(--viz-out)" stroke="var(--color-background)" isAnimationActive={false} />
            <Bar dataKey="plannedOut" name="Saídas previstas" stackId="fluxo" fill={`url(#${patternId}-out)`} stroke="var(--viz-out)" isAnimationActive={false} />
            <Line type="monotone" dataKey="closingRealized" name="Saldo realizado" stroke="var(--color-foreground)" strokeWidth={2} dot={dots ? { r: 4 } : false} isAnimationActive={false} />
            <Line type="monotone" dataKey="closingProjected" name="Saldo projetado" stroke="var(--color-foreground)" strokeWidth={2} strokeDasharray="6 4" dot={false} isAnimationActive={false} />
          </ComposedChart>
      </div>
    </div>
  );
}
