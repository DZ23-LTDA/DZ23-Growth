import { useId, useState } from "react";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";

import { inventoryErrorInfo, type PendingSaleOutput, type PendingSaleOutputLine } from "./api";
import { formatDay, formatQty } from "./format";
import { useCompletePendingSaleOutput, usePendingSaleOutputs } from "./hooks";
import { InlineError } from "./parts";

const CORRECTION = { contagem: "Este produto foi contado", ajuste: "O estoque deste produto foi acertado à mão", saldo_inicial: "O saldo inicial deste produto foi lançado" };

/** Por que a sugestão é não mexer, ou o que a pessoa precisa saber antes de tirar. */
function warningOf(line: PendingSaleOutputLine): string | null {
  if (line.correction) return `${CORRECTION[line.correction.kind]} em ${formatDay(line.correction.on)}, depois da venda. A mercadoria já deve estar descontada.`;
  if (line.returned === "tudo") return "O cliente devolveu tudo. Se a mercadoria voltou para a prateleira, não mexa: ela nunca saiu do saldo. Se voltou com defeito, tire do estoque.";
  if (line.returned === "parte") return "O cliente devolveu uma parte. Tire tudo e depois diga o que voltou em Devoluções de clientes.";
  return null;
}

/** Uma venda da lista, com a escolha por produto. */
function PendingSale({ sale, busy, saving, onComplete }: { sale: PendingSaleOutput; busy: boolean; saving: boolean; onComplete: (items: Array<{ productId: string; takeFromStock: boolean }>) => void }) {
  const [changed, setChanged] = useState<Record<string, boolean>>({});
  const takes = (line: PendingSaleOutputLine) => changed[line.productId] ?? line.takesByDefault;
  const nothingLeaves = !sale.lines.some(takes);
  return (
    <li className="space-y-3 py-3">
      <p className="break-words font-medium">{`Venda ${sale.number} · ${sale.customerName} · ${formatDay(sale.issueDate)}`}</p>
      <p className="text-muted-foreground">{sale.source === "contrato" ? "Gerada por contrato recorrente" : "Nasceu de um orçamento do Caixa"}</p>
      {sale.lines.length > 0 ? (
        <ul className="space-y-3">
          {sale.lines.map((line) => {
            const after = line.onHandMilli - (takes(line) ? line.qtyMilli : 0);
            const warning = warningOf(line);
            return (
              <li key={line.productId} className="space-y-1 break-words">
                <label className="flex min-h-11 items-center gap-3">
                  <input type="checkbox" className="h-5 w-5 shrink-0" checked={takes(line)} disabled={busy}
                    onChange={(event) => setChanged({ ...changed, [line.productId]: event.target.checked })} />
                  <span className="min-w-0 break-words">{`Tirar ${formatQty(line.qtyMilli)} de ${line.productName}`}</span>
                </label>
                <p className="text-muted-foreground">
                  {after < 0 ? `Saldo hoje: ${formatQty(line.onHandMilli)}. Não dá para tirar ${formatQty(line.qtyMilli)}.` : `Saldo hoje: ${formatQty(line.onHandMilli)}. Depois: ${formatQty(after)}.`}
                </p>
                {warning ? <p>{warning}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {sale.problem ? <p>{sale.problem}</p> : (
        <Button type="button" size="sm" disabled={busy} aria-label={`${nothingLeaves ? "Completar sem mexer no estoque" : "Completar"} a venda ${sale.number}`}
          onClick={() => onComplete(sale.lines.map((line) => ({ productId: line.productId, takeFromStock: takes(line) })))}>
          {saving ? "Gravando…" : nothingLeaves ? "Completar sem mexer no estoque" : "Completar"}
        </Button>
      )}
    </li>
  );
}

/**
 * PEND-278 e PEND-328: vendas nascidas de orçamento do caixa ou geradas por contrato recorrente em que a mercadoria não saiu do estoque. Nada é automático: a pessoa procura, confere
 * e completa uma venda por vez, escolhendo por produto entre tirar e não mexer.
 */
export function PendingSaleOutputs() {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const query = usePendingSaleOutputs(after, open);
  const complete = useCompletePendingSaleOutput();
  const data = query.data;
  const busy = complete.isPending || query.isFetching;

  const goTo = (next: string | null) => { setAfter(next); setError(null); };
  const close = () => { setOpen(false); goTo(null); };
  const submit = async (sale: PendingSaleOutput, items: Array<{ productId: string; takeFromStock: boolean }>) => {
    setError(null);
    try {
      await complete.mutateAsync({ saleId: sale.saleId, previewHash: sale.previewHash, items });
      toast.success(`Venda ${sale.number} completada.`);
    } catch (e) {
      setError(`Venda ${sale.number}: ${inventoryErrorInfo(e).message}`);
    }
  };

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4" aria-labelledby={titleId}>
      <div>
        <h2 id={titleId} className="text-lg font-semibold">Vendas sem baixa de estoque</h2>
        <p className="text-sm text-muted-foreground">Vendas de contrato recorrente e vendas antigas que nasceram de um orçamento do Caixa podem não ter tirado a mercadoria do estoque: o contrato cobra o mês mesmo sem saldo. Procure e decida o que fazer com cada uma.</p>
      </div>
      <Button type="button" variant="outline" className="w-full sm:w-auto" onClick={() => setOpen(true)}>Procurar vendas</Button>
      <SidePanel open={open} onOpenChange={(value) => { if (!value) close(); }} title="Vendas sem baixa de estoque"
        footer={<div className="flex justify-end"><Button type="button" variant="outline" onClick={close}>Fechar</Button></div>}>
        <div className="space-y-4 text-sm">
          <p className="text-muted-foreground">O que você marcar sai hoje do depósito padrão de venda, com a data da venda anotada. Meses fechados, a nota e o que o cliente pagou não mudam.</p>
          <p className="font-medium">O custo do que sair entra no resultado deste mês, não no mês da venda.</p>
          {query.isPending ? <p role="status">Procurando as vendas…</p> : null}
          {query.isError ? (
            <div className="space-y-2">
              <InlineError>{`Não foi possível procurar as vendas. ${inventoryErrorInfo(query.error).message}`}</InlineError>
              <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Tentar de novo</Button>
            </div>
          ) : null}
          <InlineError>{error}</InlineError>
          {data && data.items.length === 0 ? <p>{data.next ? "Nenhuma venda sem baixa nesta parte da lista." : after === null ? "Nenhuma venda sem baixa de estoque." : "Não há mais vendas sem baixa."}</p> : null}
          {data && data.items.length > 0 ? (
            <ul className="divide-y divide-border">
              {data.items.map((sale) => (
                // Prévia nova, escolha nova: a sugestão pode ter mudado.
                <PendingSale key={`${sale.saleId}:${sale.previewHash}`} sale={sale} busy={busy} saving={complete.isPending && complete.variables.saleId === sale.saleId}
                  onComplete={(items) => void submit(sale, items)} />
              ))}
            </ul>
          ) : null}
          {data?.next ? <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => goTo(data.next)}>Ver as próximas vendas</Button> : null}
        </div>
      </SidePanel>
    </section>
  );
}
