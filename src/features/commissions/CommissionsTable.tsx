import type { ReactNode } from "react";

import { DataTable, type DataTableColumn, type DataTableState } from "@/components/ds/DataTable";
import { formatMoneyCents } from "@/features/pricing/api";
import { formatDateBR } from "@/features/pricing/pricing-hooks";

import { commissionRuleLabel, ENTRY_STATUS_LABELS, type CommissionEntry, type CommissionEntryStatus } from "./api";

export interface CommissionsTableProps {
  rows: CommissionEntry[];
  state: DataTableState;
  /** Regras de comissão (C3) para dizer qual valeu na linha; sem acesso, lista vazia. */
  rules: ReadonlyArray<{ id: string; scope: string }>;
  salespersonName: (salespersonId: string) => string;
  /** Falso para quem vê só as próprias (a coluna seria sempre a mesma pessoa). */
  showSalesperson: boolean;
  emptyState?: ReactNode;
}

const STATUS_CLASS: Record<CommissionEntryStatus, string> = {
  prevista: "bg-warning/10 text-warning",
  paga: "bg-success/10 text-success",
  estornada: "bg-muted text-muted-foreground",
};

/** Situação com texto (não só cor). */
function StatusPill({ status }: { status: CommissionEntryStatus }) {
  return <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_CLASS[status]}`}>{ENTRY_STATUS_LABELS[status]}</span>;
}

/**
 * F2-G6 — comissões por venda: uma linha por item da venda (ou estorno), com a regra aplicada
 * ("Regra: item, 10 %"), a base (faturamento ou recebimento), o valor, o liberado e a situação.
 * Tabela em ≥ 640 px, cartões abaixo (DataTable do design system).
 */
export function CommissionsTable({ rows, state, rules, salespersonName, showSalesperson, emptyState = null }: CommissionsTableProps) {
  const columns: DataTableColumn<CommissionEntry>[] = [
    {
      id: "venda",
      header: "Venda",
      cell: (entry) => (
        <span className="block">
          <span className="font-medium text-foreground">Venda nº {entry.saleNumber}</span>
          <span className="block text-xs tabular-nums text-muted-foreground">{formatDateBR(entry.saleIssueDate)}</span>
        </span>
      ),
    },
  ];
  if (showSalesperson) {
    columns.push({ id: "vendedor", header: "Vendedor", cell: (entry) => salespersonName(entry.salespersonId) });
  }
  columns.push(
    {
      id: "regra",
      header: "Regra",
      cell: (entry) => (
        <span className="block">
          <span>{commissionRuleLabel(entry, rules)}</span>
          {entry.kind === "comissao" ? (
            <span className="block text-xs text-muted-foreground">Base: {entry.baseMode === "recebimento" ? "recebimento" : "faturamento"}</span>
          ) : null}
        </span>
      ),
    },
    { id: "valor", header: "Comissão", cell: (entry) => formatMoneyCents(entry.amountCents), className: "text-right tabular-nums" },
    { id: "liberada", header: "Liberada", cell: (entry) => formatMoneyCents(entry.releasedCents), className: "text-right tabular-nums" },
    { id: "situacao", header: "Situação", cell: (entry) => <StatusPill status={entry.status} /> },
  );

  return (
    <DataTable
      label="Comissões por venda"
      columns={columns}
      rows={rows}
      getRowId={(entry) => entry.id}
      state={state}
      emptyState={emptyState}
    />
  );
}
