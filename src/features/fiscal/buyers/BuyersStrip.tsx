import { Button } from "@/components/ui/button";

import { BUYERS_SUMMARY, useBuyersToIdentify } from "./api";
import { buyersTexts } from "./texts";

/**
 * R27 (REV-B6, achado 5) — faixa em Notas fiscais: quantos clientes ainda precisam dizer se são órgão público. Só aparece quando o servidor
 * manda avisar (ou com a lista aberta, para haver o caminho de volta); enquanto confere, não mostra nada.
 */
export function BuyersStrip({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const query = useBuyersToIdentify(BUYERS_SUMMARY, { enabled: true });
  const toggle = <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" aria-expanded={open} onClick={onToggle}>{open ? "Voltar para as notas" : "Ver os clientes"}</Button>;
  if (query.isError && !query.data) {
    return open ? <div>{toggle}</div> : (
      <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <p>Não foi possível conferir os clientes sem tipo de comprador.</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Conferir de novo</Button>
      </div>
    );
  }
  if (!query.data?.notify) return open ? <div>{toggle}</div> : null;
  const text = buyersTexts(query.data);
  return (
    <section aria-label="Clientes sem tipo de comprador" className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1 text-sm">
        <p className="font-semibold">{text.title}</p>
        <p>{text.detail}</p>
      </div>
      <div className="shrink-0">{toggle}</div>
    </section>
  );
}
