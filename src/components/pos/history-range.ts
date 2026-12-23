import { addDaysIso } from "@/features/sales/sales-form.schema";

import { zonedInstant } from "../../../backend/shared/src/business-date";

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;

/**
 * FUSO-TELAS: o dia "de" e "até" do histórico do PDV valem no relógio da EMPRESA (o dia vai da meia-noite dela até a meia-noite
 * seguinte), não no do computador. Sem fuso lido ou com dia vazio/incompleto o filtro por data não corta nada: a pessoa vê o
 * aviso do fuso e escolhe o dia.
 */
export function inRange(iso: string, from: string, to: string, timeZone: string | null): boolean {
  if (timeZone === null || !ISO_DAY.test(from) || !ISO_DAY.test(to)) return true;
  const instant = new Date(iso).getTime();
  return instant >= zonedInstant(from, 0, timeZone).getTime() && instant < zonedInstant(addDaysIso(to, 1), 0, timeZone).getTime();
}
