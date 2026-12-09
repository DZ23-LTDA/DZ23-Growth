/**
 * F3-I8 — as contas das quatro respostas do Início financeiro. Tudo em centavos inteiros (nenhum ponto flutuante) e em datas
 * `AAAA-MM-DD` / `AAAA-MM` tratadas como texto: nenhuma conta passa pelo `Date` local, então o fuso do aparelho nunca muda o dia
 * nem o mês. Quem diz o que está atrasado, o previsto e o saldo é o servidor; aqui só se soma o que ele devolveu.
 */
import type { CashFlowReport } from "@/features/finance-reports/api";
import type { TitleListItem, TitlesPage } from "@/features/finance/api";

export const SOON_WINDOW_DAYS = 7;
export const MONTH_WINDOW_DAYS = 30;
/** Quantos atrasados o cartão mostra (os maiores atrasos primeiro; o resto fica no "Ver todos"). */
export const OVERDUE_LIMIT = 5;

/** `AAAA-MM-DD` mais `days` dias (negativo volta). */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

function dayNumber(date: string): number {
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** Dias de atraso: hoje menos o vencimento; nunca negativo. */
export function daysLate(dueDate: string, today: string): number {
  return Math.max(0, dayNumber(today) - dayNumber(dueDate));
}

export function lateText(days: number): string {
  if (days <= 0) return "vence hoje";
  return `${days} ${days === 1 ? "dia" : "dias"} de atraso`;
}

export interface Forecast { inCents: number; outCents: number; netCents: number }

/**
 * O que o fluxo diário prevê entrar e sair de hoje até `days - 1` dias depois (7 dias = hoje e os 6 seguintes). Só o previsto: o
 * que já aconteceu está no saldo, e o atrasado fica à parte (o servidor o guarda em `overdue`).
 */
export function forecastWindow(report: CashFlowReport, today: string, days: number): Forecast {
  const last = addDays(today, days - 1);
  let inCents = 0;
  let outCents = 0;
  for (const row of report.rows) {
    if (row.period < today || row.period > last) continue;
    inCents += row.plannedInCents;
    outCents += row.plannedOutCents;
  }
  return { inCents, outCents, netCents: inCents - outCents };
}

export interface MonthOutcome {
  month: string;
  /** Entradas do mês, realizadas e previstas. */
  inCents: number;
  /** Saídas do mês, realizadas e previstas. */
  outCents: number;
  /** Entradas menos saídas. */
  resultCents: number;
  /** "Fecha no azul": o resultado do mês não é negativo. */
  blue: boolean;
  /** Saldo previsto no último dia do mês (realizado + o que ainda vai entrar e sair). */
  projectedBalanceCents: number;
  /** Vencido e não pago: fica fora do mês, e a tela diz. */
  overdueInCents: number;
  overdueOutCents: number;
}

/** O mês fecha no azul? Sem a linha do mês no relatório não há resposta (`null`): nunca "sim" por falta de dado. */
export function monthOutcome(report: CashFlowReport, month: string): MonthOutcome | null {
  const row = report.rows.find((item) => item.period.slice(0, 7) === month);
  if (!row) return null;
  const inCents = row.realizedInCents + row.plannedInCents;
  const outCents = row.realizedOutCents + row.plannedOutCents;
  const resultCents = inCents - outCents;
  return {
    month, inCents, outCents, resultCents, blue: resultCents >= 0,
    projectedBalanceCents: row.closingProjectedCents,
    overdueInCents: report.overdue.inCents,
    overdueOutCents: report.overdue.outCents,
  };
}

export interface OverdueRow {
  documentId: string;
  installmentId: string;
  /** A pessoa; sem pessoa, a descrição do título. */
  name: string;
  openCents: number;
  dueDate: string;
  days: number;
}

function toOverdueRow(item: TitleListItem, today: string): OverdueRow {
  return {
    documentId: item.documentId, installmentId: item.installmentId,
    name: item.partyName && item.partyName.trim() !== "" ? item.partyName : item.description,
    openCents: item.openCents, dueDate: item.dueDate, days: daysLate(item.dueDate, today),
  };
}

/** Os atrasados que o servidor marcou (`overdue`), na ordem dele (vencimento mais antigo primeiro), no máximo 5. */
export function overdueRows(page: TitlesPage, today: string): OverdueRow[] {
  return page.items.filter((item) => item.overdue).slice(0, OVERDUE_LIMIT).map((item) => toOverdueRow(item, today));
}
