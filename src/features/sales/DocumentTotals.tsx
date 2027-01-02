import { totalDifferenceLabel } from "../../../backend/shared/src/price-tax";
import type { SalesTotals } from "../../../backend/shared/src/sales";

import { brl } from "./sales-form.schema";

export interface DocumentTotalsProps {
  totals: SalesTotals;
  /** Venda recorrente: o total é o valor de cada cobrança (sem frete nem outros). */
  recurring?: boolean;
  /** R27-D1: preço cadastrado sem os impostos, e o servidor ainda não os calculou. */
  beforeTaxes?: boolean;
}

/**
 * F2-G3 — resumo dos valores, ao centavo e com as mesmas contas do servidor: itens − desconto +
 * frete + outros = total. Na venda recorrente, o valor de cada cobrança. R27-D1: o destaque diz o que o cliente paga; enquanto os
 * impostos por fora não entraram na conta, o rótulo diz que o valor está sem eles.
 */
export function DocumentTotals({ totals, recurring = false, beforeTaxes = false }: DocumentTotalsProps) {
  const rows: Array<[string, string]> = [
    ["Itens", brl(totals.itemsCents)],
    ["Desconto", totals.discountCents > 0 ? `− ${brl(totals.discountCents)}` : brl(0)],
  ];
  if (!recurring) {
    rows.push(["Frete", brl(totals.freightCents)], ["Outros", brl(totals.otherCostsCents)]);
  }
  if ((totals.taxesOnTopCents ?? 0) !== 0) rows.push([totalDifferenceLabel(totals.taxesOnTopCents!), brl(totals.taxesOnTopCents!)]);
  return (
    <section aria-label="Totais" className="rounded-lg border border-border bg-muted/30 p-4">
      <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1.5 text-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="text-right tabular-nums">{value}</dd>
          </div>
        ))}
        <div className="contents">
          <dt className="border-t border-border pt-2 font-semibold">{recurring ? (beforeTaxes ? "Valor de cada cobrança, sem os impostos por fora" : "Cliente paga em cada cobrança") : beforeTaxes ? "Total sem os impostos por fora" : "Cliente paga"}</dt>
          <dd data-testid="total-documento" className="border-t border-border pt-2 text-right text-lg font-semibold tabular-nums">
            {brl(totals.totalCents)}
          </dd>
        </div>
      </dl>
      {beforeTaxes ? <p className="mt-2 text-xs text-muted-foreground">Os impostos entram antes de você confirmar.</p> : null}
    </section>
  );
}
