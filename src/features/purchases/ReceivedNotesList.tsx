import { useState } from "react";
import { Link } from "react-router";

import { useEstablishmentZones } from "@/features/fiscal/establishment-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import type { ReceivedNote } from "@/features/fiscal/received/api";
import { FISCAL_RECEIVED_PATH } from "@/features/fiscal/paths";

import { PAGE_SIZE, purchaseCodeMessage, purchaseErrorInfo } from "./api";
import { formatDateBR, noteAmountText } from "./format";
import { useEnterableNotes } from "./hooks";
import { Pager, StatusBadge } from "./parts";

export interface ReceivedNotesListProps {
  /** Quem pode criar compra dá entrada; os demais só veem as notas. */
  canEnter: boolean;
  onEnter: (note: ReceivedNote) => void;
}

/**
 * F5-F1 — "Notas para dar entrada": as notas recebidas (F4) que viram entrada de compra. O SERVIDOR filtra (NF-e autorizada que
 * ainda não deu entrada) e pagina com o total (G-05): nenhuma nota apta fica escondida atrás de CT-e ou de notas já lançadas.
 * A manifestação fica na tela de Notas fiscais (link abaixo). Nota de homologação mostra o motivo e não deixa seguir.
 */
export function ReceivedNotesList({ canEnter, onEnter }: ReceivedNotesListProps) {
  const zoneOf = useEstablishmentZones();
  const [pageNumber, setPageNumber] = useState(1);
  const query = useEnterableNotes((pageNumber - 1) * PAGE_SIZE);
  const kind = useScreenState(query, { isEmpty: () => false });

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" title={kind === "error" ? "Não foi possível carregar as notas recebidas" : undefined} description={kind === "error" ? purchaseErrorInfo(query.error).message : undefined} action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  const columns: DataTableColumn<ReceivedNote>[] = [
    { id: "issuer", header: "Fornecedor", cell: (note) => <span className="font-medium">{note.issuerName ?? note.issuerCnpj}</span> },
    { id: "issued", header: "Emitida em", cell: (note) => formatDateBR(note.issuedAt, zoneOf(note)) },
    { id: "total", header: "Valor", cell: (note) => noteAmountText(note, "Não informado"), className: "text-right" },
    {
      id: "state",
      header: "Situação",
      cell: (note) => (note.environment === "homologacao" ? <StatusBadge label="Homologação" tone="warning" /> : note.xmlDownloaded ? <StatusBadge label="XML guardado" tone="success" /> : <StatusBadge label="Só o resumo" tone="neutral" />),
    },
    {
      id: "enter",
      header: "Entrada",
      cell: (note) => {
        if (note.environment === "homologacao") return <span className="text-xs text-muted-foreground">{purchaseCodeMessage("PURCHASE_XML_HOMOLOGATION")}</span>;
        if (!note.xmlDownloaded) return <span className="text-xs text-muted-foreground">Baixe o XML completo em Notas fiscais › Recebidas.</span>;
        return canEnter
          ? <Button type="button" size="sm" onClick={() => onEnter(note)} aria-label={`Dar entrada na nota de ${note.issuerName ?? note.issuerCnpj}`}>Dar entrada</Button>
          : <span className="text-xs text-muted-foreground">O seu perfil não cria compras.</span>;
      },
    },
  ];

  return (
    <section aria-label="Notas para dar entrada" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Notas dos fornecedores que ainda podem virar entrada no estoque. Cada nota entra uma vez só.</p>
        <Button asChild variant="outline" size="sm"><Link to={FISCAL_RECEIVED_PATH}>Gerenciar notas recebidas</Link></Button>
      </div>
      <DataTable
        label="Notas recebidas"
        columns={columns}
        rows={query.data?.items ?? []}
        getRowId={(note) => note.id}
        state={kind === "loading" ? "loading" : "ready"}
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma nota para dar entrada"
            description="A lista só traz NF-e autorizada que ainda não deu entrada (CT-e, notas canceladas e as já lançadas ficam em Notas fiscais › Recebidas). Quando o fornecedor emitir uma nova, ela aparece aqui depois de buscada lá."
            action={{ label: "Buscar notas recebidas", to: FISCAL_RECEIVED_PATH }}
          />
        )}
      />
      {query.data ? <Pager page={pageNumber} pageSize={PAGE_SIZE} total={query.data.total} onPage={setPageNumber} /> : null}
    </section>
  );
}
