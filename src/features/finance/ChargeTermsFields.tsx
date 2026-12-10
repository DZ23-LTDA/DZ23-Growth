import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError } from "@/features/catalog/fields";

import type { TitleFormErrors, TitleFormValues } from "./title-form.schema";

export interface ChargeTermsFieldsProps {
  values: Pick<TitleFormValues, "fine" | "interest" | "discount">;
  errors: TitleFormErrors;
  onChange: (patch: Partial<Pick<TitleFormValues, "fine" | "interest" | "discount">>) => void;
  /** Conta a receber de pessoa física: a multa tem teto de 2%. */
  consumerLimit?: boolean;
  disabled?: boolean;
}

/**
 * F3-I1 — multa, juros ao mês e desconto de pontualidade do título. Já vêm com o padrão da empresa
 * (Configurações › Financeiro); aqui a pessoa muda só para este título.
 */
export function ChargeTermsFields({ values, errors, onChange, consumerLimit, disabled }: ChargeTermsFieldsProps) {
  const baseId = useId();
  const field = (key: "fine" | "interest" | "discount", label: string, help: string) => {
    const hint = `${baseId}-${key}-ajuda`;
    const err = `${baseId}-${key}-erro`;
    return (
      <div className="space-y-1">
        <Field label={label}>
          <Input
            value={values[key]}
            inputMode="decimal"
            disabled={disabled}
            aria-invalid={errors[key] ? true : undefined}
            aria-describedby={describedBy(errors[key] && err, hint)}
            onChange={(event) => onChange({ [key]: event.target.value })}
          />
        </Field>
        <p id={hint} className="text-xs text-muted-foreground">{help}</p>
        <FieldError id={err} message={errors[key]} />
      </div>
    );
  };
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      {field("fine", "Multa (%)", consumerLimit ? "Cobrada uma vez se atrasar. Máximo de 2% para cliente pessoa física." : "Cobrada uma vez se atrasar. Padrão da empresa.")}
      {field("interest", "Juros ao mês (%)", "Cobrados por dia de atraso. Padrão da empresa.")}
      {field("discount", "Desconto por parcela (R$)", "Vale se pagar até o vencimento. Deixe em branco se não houver.")}
    </div>
  );
}
