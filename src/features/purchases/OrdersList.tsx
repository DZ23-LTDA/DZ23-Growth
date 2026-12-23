import { useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { useScreenState } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";

import { ORDER_STATUSES, PAGE_SIZE, purchaseErrorInfo, type OrderStatus, type PurchaseOrder } from "./api";
import { formatCents, formatDateBR } from "./format";
import { useOrders } from "./hooks";
import { ORDER_STATUS_LABEL } from "./labels";
import { useSupplierNames } from "./lookups";
import { OrderStatusBadge, Pager } from "./parts";

/** Situações que têm contador no alto da lista (o cancelado fica só como filtro). */
const COUNTER_STATUSES = ORDER_STATUSES.filter((status) => status !== "cancelado");

export interface OrdersListProps {
  onOpen: (order: PurchaseOrder) => void;
  onNew?: () => void;
}

/**
 * F5-F1 — lista de pedidos de compra com os contadores por situação (do servidor), o filtro e a paginação do servidor
 * (P-d). Total e situação são os do servidor; a tela não soma nada. O `?registro=` da busca abre o pedido pelo id (P-a), sem
 * depender de ele estar nesta página.
 */
export function OrdersList({ onOpen, onNew }: OrdersListProps) {
  const companyZone = useCompanyZone();
  const [status, setStatusValue] = useState<OrderStatus | undefined>(undefined);
  const [pageNumber, setPageNumber] = useState(1);
  const query = useOrders({ ...(status ? { status } : {}), limit: PAGE_SIZE, offset: (pageNumber - 1) * PAGE_SIZE });
  const { nameOf } = useSupplierNames();
  const kind = useScreenState(query, { isEmpty: (data) => (data as { items: unknown[] }).items.length === 0 && !status });
  const page = query.data;
  // Trocar a situação volta para a primeira página (a página 3 de "todos" pode não existir em "aprovados").
  const setStatus = (next: OrderStatus | undefined) => { setStatusValue(next); setPageNumber(1); };

  const columns: DataTableColumn<PurchaseOrder>[] = [
    { id: "number", header: "Pedido", cell: (order) => <span className="font-medium">{order.number}</span> },
    { id: "supplier", header: "Fornecedor", cell: (order) => nameOf(order.supplierPartyId) },
    { id: "expected", header: "Previsão", cell: (order) => formatDateBR(order.expectedOn, companyZone) },
    { id: "total", header: "Total", cell: (order) => formatCents(order.totalCents), className: "text-right" },
    { id: "status", header: "Situação", cell: (order) => <OrderStatusBadge status={order.status} /> },
    {
      id: "open",
      header: "Abrir",
      cell: (order) => <Button type="button" size="sm" variant="outline" onClick={() => onOpen(order)} aria-label={`Abrir o pedido ${order.number}`}>Abrir</Button>,
    },
  ];

  if (kind === "forbidden" || kind === "error" || kind === "offline") {
    return <ScreenState kind={kind} title={kind === "error" ? "Não foi possível carregar os pedidos" : undefined} description={kind === "error" ? purchaseErrorInfo(query.error).message : undefined} action={kind === "error" ? { label: "Tentar de novo", onClick: () => void query.refetch() } : undefined} headingLevel="h2" />;
  }

  return (
    <section aria-label="Pedidos de compra" className="space-y-4">
      {page?.partial ? <p className="text-sm text-muted-foreground">Você vê só os pedidos que criou.</p> : null}
      {page ? (
        <div role="group" aria-label="Pedidos por situação" className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant={status === undefined ? "default" : "outline"} aria-pressed={status === undefined} onClick={() => setStatus(undefined)}>Todos</Button>
          {COUNTER_STATUSES.map((item) => (
            <Button key={item} type="button" size="sm" variant={status === item ? "default" : "outline"} aria-pressed={status === item} onClick={() => setStatus(item)}>
              {`${ORDER_STATUS_LABEL[item]} (${page.counters[item]})`}
            </Button>
          ))}
          <Button type="button" size="sm" variant={status === "cancelado" ? "default" : "outline"} aria-pressed={status === "cancelado"} onClick={() => setStatus("cancelado")}>Cancelados</Button>
        </div>
      ) : null}
      <DataTable
        label="Pedidos de compra"
        columns={columns}
        rows={page?.items ?? []}
        getRowId={(order) => order.id}
        state={kind === "loading" ? "loading" : "ready"}
        emptyState={(
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title={status ? "Nenhum pedido nesta situação" : "Nenhum pedido de compra ainda"}
            description={status ? "Escolha outra situação para ver os demais pedidos." : "Crie o primeiro pedido para o fornecedor e acompanhe a aprovação e o recebimento aqui."}
            action={onNew && !status ? { label: "Novo pedido", onClick: onNew } : undefined}
          />
        )}
      />
      {page ? <Pager page={pageNumber} pageSize={PAGE_SIZE} total={page.total} onPage={setPageNumber} /> : null}
    </section>
  );
}
