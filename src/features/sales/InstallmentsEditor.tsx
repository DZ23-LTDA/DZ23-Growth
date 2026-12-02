import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import { PAYMENT_METHODS, type PaymentMethod, type SalesInstallment } from "../../../backend/shared/src/sales";
import { brl, dateBr, gapMessage, installmentsGapCents, PAYMENT_METHOD_LABELS, type InstallmentLine, type SalesFormValues } from "./sales-form.schema";

export interface InstallmentsEditorProps {
  values: Pick<SalesFormValues, "paymentMode" | "installmentCount" | "firstDueDate" | "intervalDays" | "method" | "customInstallments" | "installments">;
  totalCents: number;
  /** Parcelas como vão para o servidor (editadas ou automáticas). */
  plan: readonly SalesInstallment[];
  errors: Record<string, string>;
  /** Linha que recebe o aviso "Faltam R$ …" (a última editada). */
  gapTarget: number;
  onChange: (patch: Partial<SalesFormValues>) => void;
  onEditInstallments: () => void;
  onAutomatic: () => void;
  onLineChange: (index: number, patch: Partial<InstallmentLine>) => void;
}

/**
 * F2-G3 — pagamento: à vista ou parcelado (número, 1º vencimento, intervalo e forma). "Editar
 * parcelas" abre as parcelas para ajuste de data, valor e forma, com a soma conferida ao centavo:
 * enquanto faltar ou sobrar um centavo, salvar fica bloqueado com "Faltam R$ 0,01".
 */
export function InstallmentsEditor({ values, totalCents, plan, errors, gapTarget, onChange, onEditInstallments, onAutomatic, onLineChange }: InstallmentsEditorProps) {
  const baseId = useId();
  const parcelado = values.paymentMode === "parcelado";
  const gap = values.customInstallments ? gapMessage(installmentsGapCents(totalCents, plan)) : null;
  const gapId = `${baseId}-diferenca`;

  const simple = (key: "installmentCount" | "intervalDays", label: string, props: Partial<React.ComponentProps<typeof Input>> = {}) => (
    <div className="space-y-1">
      <Field label={label}>
        <Input
          value={values[key]}
          inputMode="numeric"
          aria-invalid={errors[key] ? true : undefined}
          aria-describedby={describedBy(errors[key] && `${baseId}-${key}-erro`)}
          onChange={(event) => onChange({ [key]: event.target.value })}
          {...props}
        />
      </Field>
      <FieldError id={`${baseId}-${key}-erro`} message={errors[key]} />
    </div>
  );

  return (
    <div className="space-y-4">
      <fieldset className="space-y-2">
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

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field label="Forma de pagamento">
          <NativeSelect value={values.method} onChange={(event) => onChange({ method: event.target.value as PaymentMethod })}>
            {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}
          </NativeSelect>
        </Field>
        <div className="space-y-1">
          <Field label={parcelado ? "1º vencimento" : "Vencimento"}>
            <Input
              type="date"
              value={values.firstDueDate}
              aria-invalid={errors.firstDueDate ? true : undefined}
              aria-describedby={describedBy(errors.firstDueDate && `${baseId}-venc-erro`)}
              onChange={(event) => onChange({ firstDueDate: event.target.value })}
            />
          </Field>
          <FieldError id={`${baseId}-venc-erro`} message={errors.firstDueDate} />
        </div>
        {parcelado ? (
          <>
            {simple("installmentCount", "Número de parcelas", { disabled: values.customInstallments })}
            {simple("intervalDays", "Intervalo (dias)", { disabled: values.customInstallments })}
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
                const showGap = Boolean(gap) && index === gapTarget;
                return (
                  <li key={line.key} className="grid grid-cols-2 gap-2 rounded-md border border-border p-2 sm:grid-cols-[3rem_1fr_1fr_1fr] sm:items-end">
                    <p className="col-span-2 text-sm font-medium sm:col-span-1 sm:pb-2">{index + 1}ª</p>
                    <div className="space-y-1">
                      <Field label={`Vencimento da parcela ${index + 1}`} labelClassName="text-xs">
                        <Input
                          type="date"
                          value={line.dueDate}
                          aria-invalid={dueError ? true : undefined}
                          aria-describedby={describedBy(dueError && `${baseId}-p${index}-venc`)}
                          onChange={(event) => onLineChange(index, { dueDate: event.target.value })}
                        />
                      </Field>
                      <FieldError id={`${baseId}-p${index}-venc`} message={dueError} />
                    </div>
                    <div className="space-y-1">
                      <Field label={`Valor da parcela ${index + 1}`} labelClassName="text-xs">
                        <Input
                          value={line.amount}
                          inputMode="decimal"
                          aria-invalid={amountError || showGap ? true : undefined}
                          aria-describedby={describedBy(amountError && `${baseId}-p${index}-valor`, showGap && gapId)}
                          onChange={(event) => onLineChange(index, { amount: event.target.value })}
                        />
                      </Field>
                      <FieldError id={`${baseId}-p${index}-valor`} message={amountError} />
                    </div>
                    <Field label={`Forma da parcela ${index + 1}`} labelClassName="text-xs" className="col-span-2 sm:col-span-1">
                      <NativeSelect value={line.method} onChange={(event) => onLineChange(index, { method: event.target.value as PaymentMethod })}>
                        {PAYMENT_METHODS.map((method) => <option key={method} value={method}>{PAYMENT_METHOD_LABELS[method]}</option>)}
                      </NativeSelect>
                    </Field>
                  </li>
                );
              })}
            </ol>
            <p id={gapId} role="status" aria-live="polite" className={gap ? "text-sm font-medium text-danger" : "text-sm text-muted-foreground"}>
              {gap ?? `As parcelas somam ${brl(totalCents)}, o total do documento.`}
            </p>
            <Button type="button" variant="ghost" size="sm" onClick={onAutomatic}>Voltar às parcelas automáticas</Button>
          </div>
        ) : (
          <div className="space-y-2">
            {plan.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                {plan.length}× · {plan.slice(0, 4).map((installment) => `${dateBr(installment.dueDate)} ${brl(installment.amountCents)}`).join(" · ")}{plan.length > 4 ? " · …" : ""}
              </p>
            ) : null}
            <Button type="button" variant="outline" size="sm" onClick={onEditInstallments}>Editar parcelas</Button>
          </div>
        )
      ) : null}
      {errors.installments && !values.customInstallments ? <p role="status" className="text-sm text-danger">{errors.installments}</p> : null}
    </div>
  );
}
