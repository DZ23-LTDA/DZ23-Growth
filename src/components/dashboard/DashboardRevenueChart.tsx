import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { TrendingUp } from "lucide-react";

import { EmptyState } from "@/components/common/EmptyState";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

interface RevenuePoint {
  period: string;
  /** `null` = o perfil não vê esse lado. */
  revenue: number | null;
  expenses: number | null;
}

export function DashboardRevenueChart({ data, loading }: { data: RevenuePoint[]; loading: boolean }) {
  const seesRevenue = data.some((point) => point.revenue !== null);
  const seesExpenses = data.some((point) => point.expenses !== null);
  const parts = [
    ...(seesRevenue ? [`recebido de ${formatMoney(data.reduce((sum, point) => sum + (point.revenue ?? 0), 0))}`] : []),
    ...(seesExpenses ? [`despesas de ${formatMoney(data.reduce((sum, point) => sum + (point.expenses ?? 0), 0))}`] : []),
  ];
  const description = parts.length ? `Total: ${parts.join(" e ")}.` : "Sem movimentações financeiras autorizadas no período.";
  const subject = [...(seesRevenue ? ["do recebido"] : []), ...(seesExpenses ? ["das despesas"] : [])].join(" e ");
  return (
    <Card className="rounded-xl">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base"><TrendingUp className="h-4 w-4 text-primary" /> Recebido e fluxo financeiro</CardTitle>
      </CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-72 w-full rounded-lg" /> : data.length === 0 ? (
          <EmptyState title="Sem movimentações no período" description={description} />
        ) : (
          <>
            <p id="revenue-chart-description" className="mb-3 text-sm text-muted-foreground">{description}</p>
            <div className="h-72 min-w-0 overflow-hidden" role="img" aria-label={`Gráfico mensal ${subject}`} aria-describedby="revenue-chart-description">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={data} margin={{ left: 0, right: 12, top: 12, bottom: 0 }}>
                  <CartesianGrid stroke="var(--color-border)" vertical={false} />
                  <XAxis dataKey="period" tickLine={false} axisLine={false} stroke="var(--color-muted-foreground)" />
                  <YAxis tickLine={false} axisLine={false} stroke="var(--color-muted-foreground)" tickFormatter={formatCompactMoney} />
                  <Tooltip formatter={(value) => formatMoney(Number(value))} />
                  {seesRevenue ? <Area type="monotone" dataKey="revenue" name="Recebido" stroke="var(--color-primary)" fill="var(--color-primary)" fillOpacity={0.2} strokeWidth={3} /> : null}
                  {seesExpenses ? <Area type="monotone" dataKey="expenses" name="Despesas" stroke="var(--color-accent)" fill="var(--color-accent)" fillOpacity={0.15} strokeWidth={2} /> : null}
                </AreaChart>
              </ResponsiveContainer>
            </div>
            {/* A table cannot shrink below its min-content width, so sr-only on the table
                itself still widens the page. The wrapper keeps it out of the layout. */}
            <div className="sr-only">
              <table>
                <caption>{`Valores mensais do gráfico ${subject}`}</caption>
                <thead><tr><th scope="col">Mês</th>{seesRevenue ? <th scope="col">Recebido</th> : null}{seesExpenses ? <th scope="col">Despesas</th> : null}</tr></thead>
                <tbody>
                  {data.map((point) => (
                    <tr key={point.period}><th scope="row">{point.period}</th>{point.revenue === null ? null : <td>{formatMoney(point.revenue)}</td>}{point.expenses === null ? null : <td>{formatMoney(point.expenses)}</td>}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

function formatMoney(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatCompactMoney(value: number): string {
  return value.toLocaleString("pt-BR", { style: "currency", currency: "BRL", notation: "compact", maximumFractionDigits: 1 });
}
