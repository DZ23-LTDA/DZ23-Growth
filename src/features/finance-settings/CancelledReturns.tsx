import { useState } from "react";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { brl, dateBr } from "@/features/finance/format";

import { errorMessage, type CancelledReturnTotals } from "./api";
import { InlineError } from "./fields";
import { useCancelledReturns, useFixCancelledReturns } from "./hooks";

const LINES: Array<[keyof CancelledReturnTotals, string]> = [
  ["reversedCents", "Volta para a conta do cliente"],
  ["cancelledCreditCents", "Crédito do cliente cancelado"],
  ["usedCreditCents", "Crédito já usado (vira pendência)"],
  ["blockedCents", "Parcela em outra operação (vira pendência)"],
];

/** Notas de devolução canceladas antes que ainda pesam no financeiro: prévia e confirmação. Sem nota a acertar, não aparece. */
export function CancelledReturns() {
  const query = useCancelledReturns(true);
  const fix = useFixCancelledReturns();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const data = query.data;

  if (query.isError) return <InlineError>{`Não foi possível conferir as notas de devolução canceladas. ${errorMessage(query.error)}`}</InlineError>;
  if (!data || (data.items.length === 0 && !open)) return null;

  const close = () => { setOpen(false); setError(null); };
  const submit = async () => {
    setError(null);
    try {
      const { notes, totals } = await fix.mutateAsync(data.previewHash);
      const left = totals.usedCreditCents > 0 || totals.blockedCents > 0;
      toast.success(`${notes === 1 ? "1 nota acertada." : `${notes} notas acertadas.`}${left ? " O que não pôde voltar está nas pendências." : ""}`);
      close();
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <section className="space-y-3 rounded-lg border border-warning/50 bg-card p-4" aria-labelledby="devolucoes-canceladas">
      <div>
        <h3 id="devolucoes-canceladas" className="text-base font-semibold">Notas de devolução canceladas ({data.items.length}{data.more ? " ou mais" : ""})</h3>
        <p className="text-sm text-muted-foreground">Estas notas foram canceladas, mas o desconto ou o crédito que elas deram ao cliente ainda está no financeiro. Confira a lista antes de acertar.</p>
      </div>
      <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setOpen(true)}>Conferir e acertar</Button>
      <SidePanel open={open} onOpenChange={(value) => { if (!value) close(); }} title="Acertar notas de devolução canceladas"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>Cancelar</Button>
            <Button type="button" disabled={fix.isPending || query.isFetching || data.items.length === 0} onClick={() => void submit()}>{fix.isPending ? "Gravando…" : "Acertar agora"}</Button>
          </div>
        }>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">Cada valor entra no dia em que a nota foi cancelada. Se esse mês já está fechado, entra no mês aberto e aparece nas pendências. Nada do que foi pago é apagado.</p>
          <Totals label="Total do acerto" totals={data.totals} />
          <ul className="divide-y divide-border">
            {data.items.map((item) => (
              <li key={item.fiscalDocumentId} className="space-y-2 py-3">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="min-w-0 break-words font-medium">{item.number ? `Nota ${item.number}${item.series ? `, série ${item.series}` : ""}` : "Nota sem número"}</p>
                  <span className="tabular-nums">{brl(item.documentCents)}</span>
                </div>
                {item.cancelledOn ? <p className="text-muted-foreground">Cancelada em {dateBr(item.cancelledOn)}</p> : null}
                <Totals totals={item.totals} />
              </li>
            ))}
          </ul>
          {data.more ? <p className="text-muted-foreground">Há mais notas. Depois de acertar estas, a lista mostra as próximas.</p> : null}
          <InlineError>{error}</InlineError>
        </div>
      </SidePanel>
    </section>
  );
}

function Totals({ totals, label }: { totals: CancelledReturnTotals; label?: string }) {
  return (
    <dl aria-label={label} className={label ? "grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 rounded-md border border-border bg-muted/40 p-3" : "grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-muted-foreground"}>
      {LINES.filter(([key]) => totals[key] > 0).map(([key, text]) => (
        <div key={key} className="contents"><dt>{text}</dt><dd className="text-right tabular-nums">{brl(totals[key])}</dd></div>
      ))}
    </dl>
  );
}
