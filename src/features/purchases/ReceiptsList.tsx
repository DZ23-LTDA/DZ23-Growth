import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";

import { PAGE_SIZE, purchaseErrorInfo, type Receipt, type ReceiptStatus } from "./api";
import { formatCentsOrDash, formatDateBR } from "./format";
import { useReceipts } from "./hooks";
import { RECEIPT_STATUS_LABEL } from "./labels";
import { useSupplierNames } from "./lookups";
import { Pager, StatusBadge } from "./parts";

const TONE: Record<ReceiptStatus, "neutral" | "info" | "success" | "danger"> = { rascunho: "neutral", em_conferencia: "info", confirmado: "success", cancelado: "danger" };
const FILTERS: Array<{ id: ReceiptStatus | undefined; label: string }> = [
  { id: undefined, label: "Todos" },
  { id: "em_conferencia", label: "Em conferência" },
  { id: "rascunho", label: "Rascunhos" },
  { id: "confirmado", label: "Confirmados" },
  { id: "cancelado", label: "Cancelados" },
];

/** FIX-F6-RISCO b: o que se sabe do valor cobrado; antes de 2027 não se aplica (o preço já tem os impostos). */
function chargedText(receipt: Receipt): string {
  const charged = receipt.chargedAmount;
  if (!charged) return "—";
  if (charged.status === "nao_informado") return "Não informado";
  return charged.chargedCents === undefined ? "Informado" : formatCentsOrDash(charged.chargedCents);
}

export interface ReceiptsListProps {
  onOpen: (receipt: Receipt) => void;
}

/**
 * F5-F1 — recebimentos de mercadoria: situação, origem (manual ou XML) e o custo da entrada (só para quem vê custo), com a
 * página do servidor (P-d). Cada "Abrir" diz o dia, o fornecedor, a origem e a situação para o leitor de tela (G-15).
 */
export function ReceiptsList({ onOpen }: ReceiptsListProps) {
  const companyZone = useCompanyZone();
  const [status, setStatusValue] = useState<ReceiptStatus | undefined>(undefined);
  const [pageNumber, setPageNumber] = useState(1);
  const [withoutNote, setWithoutNote] = useState(false);
  const query = useReceipts(status, { offset: (pageNumber - 1) * PAGE_SIZE, withoutNote });
  const { nameOf } = useSupplierNames();
  const kind = useScreenState(query, { isEmpty: () => false });
  const setStatus = (next: ReceiptStatus | undefined) => { setStatusValue(next); setWithoutNote(false); setPageNumber(1); };
  const showWithoutNote = () => { setStatusValue(undefined); setWithoutNote(true); setPageNumber(1); };

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" title={kind === "error" ? "Não foi possível carregar os recebimentos" : undefined} description={kind === "error" ? purchaseErrorInfo(query.error).message : undefined} action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  const describe = (receipt: Receipt) => `${formatDateBR(receipt.createdAt, companyZone)} — ${nameOf(receipt.supplierPartyId)} (${receipt.source === "xml" ? "nota" : "manual"}, ${RECEIPT_STATUS_LABEL[receipt.status].toLowerCase()})`;
  const columns: DataTableColumn<Receipt>[] = [
    { id: "date", header: "Criado em", cell: (receipt) => formatDateBR(receipt.createdAt, companyZone) },
    { id: "supplier", header: "Fornecedor", cell: (receipt) => nameOf(receipt.supplierPartyId) },
    { id: "source", header: "Origem", cell: (receipt) => (receipt.source === "xml" ? "Nota (XML)" : "Manual") },
    { id: "cost", header: "Custo da entrada", cell: (receipt) => formatCentsOrDash(receipt.totalCostCents), className: "text-right" },
    ...(withoutNote ? [{ id: "charged", header: "Valor cobrado", cell: chargedText, className: "text-right" }] : []),
    { id: "status", header: "Situação", cell: (receipt) => <StatusBadge label={RECEIPT_STATUS_LABEL[receipt.status]} tone={TONE[receipt.status]} /> },
    { id: "open", header: "Abrir", cell: (receipt) => <Button type="button" size="sm" variant="outline" onClick={() => onOpen(receipt)} aria-label={`Abrir o recebimento de ${describe(receipt)}`}>Abrir</Button> },
  ];

  const empty = withoutNote
    ? <ScreenState kind="empty" headingLevel="h2" title="Nenhum recebimento sem nota" description="Todo recebimento feito à mão e confirmado já está ligado à nota do fornecedor." action={{ label: "Limpar filtro", onClick: () => setStatus(undefined) }} />
    : status
    ? <ScreenState kind="empty" headingLevel="h2" title="Nenhum recebimento nesta situação" description="O filtro escondeu os demais recebimentos." action={{ label: "Limpar filtro", onClick: () => setStatus(undefined) }} />
    : <ScreenState kind="empty" headingLevel="h2" title="Nenhum recebimento ainda" description="Abra um pedido aprovado e use “Receber mercadoria”, ou dê entrada por uma nota recebida." />;

  return (
    <section aria-label="Recebimentos de mercadoria" className="space-y-4">
      <div role="group" aria-label="Recebimentos por situação" className="flex flex-wrap gap-2">
        {FILTERS.map((filter) => (
          <Button key={filter.label} type="button" size="sm" variant={!withoutNote && status === filter.id ? "default" : "outline"} aria-pressed={!withoutNote && status === filter.id} onClick={() => setStatus(filter.id)}>{filter.label}</Button>
        ))}
        <Button type="button" size="sm" variant={withoutNote ? "default" : "outline"} aria-pressed={withoutNote} onClick={showWithoutNote}>Sem nota</Button>
      </div>
      {withoutNote ? <p className="text-sm text-muted-foreground">Recebimentos feitos à mão e confirmados que nunca receberam a nota. Cobre a nota do fornecedor; quando ela chegar, ligue-a pela tela de notas recebidas. A conta a pagar não muda sozinha: onde o valor cobrado não foi informado, confira a conta com o boleto.</p> : null}
      <DataTable
        label="Recebimentos"
        columns={columns}
        rows={query.data?.items ?? []}
        getRowId={(receipt) => receipt.id}
        state={kind === "loading" ? "loading" : "ready"}
        emptyState={empty}
      />
      {query.data ? <Pager page={pageNumber} pageSize={PAGE_SIZE} total={query.data.total} onPage={setPageNumber} /> : null}
    </section>
  );
}
