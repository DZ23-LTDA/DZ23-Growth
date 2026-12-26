import { toast } from "sonner";

import { ScreenBody } from "@/components/ds/ScreenBody";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";

import { errorMessage, type BankAccountOption, type ReconciliationRule } from "./api";
import { formatCents } from "./format";
import { useCanSeeCategories, useCategoryOptions, useChangeRuleMutation, useDeactivateRuleMutation, useRules } from "./hooks";
import { InlineError } from "./fields";

function ruleRange(rule: ReconciliationRule): string | null {
  if (rule.amountMinCents !== null && rule.amountMaxCents !== null) return `de ${formatCents(rule.amountMinCents)} a ${formatCents(rule.amountMaxCents)}`;
  if (rule.amountMinCents !== null) return `a partir de ${formatCents(rule.amountMinCents)}`;
  if (rule.amountMaxCents !== null) return `até ${formatCents(rule.amountMaxCents)}`;
  return null;
}

function RuleItem({ rule, categoryName, accountName, canEdit }: { rule: ReconciliationRule; categoryName: string | null; accountName: string | null; canEdit: boolean }) {
  const change = useChangeRuleMutation();
  const deactivate = useDeactivateRuleMutation();
  const auto = rule.action === "conciliar_automatico";
  const range = ruleRange(rule);
  const labelId = `regra-${rule.id}`;

  return (
    <li className="space-y-2 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p id={labelId} className="break-words font-medium text-foreground">Quando a descrição tiver “{rule.matchText}”</p>
          <p className="text-sm text-muted-foreground">
            {rule.direction === "receber" ? "Entrada" : "Saída"}
            {categoryName ? ` · categoria ${categoryName}` : ""}
            {accountName ? ` · conta ${accountName}` : " · todas as contas"}
            {range ? ` · valor ${range}` : ""}
          </p>
          <p className="text-xs text-muted-foreground">Usada {rule.hits} {rule.hits === 1 ? "vez" : "vezes"}.</p>
        </div>
        {canEdit ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={deactivate.isPending}
            aria-label={`Desativar a regra “${rule.matchText}”`}
            onClick={() => deactivate.mutate(rule.id, { onSuccess: () => toast.success("Regra desativada.") })}
          >
            {deactivate.isPending ? "Desativando…" : "Desativar"}
          </Button>
        ) : null}
      </div>
      <div className="flex items-start gap-3">
        <Switch
          checked={auto}
          disabled={!canEdit || change.isPending}
          aria-labelledby={`${labelId}-auto`}
          onCheckedChange={(checked) => change.mutate({ id: rule.id, action: checked ? "conciliar_automatico" : "sugerir" })}
        />
        <div className="space-y-0.5">
          <p id={`${labelId}-auto`} className="text-sm font-medium text-foreground">Conciliar sozinho</p>
          <p className="text-xs text-muted-foreground">
            {auto
              ? "Linhas novas que casam com esta regra são conciliadas na hora, sem você confirmar. Cada uma fica na aba “Conciliadas”, marcada como automática, e dá para desfazer."
              : "Desligado: a regra só sugere. Você confirma cada linha."}
          </p>
        </div>
      </div>
      <InlineError>{change.isError ? errorMessage(change.error) : deactivate.isError ? errorMessage(deactivate.error) : null}</InlineError>
    </li>
  );
}

export interface RulesPanelProps {
  accounts: readonly BankAccountOption[];
}

/** Aba "Regras": o que o DZ23 aprendeu com “Lembrar para as próximas”. Ligar "Conciliar sozinho" ou desativar. */
export function RulesPanel({ accounts }: RulesPanelProps) {
  const { can } = useAccess();
  const rules = useRules();
  const categories = useCategoryOptions();
  const canSeeCategories = useCanSeeCategories();
  const canEdit = can("reconciliation", "edit");
  const categoryNames = new Map((categories.data ?? []).map((category) => [category.id.toLowerCase(), category.name]));
  const accountNames = new Map(accounts.map((account) => [account.id.toLowerCase(), account.name]));

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Regras nascem quando você marca “Lembrar para as próximas” ao criar um lançamento. Elas só sugerem, a menos que você ligue “Conciliar sozinho”.
      </p>
      {canSeeCategories ? null : <RestrictedNote what="você não vê as categorias do financeiro, então as regras aparecem sem o nome da categoria" />}
      <ScreenBody
        query={rules}
        isEmpty={(data) => (data as unknown[]).length === 0}
        empty={{ title: "Nenhuma regra ainda", description: "Ao criar um lançamento a partir de uma linha do extrato, marque “Lembrar para as próximas” e a regra aparece aqui." }}
        loadingTitle="Carregando as regras…"
      >
        <ul className="space-y-3" aria-label="Regras de conciliação">
          {(rules.data ?? []).map((rule) => (
            <RuleItem
              key={rule.id}
              rule={rule}
              canEdit={canEdit}
              categoryName={categoryNames.get(rule.categoryId.toLowerCase()) ?? null}
              accountName={rule.bankAccountId ? accountNames.get(rule.bankAccountId.toLowerCase()) ?? null : null}
            />
          ))}
        </ul>
      </ScreenBody>
    </div>
  );
}
