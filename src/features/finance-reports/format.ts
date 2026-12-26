/**
 * F3-I5 — textos e contas de calendário dos relatórios. Dinheiro é sempre centavos inteiros; só na hora de mostrar vira
 * "R$ 1.234,56" (mesmo formato das contas bancárias). Meses `AAAA-MM` e dias `AAAA-MM-DD` são datas puras: nenhuma conta
 * passa pelo `Date` local, então o fuso do aparelho nunca muda o mês.
 */
export { formatCents, formatDateBR } from "@/features/banking/format";

const MONTHS = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"] as const;

/**
 * Pontos-base inteiros → "71,52%", por corte de dígitos: o servidor já arredondou (NBR 5891) e a tela não arredonda de novo, então
 * a DRE mostra o mesmo número do relatório, do CSV e da planilha (R-F6-86). Sem receita no período (`null`) vira traço, nunca zero.
 */
export function formatBp(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return "—";
  const digits = String(Math.abs(bp)).padStart(3, "0");
  return `${bp < 0 ? "-" : ""}${digits.slice(0, -2)},${digits.slice(-2)}%`;
}

/** "2026-12" → "dez/2026". */
export function monthLabel(month: string): string {
  const [year, number] = month.split("-");
  const name = MONTHS[Number(number) - 1];
  return name && year ? `${name}/${year}` : month;
}

/** Período do fluxo: mês `AAAA-MM` → "dez/2026"; dia `AAAA-MM-DD` → "09/12/2026". */
export function periodLabel(period: string, granularity: "dia" | "mes"): string {
  if (granularity === "mes") return monthLabel(period.slice(0, 7));
  const [year, month, day] = period.split("-");
  return `${day}/${month}/${year}`;
}

/** Rótulo curto do eixo: "dez/26" no mês e "09/12" no dia. */
export function periodTick(period: string, granularity: "dia" | "mes"): string {
  if (granularity === "mes") {
    const [year, month] = period.split("-");
    return `${MONTHS[Number(month) - 1] ?? month}/${(year ?? "").slice(2)}`;
  }
  const [, month, day] = period.split("-");
  return `${day}/${month}`;
}

export const monthOf = (date: string): string => date.slice(0, 7);

/** Soma (ou subtrai) meses a um `AAAA-MM`. */
export function shiftMonth(month: string, delta: number): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const total = year * 12 + (number - 1) + delta;
  return `${String(Math.floor(total / 12)).padStart(4, "0")}-${String((total % 12) + 1).padStart(2, "0")}`;
}

/** Último dia do mês, em `AAAA-MM-DD` (bissexto incluso). */
export function lastDayOfMonth(month: string): string {
  const [year, number] = month.split("-").map(Number) as [number, number];
  const last = new Date(Date.UTC(year, number, 0)).getUTCDate();
  return `${month}-${String(last).padStart(2, "0")}`;
}
