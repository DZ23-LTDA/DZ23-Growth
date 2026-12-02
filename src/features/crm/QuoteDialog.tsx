import { useMutation } from "@tanstack/react-query";
import { Loader2, Trash2 } from "lucide-react";
import { useId, useRef, useState } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { CatalogItem } from "@/features/catalog/api";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";
import { CatalogItemSearch } from "@/features/pricing/pricing-ui";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { crmErrorInfo, normalizeQuantity, quoteOpportunity, type CreatedQuote, type CrmOpportunity, type QuoteItemBody } from "./api";
import { CrmDialog } from "./CrmDialog";
import { formatMoneyCents } from "./format";

export interface QuoteDialogProps {
  opportunity: CrmOpportunity;
  onClose: () => void;
  /** Orçamento criado (ou o já vinculado, na repetição): quem chama abre o orçamento. */
  onCreated: (quote: CreatedQuote, opportunity: CrmOpportunity) => void;
}

interface Line {
  item: CatalogItem;
  quantity: string;
  variantId: string;
}

function variantLabel(variant: CatalogItem["variants"][number]): string {
  const attributes = Object.values(variant.attributes).filter(Boolean).join(" / ");
  return attributes ? `${attributes} (${variant.sku})` : variant.sku;
}

/**
 * F2-G10 — "Gerar orçamento" a partir da oportunidade. A C7 exige cliente vinculado (conferido
 * antes de abrir) e ao menos um item; o preço sai da tabela do cliente no servidor (C4), por isso a
 * tela mostra só o preço de catálogo como referência. O cliente e o vendedor vêm da oportunidade.
 * Depois de gerar, o orçamento abre na tela de vendas para completar parcelas, frete e envio.
 */
export function QuoteDialog({ opportunity, onClose, onCreated }: QuoteDialogProps) {
  const baseId = useId();
  const [lines, setLines] = useState<Line[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState<string | null>(null);
  const keeper = useRef(createIdempotencyKeeper("orcamento-funil"));
  const containerRef = useRef<HTMLDivElement>(null);
  const create = useMutation({
    mutationFn: (input: { items: QuoteItemBody[]; key: string }) => quoteOpportunity(opportunity.id, { idempotencyKey: input.key, items: input.items }),
  });

  const focusFirstInvalid = () => {
    window.setTimeout(() => containerRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(), 0);
  };

  const add = (item: CatalogItem) => {
    setLines((current) => (current.some((line) => line.item.id === item.id) ? current : [...current, { item, quantity: "1", variantId: "" }]));
    setErrors((current) => {
      const next = { ...current };
      delete next.items;
      return next;
    });
  };

  const update = (itemId: string, change: Partial<Line>) => {
    setLines((current) => current.map((line) => (line.item.id === itemId ? { ...line, ...change } : line)));
    setErrors((current) => {
      const next = { ...current };
      delete next[`quantity:${itemId}`];
      delete next[`variant:${itemId}`];
      return next;
    });
  };

  const submit = async () => {
    setProblem(null);
    const found: Record<string, string> = {};
    if (lines.length === 0) found.items = "Inclua ao menos um produto ou serviço do catálogo para gerar o orçamento.";
    const items: QuoteItemBody[] = [];
    for (const line of lines) {
      const quantity = normalizeQuantity(line.quantity);
      if (!quantity) found[`quantity:${line.item.id}`] = "Digite uma quantidade maior que zero (ex.: 1 ou 2,5).";
      const activeVariants = line.item.variants.filter((variant) => variant.active);
      if (activeVariants.length > 0 && !line.variantId) found[`variant:${line.item.id}`] = "Escolha a variação deste item.";
      if (quantity) items.push({ itemId: line.item.id, ...(line.variantId ? { variantId: line.variantId } : {}), quantity });
    }
    if (Object.keys(found).length > 0) {
      setErrors(found);
      focusFirstInvalid();
      return;
    }
    try {
      const fingerprint = JSON.stringify(items);
      const result = await create.mutateAsync({ items, key: keeper.current.keyFor(fingerprint) });
      keeper.current.reset();
      onCreated(result.quote, result.opportunity);
    } catch (error) {
      const info = crmErrorInfo(error);
      setProblem(info.message);
    }
  };

  const footer = (
    <>
      <Button type="button" variant="ghost" disabled={create.isPending} onClick={onClose}>Cancelar</Button>
      <Button type="button" disabled={create.isPending} onClick={() => void submit()}>
        {create.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Gerar orçamento
      </Button>
    </>
  );

  return (
    <CrmDialog
      open
      onOpenChange={(next) => (next || create.isPending ? undefined : onClose())}
      title={`Gerar orçamento de “${opportunity.title}”`}
      description="Cliente e vendedor vêm da oportunidade. O preço segue a tabela do cliente; depois você completa parcelas, frete e envio na tela de vendas."
      footer={footer}
    >
      <div ref={containerRef} className="space-y-4">
        {problem ? <p role="alert" className="rounded-md border border-danger/40 bg-danger/10 p-3 text-sm text-danger">{problem}</p> : null}
        <CatalogItemSearch actionLabel="Adicionar" onPick={add} exclude={new Set(lines.map((line) => line.item.id))} error={errors.items} />
        {lines.length > 0 ? (
          <ul className="divide-y divide-border rounded-md border border-border" aria-label="Itens do orçamento">
            {lines.map((line) => {
              const quantityId = `${baseId}-qtd-${line.item.id}`;
              const variantId = `${baseId}-var-${line.item.id}`;
              const quantityError = errors[`quantity:${line.item.id}`];
              const variantError = errors[`variant:${line.item.id}`];
              const activeVariants = line.item.variants.filter((variant) => variant.active);
              return (
                <li key={line.item.id} className="space-y-2 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-foreground">{line.item.name}</span>
                      <span className="block text-xs text-muted-foreground">{`Preço de catálogo ${formatMoneyCents(line.item.salePriceCents)} / ${line.item.unit}`}</span>
                    </span>
                    <Button type="button" size="icon" variant="ghost" aria-label={`Tirar ${line.item.name}`} onClick={() => setLines((current) => current.filter((candidate) => candidate.item.id !== line.item.id))}>
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Field label={`Quantidade de ${line.item.name}`} id={quantityId}>
                        <Input
                          id={quantityId}
                          inputMode="decimal"
                          value={line.quantity}
                          aria-invalid={quantityError ? true : undefined}
                          aria-describedby={describedBy(quantityError && `${quantityId}-erro`)}
                          onChange={(event) => update(line.item.id, { quantity: event.target.value })}
                        />
                      </Field>
                      <FieldError id={`${quantityId}-erro`} message={quantityError} />
                    </div>
                    {activeVariants.length > 0 ? (
                      <div className="space-y-1">
                        <Field label={`Variação de ${line.item.name}`} id={variantId}>
                          <NativeSelect
                            id={variantId}
                            value={line.variantId}
                            aria-invalid={variantError ? true : undefined}
                            aria-describedby={describedBy(variantError && `${variantId}-erro`)}
                            onChange={(event) => update(line.item.id, { variantId: event.target.value })}
                          >
                            <option value="">Escolha…</option>
                            {activeVariants.map((variant) => (
                              <option key={variant.id} value={variant.id}>{variantLabel(variant)}</option>
                            ))}
                          </NativeSelect>
                        </Field>
                        <FieldError id={`${variantId}-erro`} message={variantError} />
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
    </CrmDialog>
  );
}
