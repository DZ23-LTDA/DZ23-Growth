import { useEffect, useId, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatBRL, fromCents } from "@/lib/money";

import { getCatalogItem, type CatalogItem, type KitPricing } from "./api";
import { centsToInput, describedBy, kitTotalCents, moneyInputToCents, normalizeQuantity, type KitRow } from "./catalog-form";
import { FieldError } from "./fields";
import { useCatalogCompanyId, useCatalogItems } from "./hooks";
import { catalogKeys } from "./keys";

export interface KitEditorProps {
  /** Id do próprio kit (edição): ele não pode entrar como componente. */
  selfId?: string;
  pricing: KitPricing;
  components: KitRow[];
  errors: Record<string, string>;
  onChange: (next: { pricing: KitPricing; components: KitRow[] }) => void;
}

const SEARCH_DELAY_MS = 300;

/**
 * F2-G2 — composição do kit: componentes (produtos e serviços; kit dentro de kit não), quantidade,
 * preço de cada um no kit e o total. "Soma" = o preço do kit é a soma (e acompanha o reajuste dos
 * itens, F2-FIX2); "fixo" = a pessoa define o preço do kit no campo de preço.
 */
export function KitEditor({ selfId, pricing, components, errors, onChange }: KitEditorProps) {
  const baseId = useId();
  const companyId = useCatalogCompanyId();
  const [query, setQuery] = useState("");
  const [term, setTerm] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(query.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query]);

  const search = useCatalogItems({ q: term, type: ["produto", "servico"], active: true, pageSize: 8 }, { enabled: term.length >= 2 });
  const results = term.length >= 2 ? (search.data?.items ?? []) : [];

  // Na edição o item não traz o nome dos componentes: busca cada um (cache por item).
  const missingNames = components.filter((row) => !row.componentName).map((row) => row.componentItemId);
  const names = useQueries({
    queries: missingNames.map((id) => ({
      queryKey: catalogKeys.item(companyId, id),
      queryFn: () => getCatalogItem(id),
      staleTime: 60_000,
    })),
  });
  const nameOf = (row: KitRow) => {
    if (row.componentName) return row.componentName;
    const index = missingNames.indexOf(row.componentItemId);
    return names[index]?.data?.item.name ?? "Item do catálogo";
  };

  const add = (candidate: CatalogItem) => {
    if (candidate.id === selfId) {
      setNotice("O kit não pode conter ele mesmo.");
      return;
    }
    if (candidate.type === "kit") {
      setNotice("Kit não entra dentro de outro kit. Adicione os itens dele.");
      return;
    }
    if (components.some((row) => row.componentItemId === candidate.id)) {
      setNotice(`${candidate.name} já está no kit. Ajuste a quantidade.`);
      return;
    }
    setNotice(null);
    onChange({
      pricing,
      components: [...components, {
        key: `${candidate.id}-${Date.now()}`,
        componentItemId: candidate.id,
        componentName: candidate.name,
        quantity: "1",
        unitPrice: centsToInput(candidate.salePriceCents),
      }],
    });
  };

  const updateRow = (index: number, patch: Partial<KitRow>) => {
    onChange({ pricing, components: components.map((row, i) => (i === index ? { ...row, ...patch } : row)) });
  };

  const total = kitTotalCents(components);

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Como o preço do kit é calculado</legend>
        {([
          ["soma", "Soma dos itens", "O preço do kit é a soma de quantidade × preço no kit e acompanha o reajuste dos itens."],
          ["fixo", "Preço fixo", "Você define o preço do kit no campo Preço de venda."],
        ] as const).map(([value, label, help]) => (
          <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md border border-border p-2 text-sm has-[:checked]:border-primary">
            <input
              type="radio"
              name={`${baseId}-pricing`}
              value={value}
              className="mt-0.5 size-4 cursor-pointer accent-primary"
              checked={pricing === value}
              onChange={() => onChange({ pricing: value, components })}
            />
            <span>
              <span className="font-medium">{label}</span>
              <span className="block text-xs text-muted-foreground">{help}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <div className="space-y-2">
        <Field label="Buscar produto ou serviço para o kit">
          <Input value={query} autoComplete="off" placeholder="Nome, código ou NCM" onChange={(event) => setQuery(event.target.value)} />
        </Field>
        {notice ? <p role="alert" className="text-sm font-medium text-danger">{notice}</p> : null}
        {term.length >= 2 ? (
          <p role="status" aria-live="polite" className="text-xs text-muted-foreground">
            {search.isFetching
              ? "Buscando…"
              : search.isError
                ? "Não foi possível buscar agora. Tente de novo."
                : results.length === 0
                  ? "Nenhum produto ou serviço ativo encontrado."
                  : `${results.length} encontrado(s).`}
          </p>
        ) : null}
        {results.length > 0 && !search.isFetching ? (
          <ul aria-label="Resultados para o kit" className="max-h-56 overflow-y-auto rounded-md border border-border">
            {results.map((candidate) => (
              <li key={candidate.id} className="border-b border-border last:border-0">
                <button
                  type="button"
                  aria-label={`Adicionar ${candidate.name} (${candidate.sku}) ao kit`}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => add(candidate)}
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{candidate.name}</span>
                    <span className="block text-xs text-muted-foreground">{candidate.sku} · {formatBRL(fromCents(candidate.salePriceCents))}</span>
                  </span>
                  <Plus className="size-4 shrink-0" aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {components.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground">
          Adicione ao menos um item ao kit.
        </p>
      ) : (
        <ul aria-label="Itens do kit" className="space-y-2">
          {components.map((row, index) => {
            const name = nameOf(row);
            const prefix = `kit.components.${index}`;
            const quantity = normalizeQuantity(row.quantity);
            const unit = moneyInputToCents(row.unitPrice);
            const subtotal = quantity !== null && typeof unit === "number" ? kitTotalCents([row]) : null;
            const ids = { qty: `${baseId}-${index}-qtd`, price: `${baseId}-${index}-preco`, item: `${baseId}-${index}-item` };
            const itemError = errors[`${prefix}.componentItemId`];
            const qtyError = errors[`${prefix}.quantity`];
            const priceError = errors[`${prefix}.unitPriceCents`];
            return (
              <li key={row.key} className="space-y-2 rounded-lg border border-border p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate font-medium">{name}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={`Remover ${name} do kit`}
                    onClick={() => onChange({ pricing, components: components.filter((_, i) => i !== index) })}
                  >
                    <Trash2 className="size-4" aria-hidden="true" />
                  </Button>
                </div>
                <FieldError id={ids.item} message={itemError} />
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Field label={`Quantidade de ${name}`} labelClassName="text-xs">
                      <Input
                        value={row.quantity}
                        inputMode="decimal"
                        aria-invalid={qtyError ? true : undefined}
                        aria-describedby={describedBy(qtyError && ids.qty)}
                        onChange={(event) => updateRow(index, { quantity: event.target.value })}
                      />
                    </Field>
                    <FieldError id={ids.qty} message={qtyError} />
                  </div>
                  <div className="space-y-1">
                    <Field label={`Preço no kit de ${name}`} labelClassName="text-xs">
                      <Input
                        value={row.unitPrice}
                        inputMode="decimal"
                        aria-invalid={priceError ? true : undefined}
                        aria-describedby={describedBy(priceError && ids.price)}
                        onChange={(event) => updateRow(index, { unitPrice: event.target.value })}
                      />
                    </Field>
                    <FieldError id={ids.price} message={priceError} />
                  </div>
                  <p className="col-span-2 self-end text-sm sm:col-span-1 sm:text-right">
                    <span className="block text-xs text-muted-foreground">Subtotal</span>
                    <span className="font-medium tabular-nums">{subtotal === null ? "—" : formatBRL(fromCents(subtotal))}</span>
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <FieldError id={`${baseId}-kit`} message={errors.kit} />

      <div className="flex items-baseline justify-between rounded-md bg-muted px-3 py-2">
        <span className="text-sm font-medium">{pricing === "soma" ? "Total do kit" : "Soma dos itens (referência)"}</span>
        <span data-testid="kit-total" className="text-lg font-semibold tabular-nums">{formatBRL(fromCents(total))}</span>
      </div>
    </div>
  );
}
