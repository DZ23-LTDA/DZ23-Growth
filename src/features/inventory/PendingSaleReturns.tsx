import { useId, useState } from "react";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";

import { inventoryErrorInfo, type PendingSaleReturn, type PendingSaleReturnKey, type PendingSaleReturnLine } from "./api";
import { formatDay, formatQty } from "./format";
import { useCompletePendingSaleReturn, usePendingSaleReturns } from "./hooks";
import { InlineError } from "./parts";

const CORRECTION = { entrada: "Uma entrada deste produto foi lançada à mão", contagem: "Este produto foi contado", ajuste: "O estoque deste produto foi acertado à mão", saldo_inicial: "O saldo inicial deste produto foi lançado" };
type Choice = { productId: string; putBack: boolean };

/** Uma devolução da lista, com a escolha por produto. */
function PendingReturn({ item, busy, saving, onComplete }: { item: PendingSaleReturn; busy: boolean; saving: boolean; onComplete: (items: Choice[]) => void }) {
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  const goesBack = (line: PendingSaleReturnLine) => changed[line.productId] ?? line.returnsByDefault;
  const nothingReturns = !item.lines.some(goesBack);
  return (
    <li className="space-y-3 py-3">
      <p className="break-words font-medium">{`Venda ${item.number} · ${item.customerName} · devolvida em ${formatDay(item.returnedOn)}`}</p>
      <ul className="space-y-3">
        {item.lines.map((line) => (
          <li key={line.productId} className="space-y-1 break-words">
            <label className="flex min-h-11 items-center gap-3">
              <input type="checkbox" className="h-5 w-5 shrink-0" checked={goesBack(line)} disabled={busy}
                onChange={(event) => setChanged({ ...changed, [line.productId]: event.target.checked })} />
              <span className="min-w-0 break-words">{`Voltar ${formatQty(line.qtyMilli)} de ${line.productName}`}</span>
            </label>
            <p className="text-muted-foreground">{`Saldo hoje: ${formatQty(line.onHandMilli)}. Depois: ${formatQty(line.onHandMilli + (goesBack(line) ? line.qtyMilli : 0))}.`}</p>
            {line.correction ? <p>{`${CORRECTION[line.correction.kind]} em ${formatDay(line.correction.on)}. O que voltou já pode estar no saldo.`}</p> : null}
          </li>
        ))}
      </ul>
      {item.problem ? <p>{item.problem}</p> : (
        <Button type="button" size="sm" disabled={busy} aria-label={`${nothingReturns ? "Concluir sem mexer no estoque" : "Voltar ao estoque"}, venda ${item.number}`}
          onClick={() => onComplete(item.lines.map((line) => ({ productId: line.productId, putBack: goesBack(line) })))}>
          {saving ? "Gravando…" : nothingReturns ? "Concluir sem mexer no estoque" : "Voltar ao estoque"}
        </Button>
      )}
    </li>
  );
}

/** PEND-328: mercadoria devolvida com nota de devolução. A nota não diz se o produto voltou inteiro: a pessoa decide, uma devolução por vez. */
export function PendingSaleReturns() {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<PendingSaleReturnKey | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = usePendingSaleReturns(after, open);
  const complete = useCompletePendingSaleReturn();
  const data = query.data;
  const busy = complete.isPending || query.isFetching;

  const goTo = (next: PendingSaleReturnKey | null) => { setAfter(next); setError(null); };
  const close = () => { setOpen(false); goTo(null); };
  const submit = async (item: PendingSaleReturn, items: Choice[]) => {
    setError(null);
    try {
      await complete.mutateAsync({ returnId: item.returnId, saleId: item.saleId, previewHash: item.previewHash, items });
      toast.success(`Devolução da venda ${item.number} concluída.`);
    } catch (e) {
      setError(`Venda ${item.number}: ${inventoryErrorInfo(e).message}`);
    }
  };

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby={titleId}>
      <div>
        <h2 id={titleId} className="text-lg font-semibold">Devoluções de clientes</h2>
        <p className="text-sm text-muted-foreground">A nota de devolução não coloca a mercadoria de volta no estoque sozinha, porque ela pode ter voltado com defeito. Procure e diga o que voltou para a prateleira.</p>
      </div>
      <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setOpen(true)}>Procurar devoluções</Button>
      <SidePanel open={open} onOpenChange={(value) => { if (!value) close(); }} title="Devoluções de clientes"
        footer={<div className="flex justify-end"><Button type="button" variant="outline" onClick={close}>Fechar</Button></div>}>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">O que você marcar entra hoje no depósito de onde saiu, pelo mesmo custo da saída. A nota e o que o cliente pagou não mudam. Na margem dos Indicadores, o custo sai no dia em que o financeiro lançou a devolução. Se a nota for cancelada, a mercadoria sai do estoque de novo. Produto com defeito: desmarque.</p>
          {query.isPending ? <p role="status">Procurando as devoluções…</p> : null}
          {query.isError ? (
            <div className="space-y-2">
              <InlineError>{`Não foi possível procurar as devoluções. ${inventoryErrorInfo(query.error).message}`}</InlineError>
              <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
            </div>
          ) : null}
          <InlineError>{error}</InlineError>
          {data && data.items.length === 0 ? <p>{data.next ? "Nenhuma devolução para decidir nesta parte da lista." : after === null ? "Nenhuma devolução para decidir." : "Não há mais devoluções para decidir."}</p> : null}
          {data && data.items.length > 0 ? (
            <ul className="divide-y divide-border">
              {data.items.map((item) => (
                <PendingReturn key={`${item.returnId}:${item.saleId}:${item.previewHash}`} item={item} busy={busy}
                  saving={complete.isPending && complete.variables.returnId === item.returnId && complete.variables.saleId === item.saleId} onComplete={(items) => void submit(item, items)} />
              ))}
            </ul>
          ) : null}
          {data?.next ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => goTo(data.next)}>Ver as próximas devoluções</Button> : null}
        </div>
      </SidePanel>
    </section>
  );
}
