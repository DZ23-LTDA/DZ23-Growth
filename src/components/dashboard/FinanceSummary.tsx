import { useMemo } from "react";
import { Link } from "react-router";
import { CircleDollarSign, ArrowRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/EmptyState";
import { useFinance } from "@/services/hooks";

type FinanceRecord = Record<string, unknown> & { id: string };

function fmtBRL(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

function asNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function statusOf(record: FinanceRecord): string {
  return typeof record.status === "string" ? record.status.toLowerCase() : "";
}

function amountOf(record: FinanceRecord): number {
  return asNumber(record.amount) || asNumber(record.value) || asNumber(record.total);
}

export function FinanceSummary() {
  const { data } = useFinance();
  const invoices = useMemo(() => (data ?? []) as unknown as FinanceRecord[], [data]);

  const totals = useMemo(() => {
    const paid = invoices
      .filter((i) => ["paga", "paid", "recebida", "received"].includes(statusOf(i)))
      .reduce((a, i) => a + amountOf(i), 0);
    const open = invoices
      .filter((i) => ["aberta", "open", "pending"].includes(statusOf(i)))
      .reduce((a, i) => a + amountOf(i), 0);
    const overdue = invoices
      .filter((i) => ["vencida", "overdue"].includes(statusOf(i)))
      .reduce((a, i) => a + amountOf(i), 0);
    return { paid, open, overdue };
  }, [invoices]);

  return (
    <Card className="sofia-surface rounded-lg">
      <CardHeader className="flex flex-row items-center justify-between pb-3">
        <CardTitle className="flex items-center gap-2 text-base">
          <CircleDollarSign className="h-4 w-4 text-primary" /> Resumo financeiro
        </CardTitle>
        <Button asChild variant="ghost" size="sm">
          <Link to="/dashboard/financeiro">
            Ver financeiro <ArrowRight className="h-3 w-3" />
          </Link>
        </Button>
      </CardHeader>
      <CardContent>
        {invoices.length === 0 ? (
          <EmptyState title="Sem faturas" description="Emita a primeira fatura no módulo financeiro." />
        ) : (
          <div className="grid grid-cols-3 gap-3">
            {[
              { label: "Recebido", value: totals.paid, tone: "text-emerald-600" },
              { label: "Em aberto", value: totals.open, tone: "text-foreground" },
              { label: "Vencido", value: totals.overdue, tone: "text-destructive" },
            ].map((t) => (
              <div key={t.label} className="rounded-md border border-border bg-secondary/40 p-3">
                <p className="text-xs text-muted-foreground">{t.label}</p>
                <p className={`mt-1 text-lg font-semibold ${t.tone}`}>{fmtBRL(t.value)}</p>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
