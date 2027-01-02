import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { Input } from "@/components/ui/input";
import { describedBy } from "@/features/catalog/catalog-form";
import { FieldError, NativeSelect } from "@/features/catalog/fields";

import { BILLING_FREQUENCIES, type BillingFrequency } from "../../../backend/shared/src/recurrence";
import {
  ADJUSTMENT_INDEX_LABELS,
  brl,
  dateBr,
  FREQUENCY_LABELS,
  type AdjustmentIndexOption,
  type RecurrencePreviewEntry,
  type RecurrenceValues,
} from "./sales-form.schema";

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

export interface RecurrenceSectionProps {
  value: RecurrenceValues;
  errors: Record<string, string>;
  preview: readonly RecurrencePreviewEntry[];
  onChange: (patch: Partial<RecurrenceValues>) => void;
  /** R27-D1: os valores da prévia ainda não têm os impostos por fora. */
  beforeTaxes?: boolean;
}

/**
 * F2-G3 — venda recorrente (contrato, F2-D3): frequência, dia do vencimento, início, fim (sem fim,
 * até uma data ou N vezes), reajuste por índice ou percentual fixo no mês de aniversário e a prévia
 * das próximas cobranças, com o mesmo calendário do servidor (`billingDates`, F2-D1).
 */
export function RecurrenceSection({ value, errors, preview, onChange, beforeTaxes = false }: RecurrenceSectionProps) {
  const baseId = useId();
  const e = (key: string) => errors[`recurrence.${key}`];
  const eid = (key: string) => `${baseId}-${key}-erro`;
  const invalid = (key: string) => ({
    "aria-invalid": e(key) ? true : undefined,
    "aria-describedby": describedBy(e(key) && eid(key)),
  });

  return (
    <fieldset className="space-y-4 rounded-lg border border-border p-4">
      <legend className="px-1 text-base font-semibold">Recorrência</legend>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Frequência">
          <NativeSelect value={value.frequency} onChange={(event) => onChange({ frequency: event.target.value as BillingFrequency })}>
            {BILLING_FREQUENCIES.map((frequency) => <option key={frequency} value={frequency}>{FREQUENCY_LABELS[frequency]}</option>)}
          </NativeSelect>
        </Field>
        <div className="space-y-1">
          <Field label="Dia do vencimento">
            <Input value={value.dayOfMonth} inputMode="numeric" placeholder="1 a 31" maxLength={2} {...invalid("dayOfMonth")} onChange={(event) => onChange({ dayOfMonth: event.target.value })} />
          </Field>
          <FieldError id={eid("dayOfMonth")} message={e("dayOfMonth")} />
        </div>
        <div className="space-y-1">
          <Field label="Início">
            <Input type="date" value={value.startDate} {...invalid("startDate")} onChange={(event) => onChange({ startDate: event.target.value })} />
          </Field>
          <FieldError id={eid("startDate")} message={e("startDate")} />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Em meses mais curtos, a cobrança cai no último dia do mês.</p>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Fim</legend>
        <div className="grid gap-2 sm:grid-cols-3">
          {([["sem_fim", "Sem fim"], ["ate_data", "Até uma data"], ["n_vezes", "Número de vezes"]] as const).map(([mode, label]) => (
            <label key={mode} className="flex cursor-pointer items-center justify-center rounded-md border border-border px-2 py-2 text-sm has-[:checked]:border-primary has-[:checked]:bg-primary/5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring">
              <input type="radio" name={`${baseId}-fim`} className="sr-only" checked={value.endMode === mode} onChange={() => onChange({ endMode: mode })} />
              {label}
            </label>
          ))}
        </div>
        {value.endMode === "ate_data" ? (
          <div className="space-y-1 sm:max-w-xs">
            <Field label="Data do fim">
              <Input type="date" value={value.endDate} {...invalid("endDate")} onChange={(event) => onChange({ endDate: event.target.value })} />
            </Field>
            <FieldError id={eid("endDate")} message={e("endDate")} />
          </div>
        ) : null}
        {value.endMode === "n_vezes" ? (
          <div className="space-y-1 sm:max-w-xs">
            <Field label="Quantas cobranças">
              <Input value={value.endCount} inputMode="numeric" {...invalid("endCount")} onChange={(event) => onChange({ endCount: event.target.value })} />
            </Field>
            <FieldError id={eid("endCount")} message={e("endCount")} />
          </div>
        ) : null}
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Reajuste">
          <NativeSelect value={value.adjustmentMode} onChange={(event) => onChange({ adjustmentMode: event.target.value as RecurrenceValues["adjustmentMode"] })}>
            <option value="nenhum">Sem reajuste</option>
            <option value="indice">Por índice</option>
            <option value="percentual_fixo">Percentual fixo</option>
          </NativeSelect>
        </Field>
        {value.adjustmentMode === "indice" ? (
          <Field label="Índice">
            <NativeSelect value={value.adjustmentIndex} onChange={(event) => onChange({ adjustmentIndex: event.target.value as AdjustmentIndexOption })}>
              {Object.entries(ADJUSTMENT_INDEX_LABELS).map(([index, label]) => <option key={index} value={index}>{label}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        {value.adjustmentMode === "percentual_fixo" ? (
          <div className="space-y-1">
            <Field label="Percentual do reajuste (%)">
              <Input value={value.adjustmentPercent} inputMode="decimal" placeholder="Ex.: 5" {...invalid("adjustmentPercent")} onChange={(event) => onChange({ adjustmentPercent: event.target.value })} />
            </Field>
            <FieldError id={eid("adjustmentPercent")} message={e("adjustmentPercent")} />
          </div>
        ) : null}
        {value.adjustmentMode !== "nenhum" ? (
          <div className="space-y-1">
            <Field label="Mês do reajuste">
              <NativeSelect value={value.adjustmentMonth} {...invalid("adjustmentMonth")} onChange={(event) => onChange({ adjustmentMonth: event.target.value })}>
                <option value="">Escolha o mês</option>
                {MONTHS.map((month, index) => <option key={month} value={String(index + 1)}>{month}</option>)}
              </NativeSelect>
            </Field>
            <FieldError id={eid("adjustmentMonth")} message={e("adjustmentMonth")} />
          </div>
        ) : null}
      </div>
      {value.adjustmentMode !== "nenhum" ? (
        <p className="text-xs text-muted-foreground">O reajuste é avisado 15 dias antes e pode ser recusado. Sem o índice do mês publicado, a cobrança sai com o valor atual.</p>
      ) : null}

      <label className="inline-flex cursor-pointer items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 cursor-pointer accent-primary" checked={value.activateNow} onChange={(event) => onChange({ activateNow: event.target.checked })} />
        Ativar ao salvar (começa a gerar cobranças)
      </label>

      <div className="space-y-2">
        <h3 className="text-sm font-medium">Próximas cobranças</h3>
        {preview.length > 0 ? (
          <ul aria-label="Prévia das cobranças" className="divide-y divide-border rounded-md border border-border text-sm">
            {preview.map((entry, index) => (
              <li key={entry.dueDate} className="flex justify-between gap-3 px-3 py-1.5">
                <span>{index + 1}ª · {dateBr(entry.dueDate)}</span>
                <span className="tabular-nums">{brl(entry.amountCents)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">Informe o dia do vencimento e o início para ver as próximas cobranças.</p>
        )}
        {beforeTaxes && preview.length > 0 ? <p className="text-xs text-muted-foreground">Valores sem os impostos por fora, que entram em cada cobrança.</p> : null}
        {value.adjustmentMode !== "nenhum" && preview.length > 0 ? (
          <p className="text-xs text-muted-foreground">Valores sem o reajuste, que depende do índice da época.</p>
        ) : null}
      </div>
    </fieldset>
  );
}
