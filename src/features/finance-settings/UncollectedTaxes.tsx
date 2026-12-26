import { useId, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { brl, dateBr } from "@/features/finance/format";

import { errorMessage } from "./api";
import { InlineError } from "./fields";
import { useChargeUncollectedTaxes, useUncollectedTaxes } from "./hooks";

/**
 * R27 (PEND-146): vendas já confirmadas que cobraram menos do que a nota, porque o IPI ou o ICMS-ST ficou de fora. Nada muda sozinho: a pessoa
 * procura, vê a diferença de cada venda, escolhe e confirma. O servidor calcula e recusa se algo mudou desde a prévia.
 */
export function UncollectedTaxes() {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<string | null>(null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const [dueDate, setDueDate] = useState("");
  const [error, setError] = useState<string | null>(null);
  const query = useUncollectedTaxes(after, open);
  const charge = useChargeUncollectedTaxes();
  const data = query.data;
  const picked = data?.items.filter((item) => chosen.has(item.saleId)) ?? [];
  const totalCents = picked.reduce((sum, item) => sum + item.differenceCents, 0);

  const goTo = (next: string | null) => { setAfter(next); setChosen(new Set()); setError(null); };
  const close = () => { setOpen(false); setDueDate(""); goTo(null); };
  const toggle = (saleId: string, checked: boolean) => setChosen((current) => {
    const next = new Set(current);
    if (checked) next.add(saleId); else next.delete(saleId);
    return next;
  });
  const submit = async () => {
    if (!data) return;
    setError(null);
    try {
      const done = await charge.mutateAsync({ previewHash: data.previewHash, after: data.after, saleIds: picked.map((item) => item.saleId), dueDate });
      toast.success(`${done.sales === 1 ? "1 cobrança criada" : `${done.sales} cobranças criadas`}, no total de ${brl(done.differenceCents)}. Estão em Contas a receber.`);
    } catch (e) {
      setError(errorMessage(e));
    }
    setChosen(new Set());
  };

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby={titleId}>
      <div>
        <h3 id={titleId} className="text-base font-semibold">Vendas cobradas sem IPI ou ICMS-ST</h3>
        <p className="text-sm text-muted-foreground">Algumas notas têm IPI ou ICMS-ST somado ao preço, e vendas antigas podem ter cobrado só o preço. Procure e decida se quer cobrar a diferença.</p>
      </div>
      <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setOpen(true)}>Procurar vendas</Button>
      <SidePanel open={open} onOpenChange={(value) => { if (!value) close(); }} title="Vendas cobradas sem IPI ou ICMS-ST"
        footer={
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>Fechar</Button>
            <Button type="button" disabled={picked.length === 0 || dueDate === "" || charge.isPending || query.isFetching} onClick={() => void submit()}>
              {charge.isPending ? "Gravando…" : picked.length === 0 ? "Cobrar" : `Cobrar ${brl(totalCents)}`}
            </Button>
          </div>
        }>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">Cada venda escolhida ganha uma cobrança nova, só com a diferença. A venda, a nota e o que já foi pago não mudam. Combine com o cliente antes.</p>
          {query.isPending ? <p role="status">Conferindo as vendas com as notas…</p> : null}
          {query.isError ? (
            <div className="space-y-2">
              <InlineError>{`Não foi possível conferir as vendas. ${errorMessage(query.error)}`}</InlineError>
              <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
            </div>
          ) : null}
          {data && data.items.length === 0 ? <p>{after === null ? "Nenhuma venda para cobrar: o que foi cobrado bate com a nota." : "Não há mais vendas para cobrar."}</p> : null}
          {data && data.items.length > 0 ? (
            <>
              <ul className="divide-y divide-border">
                {data.items.map((item) => (
                  <li key={item.saleId} className="space-y-1 py-3">
                    <label className="flex cursor-pointer items-start gap-2 font-medium">
                      <input type="checkbox" className="mt-0.5 size-4 shrink-0 cursor-pointer accent-primary" checked={chosen.has(item.saleId)} onChange={(event) => toggle(item.saleId, event.target.checked)} />
                      <span className="min-w-0 break-words">{`Venda ${item.number} · ${item.customerName} · ${dateBr(item.issueDate)}`}</span>
                    </label>
                    <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 pl-6 text-muted-foreground">
                      <div className="contents"><dt>Cobrado</dt><dd className="text-right tabular-nums">{brl(item.chargedCents)}</dd></div>
                      <div className="contents"><dt>Valor da nota</dt><dd className="text-right tabular-nums">{brl(item.noteCents)}</dd></div>
                      <div className="contents font-medium text-foreground"><dt>Falta cobrar</dt><dd className="text-right tabular-nums">{brl(item.differenceCents)}</dd></div>
                    </dl>
                    <p className="pl-6 text-muted-foreground">{item.noteIssued ? "A nota já foi emitida." : "A nota ainda não foi emitida."}{item.receivedCents > 0 ? ` O cliente já pagou ${brl(item.receivedCents)}.` : ""}</p>
                  </li>
                ))}
              </ul>
              <Field label="Vencimento da cobrança"><Input type="date" value={dueDate} onChange={(event) => setDueDate(event.target.value)} /></Field>
            </>
          ) : null}
          {data?.next ? <Button type="button" size="sm" variant="outline" disabled={query.isFetching || charge.isPending} onClick={() => goTo(data.next)}>Ver as próximas vendas</Button> : null}
          <InlineError>{error}</InlineError>
        </div>
      </SidePanel>
    </section>
  );
}
