import { useId } from "react";
import { Plus, Trash2 } from "lucide-react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import type { FinanceCategory, FinanceCostCenter } from "./api";
import { brl } from "./format";
import {
  computeAllocations,
  emptyAllocationLine,
  MAX_ALLOCATION_LINES,
  type AllocationLine,
  type AllocationMode,
  type TitleFormErrors,
  type TitleFormValues,
} from "./title-form.schema";

export interface AllocationEditorProps {
  values: Pick<TitleFormValues, "split" | "allocMode" | "singleCategoryId" | "singleCostCenterId" | "lines">;
  totalCents: number;
  categories: readonly FinanceCategory[];
  costCenters: readonly FinanceCostCenter[];
  errors: TitleFormErrors;
  disabled?: boolean;
  /** Já tem pagamento ou veio de outro módulo: o rateio não muda mais. */
  disabledReason?: string;
  /** "Sugerido: Aluguel" (categoria que a pessoa mais usou). */
  suggestion?: string | null;
  onChange: (patch: Partial<TitleFormValues>) => void;
}

/**
 * F3-I1 — categoria e centro de custo do título. Com "Dividir entre categorias e centros", o valor é rateado por
 * valor ou por %: o percentual que fecha 100% reparte o total pelo maior resto (a soma sempre bate, igual ao
 * servidor); a diferença, quando houver, aparece em reais ou em %.
 */
export function AllocationEditor({ values, totalCents, categories, costCenters, errors, disabled, disabledReason, suggestion, onChange }: AllocationEditorProps) {
  const baseId = useId();
  const computed = computeAllocations(values as TitleFormValues, totalCents);
  const reasonId = `${baseId}-motivo`;

  const patchLine = (key: string, next: Partial<AllocationLine>) => onChange({ lines: values.lines.map((line) => (line.key === key ? { ...line, ...next } : line)) });
  const categoryOptions = (selected: string) => (
    <>
      <option value="">Escolha…</option>
      {categories.filter((category) => category.active || category.id === selected).map((category) => <option key={category.id} value={category.id}>{category.name}</option>)}
    </>
  );
  const centerOptions = (
    <>
      <option value="">Sem centro de custo</option>
      {costCenters.map((center) => <option key={center.id} value={center.id}>{center.name}</option>)}
    </>
  );

  return (
    <div className="space-y-3">
      {disabledReason ? <p id={reasonId} className="text-xs text-muted-foreground">{disabledReason}</p> : null}
      {!values.split ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Field label="Categoria">
              <NativeSelect
                value={values.singleCategoryId}
                disabled={disabled}
                aria-invalid={errors.singleCategoryId ? true : undefined}
                aria-describedby={describedBy(errors.singleCategoryId && `${baseId}-cat-erro`, disabledReason && reasonId)}
                onChange={(event) => onChange({ singleCategoryId: event.target.value })}
              >
                {categoryOptions(values.singleCategoryId)}
              </NativeSelect>
            </Field>
            {suggestion ? <p className="text-xs text-primary">{`Sugerido: ${suggestion}`}</p> : null}
            <FieldError id={`${baseId}-cat-erro`} message={errors.singleCategoryId} />
          </div>
          <Field label="Centro de custo">
            <NativeSelect value={values.singleCostCenterId} disabled={disabled} aria-describedby={describedBy(disabledReason && reasonId)} onChange={(event) => onChange({ singleCostCenterId: event.target.value })}>
              {centerOptions}
            </NativeSelect>
          </Field>
        </div>
      ) : (
        <div className="space-y-3">
          <fieldset className="space-y-2" disabled={disabled}>
            <legend className="text-sm font-medium">Dividir</legend>
            <div className="grid grid-cols-2 gap-2 sm:max-w-xs">
              {([["valor", "Por valor"], ["percentual", "Por %"]] as const).map(([mode, label]) => (
                <label key={mode} className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
                  <input type="radio" className="sr-only" name={`${baseId}-modo`} checked={values.allocMode === mode} onChange={() => onChange({ allocMode: mode as AllocationMode })} />
                  {label}
                </label>
              ))}
            </div>
          </fieldset>
          <ol aria-label="Rateio" className="space-y-2">
            {values.lines.map((line, index) => {
              const amount = computed[index]?.amountCents ?? 0;
              const catError = errors[`lines.${index}.categoryId`];
              const amountError = errors[`lines.${index}.amount`];
              return (
                <li key={line.key} className="space-y-2 rounded-md border border-border p-2">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-medium text-muted-foreground">{`Linha ${index + 1}`}</p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-7"
                      disabled={disabled || values.lines.length <= 2}
                      aria-label={`Remover linha ${index + 1}`}
                      onClick={() => onChange({ lines: values.lines.filter((item) => item.key !== line.key) })}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </div>
                  <div className="space-y-1">
                    <Field label={`Categoria da linha ${index + 1}`} labelClassName="text-xs">
                      <NativeSelect value={line.categoryId} disabled={disabled} aria-invalid={catError ? true : undefined} onChange={(event) => patchLine(line.key, { categoryId: event.target.value })}>
                        {categoryOptions(line.categoryId)}
                      </NativeSelect>
                    </Field>
                    <FieldError id={`${baseId}-l${index}-erro`} message={catError} />
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <Field label={`Centro de custo da linha ${index + 1}`} labelClassName="text-xs">
                      <NativeSelect value={line.costCenterId} disabled={disabled} onChange={(event) => patchLine(line.key, { costCenterId: event.target.value })}>
                        {centerOptions}
                      </NativeSelect>
                    </Field>
                    {values.allocMode === "percentual" ? (
                      <div className="space-y-1">
                        <Field label={`Percentual da linha ${index + 1}`} labelClassName="text-xs">
                          <Input value={line.percent} inputMode="decimal" disabled={disabled} placeholder="%" onChange={(event) => patchLine(line.key, { percent: event.target.value })} />
                        </Field>
                        <p className="text-sm font-medium tabular-nums">{brl(amount)}</p>
                      </div>
                    ) : (
                      <div className="space-y-1">
                        <Field label={`Valor da linha ${index + 1}`} labelClassName="text-xs">
                          <Input
                            value={line.amount}
                            inputMode="decimal"
                            disabled={disabled}
                            placeholder="0,00"
                            aria-invalid={amountError ? true : undefined}
                            aria-describedby={amountError ? `${baseId}-l${index}-valor-erro` : undefined}
                            onChange={(event) => patchLine(line.key, { amount: event.target.value })}
                          />
                        </Field>
                        <FieldError id={`${baseId}-l${index}-valor-erro`} message={amountError} />
                      </div>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          <Button type="button" variant="outline" size="sm" disabled={disabled || values.lines.length >= MAX_ALLOCATION_LINES} onClick={() => onChange({ lines: [...values.lines, emptyAllocationLine()] })}>
            <Plus className="mr-1 size-4" aria-hidden="true" /> Adicionar linha
          </Button>
          <p role="status" aria-live="polite" className={errors.allocations ? "text-sm font-medium text-danger" : "text-sm text-muted-foreground"}>
            {errors.allocations ?? `O rateio fecha em ${brl(totalCents)}.`}
          </p>
        </div>
      )}
      <label className="flex cursor-pointer items-center gap-2 text-sm has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={values.split}
          disabled={disabled}
          onChange={(event) => onChange({ split: event.target.checked })}
        />
        Dividir entre categorias e centros
      </label>
    </div>
  );
}
