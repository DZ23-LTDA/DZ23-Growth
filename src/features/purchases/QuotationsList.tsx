import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";

import { PAGE_SIZE, purchaseErrorInfo, type Quotation, type QuotationStatus } from "./api";
import { formatDateBR } from "./format";
import { useQuotations } from "./hooks";
import { useSupplierNames } from "./lookups";
import { Pager, QuotationStatusBadge } from "./parts";

const FILTERS: Array<{ id: QuotationStatus | undefined; label: string }> = [
  { id: undefined, label: "Todas" },
  { id: "aberta", label: "Abertas" },
  { id: "concluida", label: "Concluídas" },
  { id: "cancelada", label: "Canceladas" },
];

export interface QuotationsListProps {
  onOpen: (quotation: Quotation) => void;
  onNew?: () => void;
}

/** F5-F1 — cotações: quantos fornecedores já responderam e a situação (tudo do servidor), com a página do servidor (P-d). */
export function QuotationsList({ onOpen, onNew }: QuotationsListProps) {
  const companyZone = useCompanyZone();
  const [status, setStatusValue] = useState<QuotationStatus | undefined>(undefined);
  const [pageNumber, setPageNumber] = useState(1);
  const query = useQuotations(status, { offset: (pageNumber - 1) * PAGE_SIZE });
  const { nameOf } = useSupplierNames();
  const kind = useScreenState(query, { isEmpty: () => false });
  const setStatus = (next: QuotationStatus | undefined) => { setStatusValue(next); setPageNumber(1); };

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} headingLevel="h2" title={kind === "error" ? "Não foi possível carregar as cotações" : undefined} description={kind === "error" ? purchaseErrorInfo(query.error).message : undefined} action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} />;
  }

  const columns: DataTableColumn<Quotation>[] = [
    { id: "items", header: "Itens", cell: (quotation) => `${quotation.items.length} ${quotation.items.length === 1 ? "item" : "itens"}` },
    {
      id: "suppliers",
      header: "Fornecedores",
      cell: (quotation) => {
        const answered = quotation.suppliers.filter((supplier) => supplier.respondedAt !== null).length;
        return <span title={quotation.suppliers.map((supplier) => nameOf(supplier.supplierPartyId)).join(", ")}>{`${answered} de ${quotation.suppliers.length} responderam`}</span>;
      },
    },
    { id: "due", header: "Responder até", cell: (quotation) => formatDateBR(quotation.dueOn, companyZone) },
    { id: "status", header: "Situação", cell: (quotation) => <QuotationStatusBadge status={quotation.status} /> },
    { id: "open", header: "Abrir", cell: (quotation) => <Button type="button" size="sm" variant="outline" onClick={() => onOpen(quotation)} aria-label={`Abrir a cotação de ${formatDateBR(quotation.dueOn, companyZone)}`}>Abrir</Button> },
  ];

  return (
    <section aria-label="Cotações de compra" className="space-y-4">
      <div role="group" aria-label="Cotações por situação" className="flex flex-wrap gap-2">
        {FILTERS.map((filter) => (
          <Button key={filter.label} type="button" size="sm" variant={status === filter.id ? "default" : "outline"} aria-pressed={status === filter.id} onClick={() => setStatus(filter.id)}>{filter.label}</Button>
        ))}
      </div>
      <DataTable
        label="Cotações"
        columns={columns}
        rows={query.data?.items ?? []}
        getRowId={(quotation) => quotation.id}
        state={kind === "loading" ? "loading" : "ready"}
        emptyState={status ? (
          <ScreenState kind="empty" headingLevel="h2" title="Nenhuma cotação nesta situação" description="O filtro escondeu as demais cotações." action={{ label: "Limpar filtro", onClick: () => setStatus(undefined) }} />
        ) : (
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma cotação ainda"
            description="Peça preço a mais de um fornecedor, compare e gere os pedidos de uma vez."
            action={onNew ? { label: "Nova cotação", onClick: onNew } : undefined}
          />
        )}
      />
      {query.data ? <Pager page={pageNumber} pageSize={PAGE_SIZE} total={query.data.total} onPage={setPageNumber} /> : null}
    </section>
  );
}
