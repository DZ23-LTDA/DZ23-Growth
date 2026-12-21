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

/** Fuso padrão do produto (o mesmo do servidor quando a empresa não tem fuso). */
export const FUSO_PADRAO = "America/Sao_Paulo";

const FORMATTERS_POR_FUSO = new Map<string, Intl.DateTimeFormat>();

function formatadorDoFuso(timeZone: string): Intl.DateTimeFormat {
  const guardado = FORMATTERS_POR_FUSO.get(timeZone);
  if (guardado) return guardado;
  let criado: Intl.DateTimeFormat;
  try {
    criado = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    // Fuso desconhecido (RangeError): cai no de Brasília, como o servidor sem fuso da empresa.
    criado = FORMATTER;
  }
  FORMATTERS_POR_FUSO.set(timeZone, criado);
  return criado;
}

/**
 * T-O18-03: dia corrente (AAAA-MM-DD) no fuso informado, normalmente o fuso da empresa. Fuso vazio ou inválido cai em
 * Brasília (`hojeLocal`). Telas que decidem "atrasada" por data pura usam este dia, não o de Brasília.
 */
export function hojeNoFuso(timeZone: string, now: Date = new Date()): string {
  return formatadorDoFuso(timeZone).format(now);
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

const DIAS_DO_MES = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function anoBissexto(ano: number): boolean {
  return (ano % 4 === 0 && ano % 100 !== 0) || ano % 400 === 0;
}

/**
 * Regra única de "data pura": formato AAAA-MM-DD (sem hora, sem fuso) E dia de calendário que existe (T-O18-06: mês
 * 1 a 12, dia dentro do mês, ano bissexto). Data pura compara por dia (Brasília ou fuso da empresa); data impossível
 * (`2026-02-30`) não é data pura e cai na conta de instante, que dá `NaN`: nunca atrasa. Sem `Date.UTC`, que trata
 * ano de 0 a 99 como 1900 a 1999.
 */
export function isDateOnly(value: string): boolean {
  const match = DATE_ONLY.exec(value);
  if (!match) return false;
  const ano = Number(match[1]);
  const mes = Number(match[2]);
  const dia = Number(match[3]);
  if (mes < 1 || mes > 12 || dia < 1) return false;
  const limite = mes === 2 && anoBissexto(ano) ? 29 : DIAS_DO_MES[mes - 1]!;
  return dia <= limite;
}

/**
 * Instante (ms) de um prazo com horário; `NaN` quando não é data válida. Texto no formato de data pura (AAAA-MM-DD) que
 * não existe no calendário (`2026-02-30`) dá `NaN`: o `Date` do navegador (V8) o aceita e "rola" para março, o que
 * deixaria a tarefa atrasada por dado inválido. Prazo `NaN` nunca atrasa (`NaN < x` é falso).
 */
export function instanteDoPrazo(value: string): number {
  if (DATE_ONLY.test(value) && !isDateOnly(value)) return Number.NaN;
  return new Date(value).getTime();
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
