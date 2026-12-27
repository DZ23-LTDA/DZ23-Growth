import { Eye } from "lucide-react";

import { useCompanyZone } from "@/contexts/company-zone";
import { useWideLayout } from "@/components/ds/useWideLayout";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

import type { ChargeListItem } from "./api";
import { brl, dayBr, KIND_LABEL, leftoverNote, needsAttention, sendingNote, sendingToShow, statusNote } from "./format";
import { ResponsibleLine, SendingBadge } from "./SendingInfo";
import { StatusBadge } from "./StatusBadge";

export interface ChargesListProps {
  items: readonly ChargeListItem[];
  /** Nome para o leitor de tela ("Cobranças ativas"). */
  label: string;
  onOpen: (charge: ChargeListItem) => void;
}

/** Só as situações que pedem uma frase: o resto o selo já diz. */
function listNote(charge: ChargeListItem): string | null {
  return charge.status === "encerrada" || charge.status === "falhou" || charge.status === "cancelada" ? statusNote(charge) : null;
}

/** Selo e frase do envio ao banco, só quando está a caminho ou ficou pendente. */
function SendingLines({ charge }: { charge: ChargeListItem }) {
  const companyZone = useCompanyZone();
  const sending = sendingToShow(charge);
  return (
    <>
      {sending ? (
        <>
          <span className="mt-1 block"><SendingBadge state={sending.state} /></span>
          <span className="mt-1 block text-xs text-muted-foreground">{sendingNote(charge, companyZone)}</span>
          {needsAttention(charge) ? <ResponsibleLine id={sending.responsibleId} /> : null}
        </>
      ) : null}
      {charge.leftovers?.map((leftover) => <span key={leftover.providerChargeId} className="mt-1 block text-xs font-medium">{leftoverNote(leftover)}</span>)}
    </>
  );
}

/** Tarifa e líquido de uma cobrança paga, quando o servidor informa (`null` = não paga ou sem tarifa informada). */
function feeNote(charge: ChargeListItem): string | null {
  if (charge.status !== "paga" || charge.providerFeeCents === null || charge.providerFeeCents === undefined) return null;
  const net = charge.netCents === null || charge.netCents === undefined ? "" : `, líquido ${brl(charge.netCents)}`;
  return `Tarifa ${brl(charge.providerFeeCents)}${net}`;
}

/**
 * F3-I4 — cobranças em tabela (tela larga) ou em cartões (celular, sem rolagem horizontal). Cada linha abre o
 * detalhe. Situação em texto, nunca só em cor; "Encerrada" e "Aguardando confirmação do banco" não são erro.
 */
export function ChargesList({ items, label, onOpen }: ChargesListProps) {
  const companyZone = useCompanyZone();
  const wide = useWideLayout();

  if (!wide) {
    return (
      <ul aria-label={label} className="space-y-2">
        {items.map((charge) => (
          <li key={charge.id}>
            <button
              type="button"
              onClick={() => onOpen(charge)}
              className="flex w-full flex-col gap-1 rounded-lg border border-border bg-card p-3 text-left text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words font-medium">{charge.payer.name}</span>
                <span className="shrink-0 font-semibold">{brl(charge.amountCents)}</span>
              </span>
              <span className="block break-words text-muted-foreground">{charge.description}</span>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                <span>{KIND_LABEL[charge.kind]}</span>
                <span aria-hidden="true">·</span>
                <span>vence {dayBr(charge.dueDate, companyZone)}</span>
              </span>
              <span className="block"><StatusBadge status={charge.status} /></span>
              {feeNote(charge) ? <span className="block text-xs text-muted-foreground">{feeNote(charge)}</span> : null}
              {listNote(charge) ? <span className="block text-xs text-muted-foreground">{listNote(charge)}</span> : null}
              <SendingLines charge={charge} />
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Table aria-label={label}>
      <TableHeader>
        <TableRow>
          <TableHead>Cliente</TableHead>
          <TableHead>Tipo</TableHead>
          <TableHead>Vencimento</TableHead>
          <TableHead className="text-right">Valor</TableHead>
          <TableHead>Situação</TableHead>
          <TableHead className="w-12"><span className="sr-only">Abrir</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {items.map((charge) => (
          <TableRow key={charge.id}>
            <TableCell className="max-w-64">
              <span className="block truncate font-medium">{charge.payer.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{charge.description}</span>
            </TableCell>
            <TableCell>{KIND_LABEL[charge.kind]}</TableCell>
            <TableCell>{dayBr(charge.dueDate, companyZone)}</TableCell>
            <TableCell className="text-right font-medium">
              {brl(charge.amountCents)}
              {feeNote(charge) ? <span className="block text-xs font-normal text-muted-foreground">{feeNote(charge)}</span> : null}
            </TableCell>
            <TableCell className="max-w-64">
              <StatusBadge status={charge.status} />
              {listNote(charge) ? <span className="mt-1 block text-xs text-muted-foreground">{listNote(charge)}</span> : null}
              <SendingLines charge={charge} />
            </TableCell>
            <TableCell>
              <Button type="button" variant="ghost" size="icon" aria-label={`Ver cobrança de ${charge.payer.name}`} onClick={() => onOpen(charge)}>
                <Eye aria-hidden="true" />
              </Button>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
