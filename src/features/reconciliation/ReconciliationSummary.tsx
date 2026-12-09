import { CheckCircle2, Scale } from "lucide-react";

import { MetricValue, type MetricStatus } from "@/components/ds/MetricValue";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

import { isUnavailable } from "./api";
import { explainDifference } from "./explain";
import { formatCents, formatDateBr } from "./format";
import { useReconciliationSummary } from "./hooks";

function Metric({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1 rounded-lg border border-border bg-card p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

export interface ReconciliationSummaryProps {
  bankAccountId: string;
}

/** "Saldo no banco × saldo no DZ23 × diferença", com o porquê da diferença. */
export function ReconciliationSummary({ bankAccountId }: ReconciliationSummaryProps) {
  const query = useReconciliationSummary(bankAccountId);
  const summary = query.data;

  if (query.isPending) {
    return (
      <div className="grid gap-3 sm:grid-cols-3" aria-busy="true" aria-label="Carregando o resumo da conta">
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
        <Skeleton className="h-24" />
      </div>
    );
  }

  const retry = { label: "Tentar de novo", onClick: () => void query.refetch() };
  const failed: MetricStatus = summary ? "desatualizado" : "indisponivel";
  const status: MetricStatus = query.isError ? failed : "ok";
  const explanation = summary ? explainDifference(summary) : null;
  const unavailable = query.isError && isUnavailable(query.error);

  return (
    <section aria-label="Resumo da conciliação" className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Metric label="Saldo no banco">
          {summary && summary.statementBalanceCents === null ? (
            <p className="text-sm text-muted-foreground">O extrato importado não trouxe saldo. Importe um extrato com saldo (OFX) para comparar.</p>
          ) : (
            <MetricValue
              status={status}
              {...(summary?.statementBalanceCents != null ? { value: summary.statementBalanceCents / 100 } : {})}
              format="brl"
              source="Saldo informado pelo banco no último extrato importado"
              action={retry}
            />
          )}
          {summary?.statementBalanceOn ? <p className="text-xs text-muted-foreground">em {formatDateBr(summary.statementBalanceOn)}</p> : null}
        </Metric>
        <Metric label="Saldo no DZ23">
          <MetricValue
            status={status}
            {...(summary ? { value: summary.ledgerBalanceCents / 100 } : {})}
            format="brl"
            source="Saldo inicial da conta + tudo que foi pago e recebido nela"
            action={retry}
          />
          {summary ? <p className="text-xs text-muted-foreground">na mesma data: {formatDateBr(summary.ledgerBalanceOn)}</p> : null}
        </Metric>
        <Metric label="Diferença">
          {summary && summary.differenceCents === null ? (
            <p className="text-sm text-muted-foreground">Sem saldo no extrato, não há o que comparar.</p>
          ) : (
            <MetricValue
              status={status}
              {...(summary?.differenceCents != null ? { value: summary.differenceCents / 100 } : {})}
              format="brl"
              source="Saldo do banco menos saldo do DZ23"
              action={retry}
            />
          )}
        </Metric>
      </div>
      {unavailable ? <p className="text-sm text-muted-foreground">O resumo está indisponível no momento. Os valores voltam quando o servidor responder.</p> : null}
      {explanation ? (
        <p
          className={cn(
            "flex items-start gap-2 rounded-md border px-3 py-2 text-sm",
            explanation.tone === "ok" && "border-success/30 bg-success/10 text-foreground",
            explanation.tone === "pendencias" && "border-border bg-muted/40 text-foreground",
            explanation.tone === "atencao" && "border-warning/40 bg-warning/10 text-foreground",
          )}
        >
          {explanation.tone === "ok" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" /> : <Scale className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
          <span>{explanation.text}</span>
        </p>
      ) : null}
    </section>
  );
}
