import { Eye } from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import type { PaymentBatch } from "./api";
import { brl, dayBr } from "./format";
import { BatchStatusBadge } from "./StatusBadge";

export interface BatchesListProps {
  items: readonly PaymentBatch[];
  /** Nome da conta de saída (a lista traz só o id). */
  accountName: (bankAccountId: string) => string;
  onOpen: (batch: PaymentBatch) => void;
}

/** O que a alçada pede ("2 aprovações") e, depois de enviado para aprovação, quantas já foram dadas ("1 de 2 aprovações"). */
function alcadaOf(batch: PaymentBatch): string | null {
  if (batch.status !== "rascunho" && batch.status !== "aguardando_aprovacao" && batch.status !== "aprovado") return null;
  if (batch.status !== "rascunho" && typeof batch.approvalsCount === "number") {
    return `${batch.approvalsCount} de ${batch.requiredApprovals} ${batch.requiredApprovals === 1 ? "aprovação" : "aprovações"}`;
  }
  return batch.requiredApprovals === 1 ? "1 aprovação" : `${batch.requiredApprovals} aprovações`;
}

/**
 * F3-I6 — lotes em tabela (tela larga) ou em cartões (celular, sem rolagem horizontal). Cada linha abre o painel do
 * lote, onde se aprova. Situação em texto, nunca só em cor.
 */
export function BatchesList({ items, accountName, onOpen }: BatchesListProps) {
  const companyZone = useCompanyZone();
  const wide = useWideLayout();

  if (!wide) {
    return (
      <ul aria-label="Lotes de pagamento" className="space-y-2">
        {items.map((batch) => (
          <li key={batch.id}>
            <button
              type="button"
              onClick={() => onOpen(batch)}
              className="flex min-h-11 w-full flex-col gap-1 rounded-lg border border-border bg-card p-3 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{`Lote nº ${batch.number}`}</span>
                <span className="shrink-0 font-semibold">{brl(batch.totalCents)}</span>
              </span>
              {batch.description ? <span className="block break-words text-muted-foreground">{batch.description}</span> : null}
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                <span>{`paga em ${dayBr(batch.scheduledFor, companyZone)}`}</span>
                <span aria-hidden="true">·</span>
                <span>{batch.itemsCount === 1 ? "1 item" : `${batch.itemsCount} itens`}</span>
                <span aria-hidden="true">·</span>
                <span>{accountName(batch.bankAccountId)}</span>
              </span>
              <span className="flex flex-wrap items-center gap-2">
                <BatchStatusBadge status={batch.status} />
                {alcadaOf(batch) ? <span className="text-xs text-muted-foreground">{`Alçada: ${alcadaOf(batch)}`}</span> : null}
              </span>
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Table aria-label="Lotes de pagamento">
      <TableHeader>
        <TableRow>
          <TableHead>Lote</TableHead>
          <TableHead>Pagamento</TableHead>
          <TableHead>Conta de saída</TableHead>
          <TableHead className="text-right">Itens</TableHead>
          <TableHead className="text-right">Total</TableHead>
          <TableHead>Alçada</TableHead>
          <TableHead>Situação</TableHead>
          <TableHead className="w-12"><span className="sr-only">Abrir</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((batch) => (
          <TableRow key={batch.id}>
            <TableCell className="max-w-64">
              <span className="block font-medium">{`Lote nº ${batch.number}`}</span>
              {batch.description ? <span className="block truncate text-xs text-muted-foreground">{batch.description}</span> : null}
            </TableCell>
            <TableCell>{dayBr(batch.scheduledFor, companyZone)}</TableCell>
            <TableCell className="max-w-48 truncate">{accountName(batch.bankAccountId)}</TableCell>
            <TableCell className="text-right">{batch.itemsCount}</TableCell>
            <TableCell className="text-right font-medium">{brl(batch.totalCents)}</TableCell>
            <TableCell>{alcadaOf(batch) ?? "—"}</TableCell>
            <TableCell><BatchStatusBadge status={batch.status} /></TableCell>
            <TableCell>
              <Button type="button" variant="ghost" size="icon" aria-label={`Abrir lote nº ${batch.number}`} onClick={() => onOpen(batch)}>
                <Eye aria-hidden="true" />
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
