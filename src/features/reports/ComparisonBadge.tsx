import { ArrowDownRight, ArrowRight, ArrowUpRight, Minus } from "lucide-react";

import { cn } from "@/lib/utils";

import { formatBp } from "./format";

export interface ComparisonBadgeProps {
  /** Variação em pontos-base sobre o período anterior, como o servidor calculou; `null` = sem base (o anterior era zero). */
  percentBp: number | null;
  /** Diferença já escrita ("+R$ 220,00"); a tela só repassa o texto formatado. */
  deltaText?: string | undefined;
}

/** Selo de variação do total: "+20,00 %" (subiu), "-12,50 %" (caiu), "0,00 %" (igual) ou "sem base". Só mostra o que o servidor mandou. */
export function ComparisonBadge({ percentBp, deltaText }: ComparisonBadgeProps) {
  const text = formatBp(percentBp, { signed: true });
  const direction = percentBp === null ? "sem-base" : percentBp > 0 ? "subiu" : percentBp < 0 ? "caiu" : "igual";
  const Icon = direction === "subiu" ? ArrowUpRight : direction === "caiu" ? ArrowDownRight : direction === "igual" ? ArrowRight : Minus;
  const label = {
    subiu: `Subiu ${text} em relação ao período comparado`,
    caiu: `Caiu ${text.replace("-", "")} em relação ao período comparado`,
    igual: "Igual ao período comparado",
    "sem-base": "Sem base de comparação: o período comparado era zero",
  }[direction];
  return (
    <span
      data-testid="comparison-badge"
      role="img"
      aria-label={label}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums",
        direction === "subiu" && "border-success/40 text-success",
        direction === "caiu" && "border-danger/40 text-danger",
        (direction === "igual" || direction === "sem-base") && "border-border text-muted-foreground",
      )}
    >
      <Icon aria-hidden="true" className="h-3 w-3" />
      <span aria-hidden="true">{text}</span>
      {deltaText ? <span aria-hidden="true" className="font-normal">{deltaText}</span> : null}
    </span>
  );
}
