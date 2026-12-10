import { useId } from "react";

import { Field } from "@/components/ds/Field";
import { NativeSelect } from "@/features/catalog/fields";

import { BRAZIL_TIMEZONES, timezoneOptionLabel } from "./business-timezones";

export const TIMEZONE_WARNING =
  "Muda o que é “hoje”, os vencimentos e o horário em que a régua de cobrança envia as mensagens, para todas as pessoas da empresa.";

/** Configurações › Dados da empresa: o fuso de negócio (Brasília, Manaus, Acre…). */
export function BusinessTimezoneField({ value, onChange, disabled = false }: { value: string; onChange: (value: string) => void; disabled?: boolean }) {
  const warningId = useId();
  const known = BRAZIL_TIMEZONES.some((zone) => zone.id === value);
  return (
    <Field label="Fuso horário da empresa">
      <NativeSelect value={value} disabled={disabled} aria-describedby={warningId} onChange={(event) => onChange(event.target.value)}>
        {known ? null : <option value={value}>{timezoneOptionLabel(value)}</option>}
        {BRAZIL_TIMEZONES.map((zone) => (
          <option key={zone.id} value={zone.id}>{zone.label}</option>
        ))}
      </NativeSelect>
      <p id={warningId} className="text-xs text-muted-foreground">{TIMEZONE_WARNING}</p>
    </Field>
  );
}
