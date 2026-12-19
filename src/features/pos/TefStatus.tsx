import { Button } from "@/components/ui/button";

import type { CardTransaction } from "./api";
import { isOpenCharge, tefStatusText } from "./tef-status";

/** F5-D7 (D4): o estado da cobrança na maquininha (textos em `tef-status.ts`). */
export interface TefStatusProps {
  transaction: CardTransaction;
  onCheck: () => void;
  checking: boolean;
}

export function TefStatus({ transaction, onCheck, checking }: TefStatusProps) {
  const tone = transaction.status === "aprovada" ? "text-emerald-700" : transaction.status === "negada" ? "text-destructive" : "text-amber-700";
  return (
    <div className="space-y-1 rounded-md border p-2 text-sm">
      <p role="status" className={`font-medium ${tone}`}>{tefStatusText(transaction)}</p>
      {transaction.status === "aprovada" && (transaction.brand || transaction.cardLast4) ? (
        <p className="text-xs text-muted-foreground">
          {[transaction.brand, transaction.cardLast4 ? `final ${transaction.cardLast4}` : null].filter(Boolean).join(" ")}
          {transaction.authorizationCode ? ` · autorização ${transaction.authorizationCode}` : ""}
        </p>
      ) : null}
      {isOpenCharge(transaction) ? (
        <Button type="button" size="sm" variant="outline" onClick={onCheck} disabled={checking} aria-busy={checking}>
          Consultar a maquininha
        </Button>
      ) : null}
    </div>
  );
}
