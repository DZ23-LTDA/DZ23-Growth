import { useMemo } from "react";
import { Link } from "react-router";
import { CircleDollarSign, ArrowRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/common/EmptyState";
import { useFinance } from "@/services/hooks";
import { centsToReais, summarizeInvoices } from "@/features/finance/invoice-summary";
import { InvoiceTruncatedNotice } from "@/features/finance/InvoiceTruncatedNotice";

function fmtBRL(v: number) {
  return v.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
}

/**
 * F3-FIX12: só contas a RECEBER (as a pagar não são "recebido" nem "em aberto" do cliente), somadas em centavos
 * inteiros; em aberto e vencido pelo que falta pagar. Sem período aqui: "Recebido" é tudo o que já foi pago.
 */
export function FinanceSummary() {
  const { data, truncated } = useFinance();
  const invoices = useMemo(() => data ?? [], [data]);

  const totals = useMemo(() => {
    const summary = summarizeInvoices(invoices, { days: null });
    return {
      paid: centsToReais(summary.paidRevenueCents),
      open: centsToReais(summary.openReceivableCents - summary.overdueReceivableCents),
      overdue: centsToReais(summary.overdueReceivableCents),
    };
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
      <CardContent className="space-y-3">
        <InvoiceTruncatedNotice truncated={truncated} />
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
