import { Checkbox } from "@/components/ui/checkbox";

import type { XmlReformPreview } from "./api";
import { formatCents } from "./format";

export interface ReformPanelProps {
  reform: XmlReformPreview;
  reviewed: ReadonlySet<string>;
  onReview: (id: string, reviewed: boolean) => void;
}

/**
 * FIX-CUSTO-2027 — nota de 2027 em diante: CBS, IBS e Imposto Seletivo cobrados por fora. O servidor diz o que somou ao custo, o crédito
 * que ficou "a confirmar" e o valor que o fornecedor cobra; aqui só se mostra. O que o servidor não pode afirmar vira um ponto que a
 * pessoa marca como conferido (sem isso o servidor recusa a entrada).
 */
export function ReformPanel({ reform, reviewed, onReview }: ReformPanelProps) {
  const pending = new Set(reform.pendingReviewIds);
  const { totals, amountDue } = reform;
  return (
    <section aria-label="CBS, IBS e Imposto Seletivo da nota" className="space-y-3 rounded-md border border-border p-3 text-sm">
      <h4 className="font-semibold">CBS, IBS e Imposto Seletivo</h4>
      <p>{reform.message}</p>
      {totals ? (
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
          <dt>CBS da nota</dt><dd className="text-right tabular-nums">{formatCents(totals.cbsCents)}</dd>
          <dt>IBS da nota</dt><dd className="text-right tabular-nums">{formatCents(totals.ibsCents)}</dd>
          {totals.monophasicCents > 0 ? <><dt>CBS e IBS monofásicos</dt><dd className="text-right tabular-nums">{formatCents(totals.monophasicCents)}</dd></> : null}
          {totals.selectiveCents > 0 ? <><dt>Imposto Seletivo</dt><dd className="text-right tabular-nums">{formatCents(totals.selectiveCents)}</dd></> : null}
          <dt>Somado ao custo</dt><dd className="text-right tabular-nums">{formatCents(totals.addedToCostCents)}</dd>
          <dt>Crédito a confirmar (ainda não disponível)</dt><dd className="text-right tabular-nums">{formatCents(totals.creditToConfirmCents)}</dd>
        </dl>
      ) : null}
      {amountDue ? <p className="font-medium">{`Valor a pagar ao fornecedor: ${formatCents(amountDue.cents)}${amountDue.source === "calculado" ? " (calculado: confira)" : ""}`}</p> : null}
      {reform.reviews.length > 0 ? (
        <ul aria-label="Pontos de imposto para conferir" className="space-y-2">
          {reform.reviews.map((review) => {
            const checkboxId = `conferencia-${review.id}`;
            return (
              <li key={review.id} className="rounded-md border border-warning/50 bg-warning/10 p-3">
                <p>{review.xmlItem === null ? review.message : `Item ${review.xmlItem}: ${review.message}`}</p>
                {review.expectedCents !== undefined && review.foundCents !== undefined ? (
                  <p className="text-muted-foreground">{`Na nota ${formatCents(review.expectedCents)} · somando ${formatCents(review.foundCents)}`}</p>
                ) : null}
                {pending.has(review.id) ? (
                  <div className="mt-2 flex items-center gap-2">
                    <Checkbox id={checkboxId} checked={reviewed.has(review.id)} onCheckedChange={(checked) => onReview(review.id, checked === true)} />
                    <label htmlFor={checkboxId}>{review.xmlItem === null ? "Conferi este ponto" : `Conferi este ponto do item ${review.xmlItem}`}</label>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
