import { AlertTriangle } from "lucide-react";

import { dueLabel, type SubjectRequest } from "./api";

/**
 * F2-H4 — prazo do pedido em palavras e, quando vence em até 3 dias (ou já venceu), um selo com
 * ícone e texto: o destaque nunca depende só da cor.
 */
export function DueStatus({ request }: { request: Pick<SubjectRequest, "status" | "daysToDue" | "dueSoon"> }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <span className={request.dueSoon ? "font-medium text-foreground" : "text-foreground"}>{dueLabel(request)}</span>
      {request.dueSoon ? (
        <span className="inline-flex items-center gap-1 rounded-full border border-warning/50 bg-warning/10 px-2 py-0.5 text-xs font-medium text-foreground">
          <AlertTriangle className="size-3.5 text-warning" aria-hidden="true" />
          Vence em até 3 dias
        </span>
      ) : null}
    </span>
  );
}
