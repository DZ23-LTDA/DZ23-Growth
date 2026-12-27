import { Button } from "@/components/ui/button";

import { countText } from "../format";
import { useYearEndPending, YEAR_END_SUMMARY } from "./hooks";
import { yearEndTexts } from "./texts";

export interface YearEndStripProps {
  /** A lista das vendas sem nota está aberta no lugar das notas. */
  open: boolean;
  onToggle: () => void;
}

/**
 * R27-AVISO (R-27-33) — faixa em Notas fiscais: quantas vendas de antes da virada estão sem nota, quanto valem e até quando
 * emitir. Só aparece quando o servidor manda avisar (ou com a lista aberta, para haver o caminho de volta). Enquanto confere,
 * não mostra nada: quase sempre não há pendência, e a faixa não deve piscar em toda visita.
 */
export function YearEndStrip({ open, onToggle }: YearEndStripProps) {
  const query = useYearEndPending(YEAR_END_SUMMARY, { enabled: true });
  const toggle = <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" aria-expanded={open} onClick={onToggle}>{open ? "Voltar para as notas" : "Ver as vendas sem nota"}</Button>;
  if (query.isError && !query.data) {
    return open ? <div>{toggle}</div> : (
      <div role="status" className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <p>Não foi possível conferir as vendas sem nota.</p>
        <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>Conferir de novo</Button>
      </div>
    );
  }
  const data = query.data;
  if (!data?.notify) {
    if (open) return <div>{toggle}</div>;
    // PEND-226: sem pendência, mas com venda marcada: o caminho para conferir ou desfazer continua à mão, sem cor de aviso.
    return data?.marked.count ? (
      <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        <p>{`${countText(data.marked.count)} ${data.marked.count === 1 ? "venda" : "vendas"} de ${data.deadline.slice(0, 4)} sem nota pelo DZ23: nota por outro sistema ou dispensada.`}</p>
        {toggle}
      </div>
    ) : null;
  }
  const text = yearEndTexts(data);
  const running = data.summary.em_processamento.count;
  return (
    <section aria-label="Vendas sem nota antes da virada" className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 space-y-1 text-sm">
        <p className="font-semibold">{text.title}</p>
        <p>{text.value} {text.action}</p>
        {running > 0 ? (
          <p className="text-muted-foreground">{running === 1 ? "Outra venda está com a nota em processamento; ela não entra nesta conta." : `Outras ${running} vendas estão com a nota em processamento; elas não entram nesta conta.`}</p>
        ) : null}
      </div>
      <div className="shrink-0">{toggle}</div>
    </section>
  );
}