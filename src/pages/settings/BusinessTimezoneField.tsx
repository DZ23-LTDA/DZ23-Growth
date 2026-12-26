import { useId } from "react";
import { Link } from "react-router";

import { Field } from "@/components/ds/Field";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";

import { BRAZIL_TIMEZONES, timezoneOptionLabel } from "./business-timezones";

export const TIMEZONE_WARNING =
  "Muda o que é “hoje”, os vencimentos e o horário em que a régua de cobrança envia as mensagens, para todas as pessoas da empresa.";

/**
 * Configurações › Dados da empresa: o fuso de negócio (Brasília, Manaus, Acre…).
 * `blockedReason` (R27 DIN-1, R-DIN-08): o servidor recusou a troca porque há mês fechado no financeiro.
 */
export function BusinessTimezoneField({ value, onChange, disabled = false, blockedReason = null }: {
  value: string; onChange: (value: string) => void; disabled?: boolean; blockedReason?: string | null;
}) {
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
      {blockedReason ? <BlockedNotice reason={blockedReason} /> : null}
    </Field>
  );
}

function BlockedNotice({ reason }: { reason: string }) {
  const { can } = useAccess();
  return (
    <div role="alert" className="space-y-1 text-sm font-medium text-danger">
      <p>{reason} Nada foi salvo.</p>
      {can("finance_setup", "approve")
        ? <Link className="inline-flex min-h-9 items-center underline underline-offset-4" to="/dashboard/configuracoes/financeiro?aba=fechamento">Ir para Fechar o mês</Link>
        : <p>Peça a quem cuida do financeiro.</p>}
    </div>
  );
}
