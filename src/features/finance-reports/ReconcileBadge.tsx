import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useId } from "react";

import { formatCents } from "./format";

export interface ReconcileBadgeProps {
  /** `ledgerCheck.differenceCents` do servidor. Diferente de zero NUNCA é escondido. */
  differenceCents: number;
  /** Os dois números que não fecharam (aparece só com diferença). */
  detail?: string;
}

/**
 * F3-I5 — selo de conferência de cada relatório: "Confere com os lançamentos" quando o relatório fecha com o razão;
 * senão "Diferença de R$ X — avise o suporte", em destaque, com os dois números.
 */
export function ReconcileBadge({ differenceCents, detail }: ReconcileBadgeProps) {
  const id = useId();
  if (differenceCents === 0) {
    return (
      <p role="status" aria-labelledby={id} className="inline-flex items-center gap-2 rounded-full border border-border bg-muted/40 px-3 py-1 text-sm text-foreground">
        <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
        <span id={id}>Confere com os lançamentos</span>
      </p>
    );
  }
  return (
    <div role="alert" aria-labelledby={id} className="flex items-start gap-2 rounded-md border border-danger/50 bg-danger/10 px-3 py-2 text-sm text-foreground">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger" aria-hidden="true" />
      <div className="min-w-0">
        <p id={id} className="font-medium">{`Diferença de ${formatCents(Math.abs(differenceCents))} — avise o suporte`}</p>
        {detail ? <p>{detail}</p> : null}
      </div>
    </div>
  );
}
