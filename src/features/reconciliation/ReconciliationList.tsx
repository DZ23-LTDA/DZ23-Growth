import { useEffect, useMemo, useState } from "react";

import { ScreenBody } from "@/components/ds/ScreenBody";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";

import { errorMessage, isUnavailable, type BankAccountOption, type LineStatus, type OpenTitle, type ReconciliationLine } from "./api";
import { confidenceLevel, formatCents, messageForCode } from "./format";
import { RECONCILIATION_PAGE_SIZE, titleResource, useBatchMutation, useCanSeeCategories, useCategoryOptions, useOpenInstallments, useReconciliationLines, useRules } from "./hooks";
import { InlineError } from "./fields";
import { DoneRow, PendingRow, type RowPermissions } from "./ReconciliationRow";
import type { SuggestionLookups } from "./explain";

const EMPTY: Record<LineStatus, { title: string; description: string }> = {
  pendente: {
    title: "Nada para conciliar",
    description: "Todas as linhas do extrato desta conta já foram conciliadas ou ignoradas. Importe um extrato novo quando quiser continuar.",
  },
  conciliada: { title: "Nenhuma linha conciliada ainda", description: "Quando você confirmar uma sugestão, a linha aparece aqui, com quem fez e quando." },
  ignorada: { title: "Nenhuma linha ignorada", description: "As linhas que você ignorar (com o motivo) ficam aqui, e dá para desfazer." },
};

interface BatchOutcome {
  okCount: number;
  failed: Array<{ id: string; description: string; message: string }>;
}

export interface ReconciliationListProps {
  bankAccountId: string;
  status: LineStatus;
  accounts: readonly BankAccountOption[];
  /** Ação do estado vazio da aba "A conciliar" ("Importar extrato"). */
  onImport?: () => void;
}

/**
 * Lista lado a lado: a linha do extrato | a sugestão. "A conciliar" tem seleção múltipla com "Confirmar selecionadas" (resultado
 * por linha); "Conciliadas" e "Ignoradas" mostram a trilha e o "Desfazer". Em 390 px cada linha vira uma pilha (linha → sugestão).
 */
export function ReconciliationList({ bankAccountId, status, accounts, onImport }: ReconciliationListProps) {
  const wide = useWideLayout();
  const { can } = useAccess();
  const permissions: RowPermissions = {
    create: can("reconciliation", "create"),
    edit: can("reconciliation", "edit"),
    approve: can("reconciliation", "approve"),
  };
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [outcome, setOutcome] = useState<BatchOutcome | null>(null);
  const query = useReconciliationLines(bankAccountId, status, page);
  const batch = useBatchMutation();
  const lines = useMemo<ReconciliationLine[]>(() => query.data?.items ?? [], [query.data]);
  const pending = status === "pendente";

  const kinds = useMemo(() => new Set(lines.flatMap((line) => line.suggestions.map((suggestion) => suggestion.kind))), [lines]);
  const needsTitles = pending && (kinds.has("baixa_nova") || kinds.has("baixa_multipla"));
  const receivables = useOpenInstallments(needsTitles && lines.some((line) => line.amountCents > 0) ? "receber" : null);
  const payables = useOpenInstallments(needsTitles && lines.some((line) => line.amountCents < 0) ? "pagar" : null);
  const hiddenTitles = (["receber", "pagar"] as const).filter((direction) => needsTitles && !can(titleResource(direction))
    && lines.some((line) => (direction === "receber" ? line.amountCents > 0 : line.amountCents < 0)));
  const canSeeCategories = useCanSeeCategories();
  const needsRules = pending && kinds.has("titulo_novo_por_regra");
  const rulesQuery = useRules(needsRules);
  const categoriesQuery = useCategoryOptions(needsRules);

  const lookups = useMemo<SuggestionLookups>(() => ({
    installments: new Map<string, OpenTitle>([...receivables, ...payables]),
    rules: new Map((rulesQuery.data ?? []).map((rule) => [rule.id, rule])),
    categories: new Map((categoriesQuery.data ?? []).map((category) => [category.id, category])),
  }), [receivables, payables, rulesQuery.data, categoriesQuery.data]);

  const selectable = lines.filter((line) => line.suggestions.length > 0);
  const sure = selectable.filter((line) => confidenceLevel(line.suggestions[0]!.confidence) === "quase_certo");
  const totalPages = Math.max(1, Math.ceil((query.data?.total ?? 0) / RECONCILIATION_PAGE_SIZE));

  // A seleção vale só para a página que está na tela: o botão "Confirmar selecionadas (N)" nunca promete linhas de outra página.
  const goToPage = (next: number) => {
    setSelected(new Set());
    setPage(next);
  };
  // Se o total encolheu (linhas conciliadas por outra pessoa) e a página deixou de existir, volta para a última.
  useEffect(() => {
    if (query.data && page > totalPages) {
      setSelected(new Set());
      setPage(totalPages);
    }
  }, [query.data, page, totalPages]);

  function toggle(id: string, on: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (on) next.add(id); else next.delete(id);
      return next;
    });
  }

  function confirmSelected() {
    const chosen = lines.filter((line) => selected.has(line.id) && line.suggestions.length > 0);
    if (chosen.length === 0 || batch.isPending) return;
    const names = new Map(chosen.map((line) => [line.id, line.description]));
    batch.mutate(chosen.map((line) => ({ transactionId: line.id, suggestionIndex: 0 })), {
      onSuccess: (result) => {
        setSelected(new Set());
        setOutcome({
          okCount: result.okCount,
          failed: result.results.filter((item) => !item.ok).map((item) => ({
            id: item.transactionId,
            description: names.get(item.transactionId) ?? "Linha do extrato",
            message: messageForCode(item.code),
          })),
        });
      },
    });
  }

  const unavailable = query.isError && isUnavailable(query.error);

  return (
    <div className="space-y-4">
      {pending && !permissions.create ? (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          Você pode ver a conciliação, mas o seu perfil não concilia. Peça a quem administra a empresa para liberar “Conciliação: criar”.
        </p>
      ) : null}

      {pending && permissions.create && selectable.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Seleção em lote">
          <Button type="button" size="sm" variant="outline" disabled={sure.length === 0} onClick={() => setSelected(new Set(sure.map((line) => line.id)))}>
            Selecionar as “Quase certo” ({sure.length})
          </Button>
          <Button type="button" size="sm" disabled={selected.size === 0 || batch.isPending} aria-busy={batch.isPending} onClick={confirmSelected}>
            {batch.isPending ? "Conciliando…" : `Confirmar selecionadas (${selected.size})`}
          </Button>
          {selected.size > 0 ? <Button type="button" size="sm" variant="ghost" onClick={() => setSelected(new Set())}>Limpar seleção</Button> : null}
        </div>
      ) : null}
      {hiddenTitles.length > 0 ? <RestrictedNote what={`você não vê as contas a ${hiddenTitles.join(" nem a ")}, então as sugestões aparecem sem o nome da pessoa e o vencimento`} /> : null}
      {needsRules && !canSeeCategories ? <RestrictedNote what="você não vê as categorias do financeiro, então as sugestões por regra aparecem sem o nome da categoria" /> : null}
      <InlineError>{batch.isError ? errorMessage(batch.error) : null}</InlineError>

      {outcome ? (
        <div role="status" className="space-y-2 rounded-md border border-border bg-card p-3 text-sm">
          <p className="font-medium text-foreground">
            {outcome.okCount} {outcome.okCount === 1 ? "conciliada" : "conciliadas"}
            {outcome.failed.length > 0 ? ` · ${outcome.failed.length} com problema` : ""}
          </p>
          {outcome.failed.length > 0 ? (
            <ul className="space-y-1">
              {outcome.failed.map((item) => (
                <li key={item.id} className="break-words text-danger"><strong>{item.description}:</strong> {item.message}</li>
              ))}
            </ul>
          ) : (
            <p className="text-muted-foreground">Tudo certo: nenhuma linha ficou com problema.</p>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={() => setOutcome(null)}>Fechar aviso</Button>
        </div>
      ) : null}

      <ScreenBody
        query={query}
        isEmpty={(data) => (data as { items: unknown[] }).items.length === 0}
        empty={{
          ...EMPTY[status],
          ...(pending && onImport ? { action: { label: "Importar extrato", onClick: onImport } } : {}),
        }}
        loadingTitle="Carregando as linhas do extrato…"
        {...(unavailable ? { errorTitle: "Indisponível no momento" } : {})}
      >
        <ul className="space-y-3" aria-label={pending ? "Linhas do extrato para conciliar" : status === "conciliada" ? "Linhas conciliadas" : "Linhas ignoradas"}>
          {lines.map((line) => (pending ? (
            <PendingRow
              key={line.id}
              line={line}
              wide={wide}
              permissions={permissions}
              lookups={lookups}
              accounts={accounts}
              selected={selected.has(line.id)}
              onSelectedChange={(on) => toggle(line.id, on)}
            />
          ) : (
            <DoneRow key={line.id} line={line} wide={wide} permissions={permissions} />
          )))}
        </ul>
        {totalPages > 1 ? (
          <nav className="flex items-center justify-between gap-2" aria-label="Páginas da lista">
            <Button type="button" size="sm" variant="outline" disabled={page <= 1} onClick={() => goToPage(page - 1)}>Anterior</Button>
            <p className="text-sm text-muted-foreground" aria-live="polite">Página {page} de {totalPages} · {query.data?.total ?? 0} linhas</p>
            <Button type="button" size="sm" variant="outline" disabled={page >= totalPages} onClick={() => goToPage(page + 1)}>Próxima</Button>
          </nav>
        ) : null}
        {pending && lines.length > 0 ? <p className="text-xs text-muted-foreground">Total na página: {formatCents(lines.reduce((sum, line) => sum + line.amountCents, 0))}</p> : null}
      </ScreenBody>
    </div>
  );
}
