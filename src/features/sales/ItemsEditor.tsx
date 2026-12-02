import { useId, useMemo, useRef } from "react";
import { PackagePlus, Plus, Trash2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import type { SellableItem } from "./api";
import { useSellableItemSearch } from "./hooks";
import { brl, parseMoneyCents, type FormLine, type ItemLine } from "./sales-form.schema";
import { SearchPicker, type SearchPickerOption } from "./SearchPicker";

export interface ItemsEditorProps {
  items: readonly ItemLine[];
  lines: readonly FormLine[];
  errors: Record<string, string>;
  /** Mostra custo e margem (só para quem tem products.edit). */
  showCost: boolean;
  /** Pode cadastrar item no catálogo sem sair do formulário (products.create). */
  canCreateItem: boolean;
  /** Variações do item escolhido, por linha (vêm do catálogo na hora da escolha). */
  variantsByLine: Readonly<Record<string, SellableItem["variants"]>>;
  sourceLabel: (line: ItemLine) => string | null;
  onAdd: () => void;
  onRemove: (key: string) => void;
  onPatch: (key: string, patch: Partial<ItemLine>) => void;
  onPick: (key: string, item: SellableItem) => void;
  onVariant: (key: string, variantId: string) => void;
  onCreateItem: (key: string, name: string) => void;
  creatingItem: boolean;
}

/** "Margem 50,0 %": (preço − custo) ÷ preço, uma casa. */
function marginText(unitCents: number, costCents: number): string {
  if (unitCents <= 0) return "Margem —";
  const margin = ((unitCents - costCents) * 100) / unitCents;
  return `Margem ${margin.toFixed(1).replace(".", ",")} %`;
}

/**
 * F2-G3 — itens do documento em cartões (uma coluna em 390 px; uma linha em telas largas): item do
 * catálogo com busca e "cadastrar novo", variação, quantidade, preço (resolvido pela tabela),
 * desconto da linha e total; custo e margem só para quem edita produtos.
 */
export function ItemsEditor(props: ItemsEditorProps) {
  const { items, lines, errors, onAdd } = props;
  return (
    <div className="space-y-3">
      {items.length > 0 ? (
        <ul aria-label="Itens" className="space-y-3">
          {items.map((item, index) => (
            <ItemRow key={item.key} {...props} item={item} index={index} line={lines[index]} />
          ))}
        </ul>
      ) : (
        <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
          Nenhum item ainda. Adicione produtos ou serviços do catálogo.
        </p>
      )}
      <FieldError id="itens-erro" message={errors.items} />
      <Button type="button" variant="outline" onClick={onAdd}>
        <Plus className="mr-2 size-4" aria-hidden="true" />
        Adicionar item
      </Button>
    </div>
  );
}

function ItemRow({ item, index, line, errors, showCost, canCreateItem, variantsByLine, sourceLabel, onRemove, onPatch, onPick, onVariant, onCreateItem, creatingItem }: ItemsEditorProps & { item: ItemLine; index: number; line?: FormLine }) {
  const baseId = useId();
  const n = index + 1;
  const found = useRef(new Map<string, SellableItem>());
  const variants = variantsByLine[item.key] ?? [];
  const source = sourceLabel(item);
  const unitCents = parseMoneyCents(item.unitPrice) ?? 0;

  const useResults = (term: string) => {
    // Hook chamado sempre na mesma ordem (o SearchPicker chama uma vez por render).
    const query = useSellableItemSearch(term);
    const data = useMemo(() => {
      if (!query.data) return undefined;
      return query.data.map((option): SearchPickerOption => {
        found.current.set(option.id, option);
        return { id: option.id, label: option.name, detail: `${option.sku} · ${brl(option.salePriceCents)}` };
      });
    }, [query.data]);
    return { data, isFetching: query.isFetching, isError: query.isError, isSuccess: query.isSuccess };
  };

  const err = (field: string) => errors[`items.${index}.${field}`];
  const ids = { quantity: `${baseId}-qtd-erro`, unitPrice: `${baseId}-preco-erro`, discount: `${baseId}-desc-erro`, variant: `${baseId}-var-erro` };

  return (
    <li className="rounded-lg border border-border bg-card p-3 shadow-sm">
      <div className="grid gap-3 md:grid-cols-12 md:items-start">
        <div className="md:col-span-5">
          <SearchPicker
            label={`Item ${n}`}
            value={item.description}
            chosen={Boolean(item.itemId)}
            placeholder="Nome ou código do produto ou serviço"
            listLabel={`Itens do catálogo encontrados para o item ${n}`}
            error={err("item")}
            useResults={useResults}
            onChange={(text) => onPatch(item.key, { description: text, itemId: "", variantId: "", priceSource: undefined, costCents: undefined })}
            onPick={(option) => {
              const chosen = found.current.get(option.id);
              if (chosen) onPick(item.key, chosen);
            }}
            createSlot={canCreateItem ? (term) => (
              <Button type="button" variant="ghost" size="sm" disabled={creatingItem} onClick={() => onCreateItem(item.key, term)}>
                <PackagePlus className="mr-2 size-4" aria-hidden="true" />
                Cadastrar “{term}” no catálogo
              </Button>
            ) : undefined}
          />
          {variants.length > 0 ? (
            <div className="mt-2 space-y-1">
              <Field label={`Variação do item ${n}`}>
                <NativeSelect
                  value={item.variantId}
                  aria-invalid={err("variant") ? true : undefined}
                  aria-describedby={describedBy(err("variant") && ids.variant)}
                  onChange={(event) => onVariant(item.key, event.target.value)}
                >
                  <option value="">Escolha a variação</option>
                  {variants.filter((variant) => variant.active).map((variant) => (
                    <option key={variant.id} value={variant.id}>{Object.values(variant.attributes).join(" / ")} ({variant.sku})</option>
                  ))}
                </NativeSelect>
              </Field>
              <FieldError id={ids.variant} message={err("variant")} />
            </div>
          ) : null}
          {source ? <p className="mt-1 text-xs text-muted-foreground">{source}</p> : null}
        </div>
        <div className="grid grid-cols-2 gap-3 md:col-span-6 md:grid-cols-3">
          <div className="space-y-1">
            <Field label={`Quantidade do item ${n}`} labelClassName="text-xs">
              <Input
                value={item.quantity}
                inputMode="decimal"
                aria-invalid={err("quantity") ? true : undefined}
                aria-describedby={describedBy(err("quantity") && ids.quantity)}
                onChange={(event) => onPatch(item.key, { quantity: event.target.value })}
              />
            </Field>
            <FieldError id={ids.quantity} message={err("quantity")} />
          </div>
          <div className="space-y-1">
            <Field label={`Preço unitário do item ${n}`} labelClassName="text-xs">
              <Input
                value={item.unitPrice}
                inputMode="decimal"
                placeholder="0,00"
                aria-invalid={err("unitPrice") ? true : undefined}
                aria-describedby={describedBy(err("unitPrice") && ids.unitPrice)}
                onChange={(event) => onPatch(item.key, { unitPrice: event.target.value, priceSource: "manual" })}
              />
            </Field>
            <FieldError id={ids.unitPrice} message={err("unitPrice")} />
          </div>
          <div className="col-span-2 space-y-1 md:col-span-1">
            <Field label={`Desconto do item ${n}`} labelClassName="text-xs">
              <Input
                value={item.discount}
                inputMode="decimal"
                placeholder="0,00"
                aria-invalid={err("discount") ? true : undefined}
                aria-describedby={describedBy(err("discount") && ids.discount)}
                onChange={(event) => onPatch(item.key, { discount: event.target.value })}
              />
            </Field>
            <FieldError id={ids.discount} message={err("discount")} />
          </div>
        </div>
        <div className="flex items-center justify-between gap-2 md:col-span-1 md:flex-col md:items-end">
          <p className="text-sm">
            <span className="sr-only">Total do item {n}: </span>
            <span className="font-semibold tabular-nums">{brl(line?.lineTotalCents ?? 0)}</span>
          </p>
          <Button type="button" variant="ghost" size="icon" aria-label={`Remover item ${n}`} onClick={() => onRemove(item.key)}>
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
      {showCost && item.costCents !== undefined && item.itemId ? (
        <p className="mt-2 text-xs text-muted-foreground">Custo {brl(item.costCents)} · {marginText(unitCents, item.costCents)}</p>
      ) : null}
    </li>
  );
}
