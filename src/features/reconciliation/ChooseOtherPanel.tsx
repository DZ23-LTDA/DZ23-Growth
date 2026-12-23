import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { useQuery } from "@tanstack/react-query";

import { errorMessage, getAmountDue, type OpenTitle, type ReconciliationLine, type Suggestion } from "./api";
import { CONFIDENCE_LABEL, confidenceLevel, formatCents, formatDateBr } from "./format";
import { InlineError } from "./fields";
import { reconciliationKeys } from "./keys";
import { titleResource, useApplySuggestionMutation, useIdempotencyKeeper, useOpenTitleSearch, useReconciliationCompanyId } from "./hooks";
import { describeSuggestion, planManualPick, type SuggestionLookups } from "./explain";

export interface ChooseOtherPanelProps {
  line: ReconciliationLine;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  lookups: SuggestionLookups;
  canConfirm: boolean;
}

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

function PickPreview({ line, title, canConfirm, onDone }: { line: ReconciliationLine; title: OpenTitle; canConfirm: boolean; onDone: () => void }) {
  const companyId = useReconciliationCompanyId();
  const amount = Math.abs(line.amountCents);
  const mutation = useApplySuggestionMutation();
  const keeper = useIdempotencyKeeper("concil");
  const due = useQuery({ queryKey: reconciliationKeys.amountDue(companyId, title.installmentId, line.postedOn), queryFn: () => getAmountDue(title.installmentId, line.postedOn) });

  if (due.isPending) return <p className="text-sm text-muted-foreground" role="status">Calculando o valor devido em {formatDateBr(line.postedOn)}…</p>;
  if (due.isError) return <InlineError>{errorMessage(due.error, "Não foi possível calcular o valor devido desta parcela.")}</InlineError>;
  const plan = planManualPick(amount, title, due.data);
  if (!plan.ok) return <p className="rounded-md bg-warning/10 p-2 text-sm text-foreground" role="status">{plan.reason}</p>;
  const { installment } = plan;
  const suggestion: Suggestion = { kind: "baixa_nova", confidence: 0, installments: [installment], reasons: [] };

  return (
    <div className="space-y-2 rounded-md bg-muted/40 p-3 text-sm" role="group" aria-label="Conta da baixa">
      <dl className="grid grid-cols-[1fr_auto] gap-x-3">
        <dt>{plan.partial ? "Baixa parcial" : "Parcela"}</dt>
        <dd className="text-right tabular-nums">{formatCents(installment.principalCents)}</dd>
        {installment.fineCents > 0 ? (<><dt>Multa</dt><dd className="text-right tabular-nums">{formatCents(installment.fineCents)}</dd></>) : null}
        {installment.interestCents > 0 ? (<><dt>Juros</dt><dd className="text-right tabular-nums">{formatCents(installment.interestCents)}</dd></>) : null}
        {installment.discountCents > 0 ? (<><dt>Desconto</dt><dd className="text-right tabular-nums">−{formatCents(installment.discountCents)}</dd></>) : null}
        <dt className="font-medium">Total (igual ao extrato)</dt>
        <dd className="text-right font-medium tabular-nums">{formatCents(amount)}</dd>
      </dl>
      {plan.partial ? <p className="text-xs text-muted-foreground">O extrato é menor que o devido: a parcela continua em aberto pelo que faltar.</p> : null}
      <InlineError>{mutation.isError ? errorMessage(mutation.error) : null}</InlineError>
      {canConfirm ? (
        <Button
          type="button"
          size="sm"
          disabled={mutation.isPending}
          aria-busy={mutation.isPending}
          onClick={() => mutation.mutate(
            { line, suggestion, idempotencyKey: keeper.keyFor(JSON.stringify({ line: line.id, installment })) },
            { onSuccess: () => { keeper.reset(); toast.success("Conciliado."); onDone(); } },
          )}
        >
          {mutation.isPending ? "Conciliando…" : "Confirmar com esta parcela"}
        </Button>
      ) : null}
    </div>
  );
}

/** "Escolher outro lançamento": as outras sugestões do DZ23 e a busca nas parcelas em aberto, com a conta da baixa antes de confirmar. */
export function ChooseOtherPanel({ line, open, onOpenChange, lookups, canConfirm }: ChooseOtherPanelProps) {
  const direction = line.amountCents > 0 ? "receber" : "pagar";
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const debounced = useDebounced(query.trim(), 300);
  const { can } = useAccess();
  const canSearch = can(titleResource(direction));
  const search = useOpenTitleSearch(direction, debounced, open);
  const apply = useApplySuggestionMutation();
  const keeper = useIdempotencyKeeper("concil");
  const others = line.suggestions.slice(1);

  useEffect(() => {
    if (!open) { setQuery(""); setPicked(null); }
  }, [open]);

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title="Escolher outro lançamento">
      <div className="space-y-6">
        <p className="text-sm text-muted-foreground">
          Linha do extrato: <strong className="text-foreground">{line.description}</strong>, {formatCents(Math.abs(line.amountCents))} em {formatDateBr(line.postedOn)}.
          Ligue-a ao lançamento certo {direction === "receber" ? "a receber" : "a pagar"}.
        </p>

        {others.length > 0 ? (
          <section aria-label="Outras sugestões" className="space-y-2">
            <h3 className="text-sm font-semibold text-foreground">Outras sugestões</h3>
            <ul className="space-y-2">
              {others.map((suggestion, index) => {
                const description = describeSuggestion(suggestion, lookups);
                return (
                  <li key={`${suggestion.kind}-${index}`} className="space-y-2 rounded-md border border-border p-3">
                    <p className="break-words text-sm font-medium text-foreground">{description.title}</p>
                    {description.breakdown.map((item) => (<p key={item.key} className="break-words text-sm text-muted-foreground">{item.label}</p>))}
                    <p className="text-xs text-muted-foreground">{CONFIDENCE_LABEL[confidenceLevel(suggestion.confidence)]}</p>
                    {canConfirm ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={apply.isPending}
                        onClick={() => apply.mutate(
                          { line, suggestion, idempotencyKey: keeper.keyFor(JSON.stringify({ line: line.id, suggestion })) },
                          { onSuccess: () => { keeper.reset(); toast.success("Conciliado."); onOpenChange(false); } },
                        )}
                      >
                        Usar esta
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            <InlineError>{apply.isError ? errorMessage(apply.error) : null}</InlineError>
          </section>
        ) : null}

        <section aria-label="Procurar nas parcelas em aberto" className="space-y-2">
          <h3 className="text-sm font-semibold text-foreground">Procurar em aberto</h3>
          {canSearch ? (
            <Field label="Pessoa, descrição ou número">
              <Input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Ex.: Maria, aluguel, 1234" />
            </Field>
          ) : <RestrictedNote what={`você não vê as contas a ${direction}, então não dá para procurar uma parcela`} />}
          {canSearch && search.isPending ? <p className="text-sm text-muted-foreground" role="status">Procurando…</p> : null}
          {search.isError ? <InlineError>{errorMessage(search.error, "Não foi possível procurar agora. Tente de novo.")}</InlineError> : null}
          {search.isSuccess && search.data.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nenhuma parcela em aberto {debounced ? "com esse texto" : "desta direção"}. Se não existe lançamento, feche e use “Criar lançamento”.</p>
          ) : null}
          <ul className="space-y-2">
            {(search.data ?? []).map((title) => (
              <li key={title.installmentId} className="space-y-2 rounded-md border border-border p-3">
                <p className="break-words text-sm font-medium text-foreground">{title.partyName ? `${title.partyName} — ` : ""}{title.description}</p>
                <p className="text-xs text-muted-foreground">
                  Parcela {title.number} de {title.installmentsCount} · vence em {formatDateBr(title.dueDate)}{title.overdue ? " (vencida)" : ""} · em aberto {formatCents(title.openCents)}
                </p>
                {picked === title.installmentId ? (
                  <PickPreview line={line} title={title} canConfirm={canConfirm} onDone={() => onOpenChange(false)} />
                ) : (
                  <Button type="button" size="sm" variant="outline" onClick={() => setPicked(title.installmentId)}>Ver a conta</Button>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </SidePanel>
  );
}
