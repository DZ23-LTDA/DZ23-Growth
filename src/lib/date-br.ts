/**
 * F2-FIX5 — "hoje" no fuso de Brasília.
 *
 * `new Date().toISOString().slice(0, 10)` dá o dia em UTC: depois das 21h em Brasília já é o dia
 * seguinte. Toda data "de hoje" que vai para formulário ou filtro sai daqui.
 */
const FORMATTER = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/**
 * Dia corrente em Brasília no formato AAAA-MM-DD. Nas telas fiscais é só SUGESTÃO de valor padrão de campo (FIX-O9 item 17):
 * o servidor confere a data pelo fuso do estabelecimento; instante de evento (hora) vai sem fuso e o servidor converte.
 */
export function hojeLocal(now: Date = new Date()): string {
  return FORMATTER.format(now);
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Regra única de "data pura": só o formato AAAA-MM-DD (sem hora, sem fuso). Data pura compara por dia de Brasília
 * (`hojeLocal`); texto com horário é um instante. Não valida o dia de calendário: isso é do servidor.
 */
export function isDateOnly(value: string): boolean {
  return DATE_ONLY.test(value);
}

/** Dia de Brasília somado de `dias` dias corridos, no formato AAAA-MM-DD. */
export function diasDepoisLocal(dias: number, now: Date = new Date()): string {
  const [ano, mes, dia] = hojeLocal(now).split("-").map(Number);
  const base = new Date(Date.UTC(ano!, mes! - 1, dia! + dias, 12));
  return base.toISOString().slice(0, 10);
}

/** Mês (AAAA-MM) de uma data de vencimento gravada como data ou data-hora ISO, sem conversão de fuso. */
export function mesDoVencimento(dueAt: string): string {
  return dueAt.slice(0, 7);
}

/** Mês (AAAA-MM) de uma data de referência montada no relógio local (ex.: buckets do gráfico). */
export function chaveDoMes(ref: Date): string {
  return `${ref.getFullYear()}-${String(ref.getMonth() + 1).padStart(2, "0")}`;
}
