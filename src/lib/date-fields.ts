/**
 * Datas em campo de formulário e em exibição.
 *
 * Vivia dentro das páginas que as usam, exportado só para o teste alcançar —
 * o que quebra o Fast Refresh, porque um arquivo de componente passa a exportar
 * outra coisa. E havia duas implementações de `toLocalDateTimeInput`, uma no
 * calendário e outra numa tela de agenda já removida, com comportamentos
 * diferentes para data inválida.
 */

/**
 * Formata para `<input type="datetime-local">`, que espera hora **local** sem
 * fuso: `2026-08-24T14:30`.
 *
 * Montado a partir das partes locais em vez de cortar um ISO: `toISOString()`
 * devolve UTC, e usá-lo direto desloca a hora exibida para quem não está em
 * Greenwich — no Brasil, três horas.
 *
 * Data inválida devolve string vazia. A implementação do calendário não tinha
 * essa guarda e produzia `NaN-NaN-NaNTNaN:NaN` dentro do campo.
 */
export function toLocalDateTimeInput(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Exibe a data de vencimento de um título.
 *
 * O meio-dia fixo é deliberado: vencimento é data de calendário, não instante.
 * Interpretar `2026-08-13T00:00:00.000Z` no horário de Brasília cairia no dia
 * 12, e o cliente veria a fatura vencendo um dia antes do que está no contrato.
 */
export function formatFinanceDueDate(value: string): string {
  const calendarDate = value.slice(0, 10);
  const date = new Date(`${calendarDate}T12:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString("pt-BR");
}
