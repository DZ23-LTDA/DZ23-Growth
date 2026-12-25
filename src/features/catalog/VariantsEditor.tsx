import { useId, useState, type KeyboardEvent } from "react";
import { Plus, Trash2, X } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { buildVariantGrid, describedBy, splitAttributeValues, type AttributeDraft, type VariantRow } from "./catalog-form";
import { FieldError } from "./fields";

export interface VariantsEditorProps {
  baseSku: string;
  attributes: AttributeDraft[];
  variants: VariantRow[];
  /** Erros por campo ("variants.0.sku", "variants"). */
  errors: Record<string, string>;
  onChange: (next: { attributes: AttributeDraft[]; variants: VariantRow[] }) => void;
}

const MAX_ATTRIBUTES = 3;

/**
 * F2-G2 — variações do produto. A pessoa digita os atributos (Tamanho, Cor) e os valores separados
 * por vírgula, Tab ou Enter (como na Conta Azul); a grade com todas as combinações sai sozinha, cada
 * uma com SKU sugerido, GTIN e preço próprio opcional.
 */
export function VariantsEditor({ baseSku, attributes, variants, errors, onChange }: VariantsEditorProps) {
  const baseId = useId();
  const [pending, setPending] = useState<Record<number, string>>({});

  const update = (nextAttributes: AttributeDraft[]) => {
    onChange({ attributes: nextAttributes, variants: buildVariantGrid(nextAttributes, variants, baseSku) });
  };

  const commitValues = (index: number) => {
    const text = pending[index] ?? "";
    const parts = splitAttributeValues(text);
    setPending((current) => ({ ...current, [index]: "" }));
    if (parts.length === 0) return;
    const attribute = attributes[index];
    if (!attribute) return;
    const known = new Set(attribute.values.map((value) => value.toLowerCase()));
    const values = [...attribute.values, ...parts.filter((value) => !known.has(value.toLowerCase()))];
    update(attributes.map((entry, i) => (i === index ? { ...entry, values } : entry)));
  };

  const onValuesKey = (index: number) => (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commitValues(index);
    }
  };

  const updateVariant = (index: number, patch: Partial<VariantRow>) => {
    onChange({ attributes, variants: variants.map((variant, i) => (i === index ? { ...variant, ...patch } : variant)) });
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Digite o atributo (ex.: Tamanho) e os valores separados por vírgula, Tab ou Enter (ex.: P, M, G).
      </p>
      {attributes.map((attribute, index) => {
        const label = attribute.name.trim() || `atributo ${index + 1}`;
        return (
          <fieldset key={index} className="space-y-2 rounded-lg border border-border p-3">
            <legend className="px-1 text-sm font-medium">Atributo {index + 1}</legend>
            <div className="flex items-end gap-2">
              <Field label={`Nome do atributo ${index + 1}`} className="flex-1">
                <Input
                  value={attribute.name}
                  maxLength={60}
                  placeholder="Ex.: Tamanho"
                  onChange={(event) => update(attributes.map((entry, i) => (i === index ? { ...entry, name: event.target.value } : entry)))}
                />
              </Field>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={`Remover atributo ${label}`}
                onClick={() => {
                  setPending({});
                  update(attributes.filter((_, i) => i !== index));
                }}
              >
                <Trash2 className="size-4" aria-hidden="true" />
              </Button>
            </div>
            <Field label={`Valores de ${label}`}>
              <Input
                value={pending[index] ?? ""}
                placeholder="Ex.: P, M, G"
                onChange={(event) => setPending((current) => ({ ...current, [index]: event.target.value }))}
                onKeyDown={onValuesKey(index)}
                onBlur={() => commitValues(index)}
                onPaste={(event) => {
                  // Colar uma coluna da planilha (valores separados por Tab ou linha) já vira valores.
                  const text = event.clipboardData.getData("text");
                  if (/[\t\n]/u.test(text)) {
                    event.preventDefault();
                    setPending((current) => ({ ...current, [index]: `${current[index] ?? ""}${text}` }));
                  }
                }}
              />
            </Field>
            {attribute.values.length > 0 ? (
              <ul aria-label={`Valores de ${label} adicionados`} className="flex flex-wrap gap-1.5">
                {attribute.values.map((value) => (
                  <li key={value} className="inline-flex items-center gap-1 rounded-full border border-border bg-muted px-2.5 py-0.5 text-sm">
                    {value}
                    <button
                      type="button"
                      aria-label={`Remover valor ${value} de ${label}`}
                      className="inline-flex size-[24px] cursor-pointer items-center justify-center rounded-full hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => update(attributes.map((entry, i) => (i === index ? { ...entry, values: entry.values.filter((item) => item !== value) } : entry)))}
                    >
                      <X className="size-3.5" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </fieldset>
        );
      })}
      {attributes.length < MAX_ATTRIBUTES ? (
        <Button type="button" variant="outline" size="sm" onClick={() => update([...attributes, { name: "", values: [] }])}>
          <Plus className="mr-1 size-4" aria-hidden="true" />
          Adicionar atributo
        </Button>
      ) : null}
      <FieldError id={`${baseId}-variants`} message={errors.variants} />

      {variants.length > 0 ? (
        <section aria-labelledby={`${baseId}-grade`} className="space-y-2">
          <h3 id={`${baseId}-grade`} className="text-sm font-medium">
            {variants.length === 1 ? "1 variação" : `${variants.length} variações`}
          </h3>
          <ul aria-label="Variações" className="space-y-2">
            {variants.map((variant, index) => {
              const name = Object.values(variant.attributes).join(" / ");
              const skuError = errors[`variants.${index}.sku`];
              const gtinError = errors[`variants.${index}.gtin`];
              const priceError = errors[`variants.${index}.salePriceCents`];
              const ids = { sku: `${baseId}-v${index}-sku-erro`, gtin: `${baseId}-v${index}-gtin-erro`, price: `${baseId}-v${index}-preco-erro` };
              return (
                <li key={variant.key} className="space-y-2 rounded-lg border border-border p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium">{name}</span>
                    <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="size-4 cursor-pointer accent-primary"
                        checked={variant.active}
                        onChange={(event) => updateVariant(index, { active: event.target.checked })}
                      />
                      Ativa
                    </label>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-3">
                    <div className="space-y-1">
                      <Field label={`SKU de ${name}`} labelClassName="text-xs">
                        <Input
                          value={variant.sku}
                          maxLength={60}
                          aria-invalid={skuError ? true : undefined}
                          aria-describedby={describedBy(skuError && ids.sku)}
                          onChange={(event) => updateVariant(index, { sku: event.target.value })}
                        />
                      </Field>
                      <FieldError id={ids.sku} message={skuError} />
                    </div>
                    <div className="space-y-1">
                      <Field label={`GTIN de ${name}`} labelClassName="text-xs">
                        <Input
                          value={variant.gtin}
                          inputMode="numeric"
                          maxLength={14}
                          placeholder="Código de barras"
                          aria-invalid={gtinError ? true : undefined}
                          aria-describedby={describedBy(gtinError && ids.gtin)}
                          onChange={(event) => updateVariant(index, { gtin: event.target.value })}
                        />
                      </Field>
                      <FieldError id={ids.gtin} message={gtinError} />
                    </div>
                    <div className="space-y-1">
                      <Field label={`Preço de ${name}`} labelClassName="text-xs">
                        <Input
                          value={variant.price}
                          inputMode="decimal"
                          placeholder="Igual ao do item"
                          aria-invalid={priceError ? true : undefined}
                          aria-describedby={describedBy(priceError && ids.price)}
                          onChange={(event) => updateVariant(index, { price: event.target.value })}
                        />
                      </Field>
                      <FieldError id={ids.price} message={priceError} />
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
