import { CircleHelp, Link2, Sparkles } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import type { ReconciliationLine, Suggestion } from "./api";
import { CONFIDENCE_LABEL, confidenceLevel, formatCents, formatDateBr } from "./format";
import { describeSuggestion, type SuggestionDescription, type SuggestionLookups } from "./explain";

export interface SuggestionCardProps {
  line: ReconciliationLine;
  suggestion: Suggestion;
  lookups: SuggestionLookups;
  /** Texto do botão principal. Padrão: "Confirmar". */
  confirmLabel?: string;
  busy?: boolean;
  /** Sem `reconciliation.create` não há botão (a sugestão continua visível). */
  canConfirm: boolean;
  onConfirm: () => void;
  children?: ReactNode;
}

const LEVEL_STYLE = {
  quase_certo: "border-success/40 bg-success/10 text-success",
  provavel: "border-primary/40 bg-primary/10 text-primary",
  confira: "border-warning/40 bg-warning/10 text-warning",
} as const;

function Breakdown({ items, totalCents }: { items: SuggestionDescription["breakdown"]; totalCents: number }) {
  return (
    <ul className="space-y-2 text-sm" aria-label="Conta da baixa">
      {items.map(({ key, label, installment }) => (
        <li key={key} className="rounded-md bg-muted/40 p-2">
          <p className="break-words font-medium text-foreground">{label}</p>
          <dl className="mt-1 grid grid-cols-[1fr_auto] gap-x-3 text-muted-foreground">
            <dt>Parcela</dt>
            <dd className="text-right tabular-nums">{formatCents(installment.principalCents)}</dd>
            {installment.fineCents > 0 ? (<><dt>Multa</dt><dd className="text-right tabular-nums">{formatCents(installment.fineCents)}</dd></>) : null}
            {installment.interestCents > 0 ? (<><dt>Juros</dt><dd className="text-right tabular-nums">{formatCents(installment.interestCents)}</dd></>) : null}
            {installment.discountCents > 0 ? (<><dt>Desconto</dt><dd className="text-right tabular-nums">−{formatCents(installment.discountCents)}</dd></>) : null}
          </dl>
        </li>
      ))}
      <li className="flex items-center justify-between gap-3 font-medium text-foreground">
        <span>Total igual ao do extrato</span>
        <span className="tabular-nums">{formatCents(totalCents)}</span>
      </li>
    </ul>
  );
}

/**
 * Coluna da direita da conciliação: a melhor sugestão, com a confiança em palavras e a explicação (de onde veio, a conta
 * de multa e juros, as frases do motor). O botão principal só existe para quem pode conciliar.
 */
export function SuggestionCard({ line, suggestion, lookups, confirmLabel = "Confirmar", busy = false, canConfirm, onConfirm, children }: SuggestionCardProps) {
  const description = describeSuggestion(suggestion, lookups);
  const level = confidenceLevel(suggestion.confidence);
  const showsBreakdown = description.breakdown.length > 0;
  const Icon = suggestion.kind === "baixa_existente" ? Link2 : Sparkles;

  return (
    <div className="space-y-3" data-suggestion-kind={suggestion.kind}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="flex min-w-0 items-start gap-2 font-medium text-foreground">
          <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="break-words">{description.title}</span>
        </p>
        <span
          className={cn("inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-xs font-medium", LEVEL_STYLE[level])}
          title={`Confiança da sugestão: ${suggestion.confidence}%`}
        >
          {CONFIDENCE_LABEL[level]}
        </span>
      </div>
      {description.detail ? <p className="break-words text-sm text-muted-foreground">{description.detail}</p> : null}
      {showsBreakdown ? <Breakdown items={description.breakdown} totalCents={Math.abs(line.amountCents)} /> : null}
      {showsBreakdown ? <p className="text-xs text-muted-foreground">O cálculo já considera multa e juros pagos antes (não cobra de novo) e a data do extrato, {formatDateBr(line.postedOn)}.</p> : null}
      {description.reasons.length > 0 ? (
        <div className="space-y-1">
          <p className="flex items-center gap-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
            <CircleHelp className="size-3.5" aria-hidden="true" />
            Por que sugerimos
          </p>
          <ul className="list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
            {description.reasons.map((reason) => (<li key={reason}>{reason}</li>))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {canConfirm ? (
          <Button type="button" size="sm" onClick={onConfirm} disabled={busy} aria-busy={busy}>
            {busy ? "Conciliando…" : confirmLabel}
          </Button>
        ) : null}
        {children}
      </div>
    </div>
  );
}
