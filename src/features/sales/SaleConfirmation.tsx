import { Button } from "@/components/ui/button";

import { totalDifferenceLabel } from "../../../backend/shared/src/price-tax";

import type { SaleApproval, SaleToConfirm } from "./api";
import { brl } from "./sales-form.schema";

/** R27: antes de confirmar, a pessoa vê o preço, o que muda nele e o total (e por que a nota não sai, quando não sai). */
export function SaleConfirmation({ sale, busy = false, onConfirm }: { sale: SaleToConfirm; busy?: boolean; onConfirm: (approval: SaleApproval) => void }) {
  const difference: Array<[string, number]> = sale.taxesOnTopCents === 0 ? [] : [[totalDifferenceLabel(sale.taxesOnTopCents), sale.taxesOnTopCents]];
  const rows: Array<[string, number]> = [["Preço combinado", sale.agreedCents], ...difference, ["Total a cobrar", sale.totalCents]];
  return (
    <div className="space-y-2 text-foreground">
      <dl className="grid max-w-xs grid-cols-[1fr_auto] gap-x-4 gap-y-1 tabular-nums">
        {rows.map(([label, cents]) => (
          <div key={label} className="contents">
            <dt>{label}</dt>
            <dd className="text-right">{brl(cents)}</dd>
          </div>
        ))}
      </dl>
      {sale.reasons.map((reason) => <p key={`${reason.code}-${reason.model ?? "venda"}`}>{reason.message} {reason.nextStep}</p>)}
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => onConfirm(sale.approval)}>
        {`Confirmar por ${brl(sale.totalCents)}${sale.approval.acknowledgeFiscalBlock ? " sem emitir a nota" : ""}`}
      </Button>
    </div>
  );
}
