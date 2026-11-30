import { Link } from "react-router";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/EmptyState";
import { useDeals } from "@/services/hooks";
import { ArrowRight, Target } from "lucide-react";

type DealRecord = Record<string, unknown> & { id: string };

function fmtBRL(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function asString(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "";
}

function stageOf(deal: DealRecord): string {
  return (
    asString(deal.stage) ||
    asString(deal.columnTitle) ||
    asString(deal.status) ||
    "Sem etapa"
  );
}

export function PipelineSummary() {
  const { data } = useDeals();
  const deals = (data ?? []).map((deal) => deal as unknown as DealRecord);
  const groups = deals.reduce<Record<string, { count: number; value: number }>>((acc, deal) => {
    const stage = stageOf(deal);
    acc[stage] ??= { count: 0, value: 0 };
    acc[stage].count += 1;
    acc[stage].value += asNumber(deal.value) || asNumber(deal.amount) || asNumber(deal.total);
    return acc;
  }, {});
  const rows = Object.entries(groups).map(([title, stats]) => ({ title, ...stats }));

  return (
    <Card className="sofia-surface rounded-lg">
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <Target className="h-4 w-4 text-primary" /> Resumo do funil
        </CardTitle>
        <Button asChild variant="ghost" size="sm">
          <Link to="/dashboard/vendas">
            Abrir CRM <ArrowRight className="h-3 w-3" />
          </Link>
        </Button>
      </CardHeader>
      <CardContent>
        {deals.length === 0 ? (
          <EmptyState title="Sem oportunidades" description="Crie a primeira oportunidade no CRM." />
        ) : (
          <ul className="space-y-2">
            {rows.map((row) => (
              <li
                key={row.title}
                className="flex items-center justify-between rounded-md border border-border bg-secondary/40 px-3 py-2 text-sm"
              >
                <div className="min-w-0">
                  <p className="truncate font-medium">{row.title}</p>
                  <p className="text-xs text-muted-foreground">{row.count} deal(s)</p>
                </div>
                <span className="text-sm font-semibold">{fmtBRL(row.value)}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
