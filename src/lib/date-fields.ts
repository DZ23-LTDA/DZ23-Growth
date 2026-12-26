/**
 * Datas em campo de formulário e em exibição.
 *
 * Vivia dentro das páginas que as usam, exportado só para o teste alcançar — o que quebra o Fast Refresh. Havia duas
 * implementações de `toLocalDateTimeInput`, com comportamentos diferentes para data inválida (uma escrevia "NaN-NaN-NaN" no campo).
 */
import { isoToLocalInput } from "@/lib/instante";

/**
 * `<input type="datetime-local">` espera a hora local SEM fuso (`2026-08-24T14:30`). FUSO-3: quem chama diz de qual fuso; cortar um
 * `toISOString()` mostraria a hora de Greenwich (no Brasil, três horas a mais). Data inválida devolve vazio.
 */
export const toLocalDateTimeInput = isoToLocalInput;

/** Vencimento de um título: data de calendário, não instante. Lê só o dia escrito, sem `Date` e sem fuso. */
export function formatFinanceDueDate(value: string): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})/u.exec(value);
  return day ? `${day[3]}/${day[2]}/${day[1]}` : "";
}