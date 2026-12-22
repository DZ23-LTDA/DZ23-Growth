import { CloudOff, RefreshCw, TriangleAlert } from "lucide-react";

import { plural } from "./format";

export interface OfflineBadgeProps {
  /** Sem internet (detectado; não há interruptor). */
  offline: boolean;
  /** Vendas na fila deste aparelho ainda não enviadas (da fila real, D6). */
  pending: number;
  /** Vendas com pendência de estoque ou recusadas (aparecem até alguém resolver). */
  problems: number;
}

/**
 * F5-D7 (ADR-0008 §2.9) — selo do cabeçalho: "Sem internet — 3 vendas na fila" (só "Sem internet" com a fila vazia) / "3 vendas esperando internet" e as
 * pendências do caixa. Com internet e sem fila, não aparece.
 */
export function OfflineBadge({ offline, pending, problems }: OfflineBadgeProps) {
  if (!offline && pending === 0 && problems === 0) return null;
  const text = offline
    ? (pending > 0 ? `Sem internet — ${plural(pending, "venda na fila", "vendas na fila")}` : "Sem internet")
    : pending > 0
      ? `${plural(pending, "venda esperando internet", "vendas esperando internet")}`
      : `${plural(problems, "pendência no caixa", "pendências no caixa")}`;
  const Icon = offline ? CloudOff : pending > 0 ? RefreshCw : TriangleAlert;
  return (
    <span role="status" className={`inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium ${offline ? "border-destructive/40 bg-destructive/10 text-destructive" : "border-amber-300 bg-amber-50 text-amber-900"}`}>
      <Icon className="h-3.5 w-3.5" aria-hidden="true" />
      {text}
      {(offline || pending > 0) && problems > 0 ? ` · ${plural(problems, "pendência", "pendências")}` : ""}
    </span>
  );
}
