/**
 * F3-FIX12 — resumo do financeiro para Relatórios, Painel e Resumo financeiro.
 *
 * - Dinheiro soma em centavos inteiros (`bigint`); reais só na hora de mostrar (`centsToReais`).
 * - "Receita (pago)" é só conta a RECEBER paga; "despesas pagas" é só conta a PAGAR paga.
 * - O período do que foi pago usa a data real do pagamento (`paidAt`, que vem do `paidOn` da API: a última baixa
 *   não estornada), comparada como data no dia da empresa (Brasília, `hojeLocal`), não o vencimento.
 * - Em aberto e vencido usam o que FALTA pagar (`openCents`), então a parcial entra só pelo saldo.
 */
import { hojeLocal } from "@/lib/date-br";

import type { Invoice } from "./invoice-view";

const DAY_MS = 86_400_000;

export function sumCents<T>(rows: readonly T[], pick: (row: T) => number): bigint {
  return rows.reduce((total, row) => total + BigInt(pick(row)), 0n);
}

/** Centavos para reais, só para exibir (o total já foi somado em inteiros). */
export function centsToReais(cents: bigint): number {
  return Number(cents) / 100;
}

const isPayable = (row: Pick<Invoice, "direction">) => row.direction === "pagar";

/** Dia (AAAA-MM-DD) `days` dias antes de `today`, sem fuso (meio-dia UTC não troca o dia). */
function daysBefore(today: string, days: number): string {
  const [year, month, day] = today.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! - days, 12)).toISOString().slice(0, 10);
}

/** Paga dentro dos últimos `days` dias (inclusive), pela data do pagamento. Sem `days`: qualquer data. */
export function paidWithin(row: Pick<Invoice, "status" | "paidAt">, days: number | null, today: string = hojeLocal()): boolean {
  if (row.status !== "paga" || !row.paidAt) return false;
  const paidOn = row.paidAt.slice(0, 10);
  if (days === null) return true;
  return paidOn <= today && paidOn >= daysBefore(today, days);
}

/** Linha do período: paga pela data do pagamento; as outras pela criação do título. */
export function invoiceInPeriod(row: Invoice, days: number | null, today: string = hojeLocal(), now: Date = new Date()): boolean {
  if (row.status === "paga") return paidWithin(row, days, today);
  if (days === null) return true;
  const created = new Date(row.createdAt).getTime();
  return Number.isFinite(created) && created >= now.getTime() - days * DAY_MS;
}

export interface InvoiceSummary {
  paidRevenueCents: bigint;
  paidExpensesCents: bigint;
  openReceivableCents: bigint;
  overdueReceivableCents: bigint;
  periodRows: Invoice[];
}

export function isOverdue(row: Pick<Invoice, "status" | "dueAt">, today: string = hojeLocal()): boolean {
  return row.status === "vencida" || (row.status === "aberta" && Boolean(row.dueAt) && row.dueAt.slice(0, 10) < today);
}

export function summarizeInvoices(rows: readonly Invoice[], options: { days: number | null; today?: string; now?: Date }): InvoiceSummary {
  const today = options.today ?? hojeLocal();
  const receivable = rows.filter((row) => !isPayable(row));
  const payable = rows.filter(isPayable);
  const openReceivable = receivable.filter((row) => row.status === "aberta" || row.status === "vencida");
  return {
    paidRevenueCents: sumCents(receivable.filter((row) => paidWithin(row, options.days, today)), (row) => row.amountCents),
    paidExpensesCents: sumCents(payable.filter((row) => paidWithin(row, options.days, today)), (row) => row.amountCents),
    openReceivableCents: sumCents(openReceivable, (row) => row.openCents),
    overdueReceivableCents: sumCents(openReceivable.filter((row) => isOverdue(row, today)), (row) => row.openCents),
    periodRows: rows.filter((row) => invoiceInPeriod(row, options.days, today, options.now)),
  };
}
