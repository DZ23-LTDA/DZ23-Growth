import { Plus, Trash2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RestrictedField } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { SearchPicker } from "@/features/sales/SearchPicker";

import { brl, centsToField } from "./format";
import { usePartSearch, useServiceSearch, type CatalogOption } from "./hooks";
import { emptyDraft, type ItemDraft, type ItemProblems } from "./item-drafts";

export interface ServiceOrderItemsProps {
  drafts: ItemDraft[];
  onChange: (drafts: ItemDraft[]) => void;
  problems: ReadonlyMap<string, ItemProblems>;
}

/** Campos que mudam o total da linha: mexer neles deixa o total salvo desatualizado até o servidor recalcular. */
const PRICED_FIELDS = ["kind", "productId", "quantity", "unitPrice", "discount"] as const;

/**
 * F5-E5 — itens da OS no formulário. Serviço e peça SEMPRE saem do catálogo (o faturamento e a nota exigem o serviço do catálogo;
 * a reserva e a baixa de estoque exigem o produto da peça). O total de cada linha salva é o do servidor: linha nova ou alterada
 * mostra "recalculado ao salvar" em vez de um total velho (o navegador não refaz a conta).
 */
export function ServiceOrderItems({ drafts, onChange, problems }: ServiceOrderItemsProps) {
  const { can } = useAccess();
  const update = (key: string, patch: Partial<ItemDraft>) =>
    onChange(drafts.map((draft) => {
      if (draft.key !== key) return draft;
      const priced = PRICED_FIELDS.some((field) => field in patch && patch[field] !== draft[field]);
      return { ...draft, ...patch, ...(priced ? { serverTotalCents: null } : {}) };
    }));
  const remove = (key: string) => onChange(drafts.filter((draft) => draft.key !== key));

  return (
    <div className="space-y-3">
      {drafts.length === 0 ? <p className="text-sm text-muted-foreground">Nenhum item ainda. Inclua o serviço e as peças que vão na OS.</p> : null}
      <ul aria-label="Itens da OS" className="space-y-3">
        {drafts.map((draft, index) => {
          const issue = problems.get(draft.key) ?? {};
          if (draft.generated) {
            return (
              <li key={draft.key}>
                <fieldset className="space-y-1 rounded-lg border border-border p-3">
                  <legend className="px-1 text-sm font-medium">{`Item ${index + 1} — mão de obra`}</legend>
                  <p className="text-sm">{draft.description}</p>
                  <p className="text-xs text-muted-foreground">Lançada pelo apontamento de horas; para mudar, use Mão de obra na OS.</p>
                  <p className="text-sm font-semibold tabular-nums">{brl(draft.generated.totalCents)}</p>
                </fieldset>
              </li>
            );
          }
          const isService = draft.kind === "servico";
          return (
            <li key={draft.key}>
              <fieldset className="space-y-3 rounded-lg border border-border p-3">
                <legend className="px-1 text-sm font-medium">{`Item ${index + 1}`}</legend>
                <Field label="Tipo do item" id={`${draft.key}-tipo`}>
                  <select
                    id={`${draft.key}-tipo`}
                    className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm"
                    value={draft.kind}
                    onChange={(event) => update(draft.key, { kind: event.target.value === "peca" ? "peca" : "servico", productId: null, productName: "", description: "", unitPrice: "", discount: "" })}
                  >
                    <option value="servico">Serviço</option>
                    <option value="peca">Peça</option>
                  </select>
                </Field>
                {can("products") ? <SearchPicker
                  key={draft.kind}
                  label={isService ? "Serviço do catálogo" : "Peça do catálogo"}
                  value={draft.productName}
                  chosen={draft.productId !== null}
                  onChange={(text) => update(draft.key, { productName: text, productId: null })}
                  useResults={isService ? useServiceSearch : usePartSearch}
                  listLabel={isService ? "Serviços encontrados" : "Peças encontradas"}
                  placeholder="Digite o nome ou o código"
                  {...(issue.product ? { error: issue.product } : {})}
                  onPick={(option) => {
                    const picked = option as CatalogOption;
                    update(draft.key, {
                      productId: picked.id, productName: picked.label,
                      description: draft.description.trim() === "" ? picked.label : draft.description,
                      unitPrice: draft.unitPrice.trim() === "" ? centsToField(picked.salePriceCents) : draft.unitPrice,
                    });
                  }}
                /> : <RestrictedField label={isService ? "Serviço do catálogo" : "Peça do catálogo"} what={draft.productId ? "você não vê os produtos e serviços; o deste item fica como está" : "você não vê os produtos e serviços, e o item precisa de um"} error={issue.product} />}
                <Field label="Descrição">
                  <Input value={draft.description} maxLength={500} aria-invalid={issue.description ? true : undefined} onChange={(event) => update(draft.key, { description: event.target.value })} />
                </Field>
                {issue.description ? <p className="text-sm text-danger">{issue.description}</p> : null}
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label="Quantidade">
                    <Input inputMode="decimal" value={draft.quantity} aria-invalid={issue.quantity ? true : undefined} onChange={(event) => update(draft.key, { quantity: event.target.value })} />
                  </Field>
                  <Field label="Valor unitário">
                    <Input inputMode="decimal" value={draft.unitPrice} placeholder="0,00" aria-invalid={issue.unitPrice ? true : undefined} onChange={(event) => update(draft.key, { unitPrice: event.target.value })} />
                  </Field>
                  <Field label="Desconto">
                    <Input inputMode="decimal" value={draft.discount} placeholder="0,00" aria-invalid={issue.discount ? true : undefined} onChange={(event) => update(draft.key, { discount: event.target.value })} />
                  </Field>
                </div>
                {issue.quantity ? <p className="text-sm text-danger">{issue.quantity}</p> : null}
                {issue.unitPrice ? <p className="text-sm text-danger">{issue.unitPrice}</p> : null}
                {issue.discount ? <p className="text-sm text-danger">{issue.discount}</p> : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-sm text-muted-foreground">
                    {draft.serverTotalCents !== null
                      ? <>Total da linha: <span className="font-semibold tabular-nums text-foreground">{brl(draft.serverTotalCents)}</span></>
                      : draft.id
                        ? "Total da linha recalculado ao salvar."
                        : "O total da linha aparece depois de salvar."}
                  </p>
                  <Button type="button" variant="ghost" size="sm" className="min-h-9" aria-label={`Remover item ${index + 1}`} onClick={() => remove(draft.key)}>
                    <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
                    Remover
                  </Button>
                </div>
              </fieldset>
            </li>
          );
        })}
      </ul>
      <Button type="button" variant="outline" onClick={() => onChange([...drafts, emptyDraft()])}>
        <Plus className="mr-1.5 size-4" aria-hidden="true" />
        Adicionar item
      </Button>
    </div>
  );
}
