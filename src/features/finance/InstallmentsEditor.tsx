import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import { brl, dateBr } from "./format";
import {
  gapMessage,
  installmentsGapCents,
  type EveryUnit,
  type InstallmentLine,
  type PlannedInstallment,
  type TitleFormErrors,
  type TitleFormValues,
} from "./title-form.schema";

type Slice = Pick<TitleFormValues, "paymentMode" | "installmentCount" | "firstDueDate" | "every" | "everyDays" | "customInstallments" | "installments">;

export interface InstallmentsEditorProps {
  values: Slice;
  totalCents: number;
  /** Parcelas como vão para o servidor (geradas ou editadas). */
  plan: readonly PlannedInstallment[];
  errors: TitleFormErrors;
  disabled?: boolean;
  onChange: (patch: Partial<TitleFormValues>) => void;
  onEditInstallments: () => void;
  onAutomatic: () => void;
  onLineChange: (key: string, patch: Partial<InstallmentLine>) => void;
}

const EVERY_LABELS: Record<EveryUnit, string> = { mes: "Todo mês", quinzena: "A cada 15 dias", semana: "Toda semana", dias: "A cada N dias" };

/**
 * F3-I1 — à vista ou parcelado: N parcelas com o 1º vencimento e o intervalo (a sobra de centavos vai para a 1ª),
 * ou "Editar parcelas" para ajustar data e valor de cada uma. A soma é conferida ao centavo: enquanto faltar ou
 * sobrar, "Salvar" fica desabilitado e a diferença aparece em reais.
 */
export function InstallmentsEditor({ values, totalCents, plan, errors, disabled, onChange, onEditInstallments, onAutomatic, onLineChange }: InstallmentsEditorProps) {
  const baseId = useId();
  const parcelado = values.paymentMode === "parcelado";
  const gap = values.customInstallments ? gapMessage(installmentsGapCents(totalCents, plan)) : null;
  const gapId = `${baseId}-diferenca`;

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2" disabled={disabled}>
        <legend className="text-sm font-medium">Condição</legend>
        <div className="grid grid-cols-2 gap-2 sm:max-w-sm">
          {([["avista", "À vista"], ["parcelado", "Parcelado"]] as const).map(([mode, label]) => (
            <label key={mode} className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
              <input
                type="radio"
                name={`${baseId}-condicao`}
                className="sr-only"
                checked={values.paymentMode === mode}
                onChange={() => onChange({ paymentMode: mode, customInstallments: false, installments: [] })}
              />
              {label}
            </label>
          ))}
        </div>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-2">
        {!(parcelado && values.customInstallments) ? (
          <div className="space-y-1">
            <Field label={parcelado ? "1º vencimento" : "Vencimento"}>
              <Input
                type="date"
                value={values.firstDueDate}
                disabled={disabled}
                aria-invalid={errors.firstDueDate ? true : undefined}
                aria-describedby={describedBy(errors.firstDueDate && `${baseId}-venc-erro`)}
                onChange={(event) => onChange({ firstDueDate: event.target.value })}
              />
            </Field>
            <FieldError id={`${baseId}-venc-erro`} message={errors.firstDueDate} />
          </div>
        ) : null}
        {parcelado ? (
          <>
            <div className="space-y-1">
              <Field label="Número de parcelas">
                <Input
                  value={values.installmentCount}
                  inputMode="numeric"
                  disabled={disabled || values.customInstallments}
                  aria-invalid={errors.installmentCount ? true : undefined}
                  aria-describedby={describedBy(errors.installmentCount && `${baseId}-n-erro`)}
                  onChange={(event) => onChange({ installmentCount: event.target.value })}
                />
              </Field>
              <FieldError id={`${baseId}-n-erro`} message={errors.installmentCount} />
            </div>
            <Field label="Intervalo">
              <NativeSelect value={values.every} disabled={disabled || values.customInstallments} onChange={(event) => onChange({ every: event.target.value as EveryUnit })}>
                {(Object.keys(EVERY_LABELS) as EveryUnit[]).map((unit) => <option key={unit} value={unit}>{EVERY_LABELS[unit]}</option>)}
              </NativeSelect>
            </Field>
            {values.every === "dias" ? (
              <div className="space-y-1">
                <Field label="Dias entre as parcelas">
                  <Input
                    value={values.everyDays}
                    inputMode="numeric"
                    disabled={disabled || values.customInstallments}
                    aria-invalid={errors.everyDays ? true : undefined}
                    aria-describedby={describedBy(errors.everyDays && `${baseId}-dias-erro`)}
                    onChange={(event) => onChange({ everyDays: event.target.value })}
                  />
                </Field>
                <FieldError id={`${baseId}-dias-erro`} message={errors.everyDays} />
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      {parcelado ? (
        values.customInstallments ? (
          <div className="space-y-3">
            <ol aria-label="Parcelas" className="space-y-2">
              {values.installments.map((line, index) => {
                const amountError = errors[`installments.${index}.amount`];
                const dueError = errors[`installments.${index}.dueDate`];
                return (
                  <li key={line.key} className="grid grid-cols-2 gap-2 rounded-md border border-border p-2 sm:grid-cols-[3rem_1fr_1fr] sm:items-end">
                    <p className="col-span-2 text-sm font-medium sm:col-span-1 sm:pb-2">{index + 1}ª</p>
                    <div className="space-y-1">
                      <Field label={`Vencimento da parcela ${index + 1}`} labelClassName="text-xs">
                        <Input
                          type="date"
                          value={line.dueDate}
                          disabled={disabled}
                          aria-invalid={dueError ? true : undefined}
                          onChange={(event) => onLineChange(line.key, { dueDate: event.target.value })}
                        />
                      </Field>
                      <FieldError id={`${baseId}-p${index}-venc`} message={dueError} />
                    </div>
                    <div className="space-y-1">
                      <Field label={`Valor da parcela ${index + 1}`} labelClassName="text-xs">
                        <Input
                          value={line.amount}
                          inputMode="decimal"
                          disabled={disabled}
                          aria-invalid={amountError || gap ? true : undefined}
                          aria-describedby={describedBy(amountError && `${baseId}-p${index}-valor`, gap && gapId)}
                          onChange={(event) => onLineChange(line.key, { amount: event.target.value })}
                        />
                      </Field>
                      <FieldError id={`${baseId}-p${index}-valor`} message={amountError} />
                    </div>
                  </li>
                );
              })}
            </ol>
            <p id={gapId} role="status" aria-live="polite" className={gap ? "text-sm font-medium text-danger" : "text-sm text-muted-foreground"}>
              {gap ?? `As parcelas somam ${brl(totalCents)}, o valor do título.`}
            </p>
            <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onAutomatic}>Voltar às parcelas automáticas</Button>
          </div>
        ) : (
          <div className="space-y-2">
            {plan.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                {plan.length}× · {plan.slice(0, 4).map((item) => `${dateBr(item.dueDate)} ${brl(item.amountCents)}`).join(" · ")}{plan.length > 4 ? " · …" : ""}
              </p>
            ) : null}
            <Button type="button" variant="outline" size="sm" disabled={disabled || plan.length === 0} onClick={onEditInstallments}>Editar parcelas</Button>
          </div>
        )
      ) : null}
    </div>
  );
}
