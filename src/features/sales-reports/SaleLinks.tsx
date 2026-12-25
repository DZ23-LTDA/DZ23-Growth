import { ExternalLink } from "lucide-react";
import { Link } from "react-router";

import { formatBRL, fromCents } from "@/lib/money";
import { cn } from "@/lib/utils";

import { RECEIVABLE_STATUS_LABELS, dateBR, financeRecordHref, saleDocumentHref, saleOriginOf, type ReceivableStatus } from "./api";

/**
 * F2-G8 — "Venda nº 123" no título a receber que nasceu da venda (F2-C5). Leva ao detalhe da venda
 * em Vendas (`?documento=<id>`). Título de outra origem: nada.
 */
export function SaleOriginLink({ record, className }: { record: unknown; className?: string }) {
  const origin = saleOriginOf(record);
  if (!origin) return null;
  const label = origin.saleNumber !== null ? `Venda nº ${origin.saleNumber}` : "Ver a venda";
  return (
    <Link
      to={saleDocumentHref(origin.saleId)}
      className={cn("inline-flex min-h-[24px] items-center text-xs font-medium text-primary underline underline-offset-4 hover:no-underline", className)}
    >
      {label}
    </Link>
  );
}

/** Situação de uma parcela como vem no detalhe da venda (`SalesDocumentDetail.receivables`, F2-G5). */
export interface SaleReceivableLinkRow {
  installment: number;
  receivableId: string;
  status: ReceivableStatus;
  amountCents: number;
  paidCents: number;
  dueDate: string;
}

const STATUS_CLASS: Record<ReceivableStatus, string> = {
  aberta: "text-foreground",
  vencida: "text-danger",
  paga: "text-success",
  cancelada: "text-muted-foreground",
};

/**
 * F2-G8 — a venda mostra os títulos dela: cada parcela abre o título no Financeiro. Para a G5 montar
 * no detalhe da venda (`SalesDocumentDetail`), abaixo das parcelas, quando `doc.kind === "venda"`.
 */
export function SaleReceivablesLinks({ saleNumber, receivables }: { saleNumber: number; receivables: readonly SaleReceivableLinkRow[] }) {
  if (receivables.length === 0) return null;
  const rows = [...receivables].sort((a, b) => a.installment - b.installment);
  return (
    <ul aria-label={`Contas a receber da Venda nº ${saleNumber}`} className="divide-y divide-border rounded-md border border-border text-sm">
      {rows.map((row) => (
        <li key={row.receivableId} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2">
          <span className="min-w-0">
            <span className="font-medium">Parcela {row.installment}</span>
            <span className="text-muted-foreground"> · vence {dateBR(row.dueDate)} · </span>
            <span className={cn("font-medium", STATUS_CLASS[row.status])}>{RECEIVABLE_STATUS_LABELS[row.status]}</span>
          </span>
          <span className="flex items-center gap-3">
            <span className="tabular-nums">{formatBRL(fromCents(row.amountCents))}</span>
            <Link
              to={financeRecordHref(row.receivableId)}
              aria-label={`Abrir parcela ${row.installment} no Financeiro`}
              className="inline-flex min-h-[24px] items-center gap-1 text-xs font-medium text-primary underline underline-offset-4 hover:no-underline"
            >
              Financeiro <ExternalLink aria-hidden="true" className="h-3 w-3" />
            </Link>
          </span>
        </li>
      ))}
    </ul>
  );
}
