import { useId } from "react";

import { cn } from "@/lib/utils";

import { BASIS_PERIOD_TEXT, type DatasetSummary } from "./api-builder";

const MODULE_LABELS: Readonly<Record<string, string>> = {
  vendas: "Vendas", financeiro: "Financeiro", estoque: "Estoque", compras: "Compras", contratos: "Contratos",
};

/**
 * Escolha do conjunto de dados do relatório personalizado. A lista é a do SERVIDOR (só os conjuntos que o perfil usa e cujo módulo está
 * ligado na empresa): a tela não conhece conjunto nenhum de cabeça, então um conjunto que o servidor não liberou nunca aparece.
 */
export function DatasetPicker({ datasets, value, onChange, disabled = false }: { datasets: readonly DatasetSummary[]; value: string; onChange: (key: string) => void; disabled?: boolean }) {
  const legendId = useId();
  const groupName = useId();
  if (datasets.length === 0) {
    return (
      <div className="space-y-1 rounded-lg border p-4 text-sm">
        <p className="font-medium text-foreground">Nenhum conjunto de dados disponível para o seu perfil.</p>
        <p className="text-muted-foreground">Os conjuntos aparecem quando o módulo está ligado na empresa e o seu perfil tem acesso a ele. Peça a quem administra a empresa.</p>
      </div>
    );
  }
  return (
    <div role="radiogroup" aria-labelledby={legendId} className="space-y-2">
      <p id={legendId} className="text-sm font-medium text-foreground">Conjunto de dados</p>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {datasets.map((dataset) => {
          const id = `${groupName}-${dataset.key}`;
          const checked = dataset.key === value;
          return (
            <label key={dataset.key} htmlFor={id}
              className={cn("flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm focus-within:ring-2 focus-within:ring-ring", checked ? "border-primary bg-primary/5" : "bg-card", disabled && "cursor-not-allowed opacity-60")}>
              <input id={id} type="radio" name={groupName} value={dataset.key} checked={checked} disabled={disabled} className="mt-1 h-4 w-4 shrink-0" onChange={() => onChange(dataset.key)} />
              <span className="min-w-0 space-y-0.5">
                <span className="block font-medium text-foreground">{dataset.label}</span>
                <span className="block text-xs text-muted-foreground">
                  {MODULE_LABELS[dataset.module] ?? dataset.module} · {BASIS_PERIOD_TEXT[dataset.periodBasis] ?? dataset.periodBasis}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}
