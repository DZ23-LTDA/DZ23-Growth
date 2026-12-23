import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import { purchaseErrorInfo, type OrderLine, type PurchaseErrorInfo, type PurchaseOrder } from "./api";
import { ApproveDialog } from "./ApproveDialog";
import { describeConversion, formatCents, formatDateBR, formatFactor, formatQty } from "./format";
import { useCancelOrder, useOrder, useOrderPreview, useRejectOrder, useSubmitOrder } from "./hooks";
import { useLocationNames, useProductNames, useSupplierNames } from "./lookups";
import { ActionError, DetailRow, OrderStatusBadge } from "./parts";
import { PurchaseTimeline } from "./PurchaseTimeline";
import { ReasonDialog } from "./ReasonDialog";

export interface OrderDetailProps {
  orderId: string | null;
  onOpenChange: (open: boolean) => void;
  onEdit: (order: PurchaseOrder) => void;
  onReceive: (order: PurchaseOrder) => void;
}

function termsText(order: PurchaseOrder): string {
  const parts = order.paymentTerms.installments;
  if (parts.length === 0) return "À vista";
  return parts.map((part) => `${part.days === 0 ? "à vista" : `${part.days} dias`}: ${new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 2 }).format(part.percentPpm / 10_000)}%`).join(" · ");
}

/**
 * F5-F1 — pedido de compra: itens, totais, situação, ações e linha do tempo. Total, valor da linha e situação vêm do
 * servidor; as ações aparecem só para quem o servidor deixa fazê-las (perfil e alçada).
 */
export function OrderDetail({ orderId, onOpenChange, onEdit, onReceive }: OrderDetailProps) {
  const query = useOrder(orderId);
  const open = orderId !== null;
  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title={query.data ? `Pedido ${query.data.number}` : "Pedido de compra"}>
      {query.isPending && open ? <ScreenState kind="loading" headingLevel="h2" title="Carregando o pedido…" /> : null}
      {query.isError ? (
        purchaseErrorInfo(query.error).notFound
          ? <ScreenState kind="empty" headingLevel="h2" title="Pedido não encontrado" description="Ele pode ter sido removido ou estar fora do que o seu perfil vê." />
          : purchaseErrorInfo(query.error).forbidden
            ? <ScreenState kind="forbidden" headingLevel="h2" />
            : <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o pedido" description={purchaseErrorInfo(query.error).message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      ) : null}
      {query.data ? <OrderBody order={query.data} onEdit={onEdit} onReceive={onReceive} onClose={() => onOpenChange(false)} /> : null}
    </SidePanel>
  );
}

function OrderBody({ order, onEdit, onReceive, onClose }: { order: PurchaseOrder; onEdit: (order: PurchaseOrder) => void; onReceive: (order: PurchaseOrder) => void; onClose: () => void }) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const { nameOf: supplierName } = useSupplierNames();
  const { nameOf: productName, unitOf } = useProductNames();
  const { nameOf: locationName, canSee: seesLocations } = useLocationNames();
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const submit = useSubmitOrder();
  const reject = useRejectOrder();
  const cancel = useCancelOrder();

  const canEdit = can("purchases", "edit");
  const canApprove = can("purchases", "approve");
  const canDelete = can("purchases", "delete");
  const canReceive = can("purchases", "create");
  const awaiting = order.status === "aguardando_aprovacao";
  const preview = useOrderPreview(order.id, awaiting && canApprove, 0);
  const previewData = preview.data;
  const mayApprove = awaiting && canApprove && previewData?.canApprove === true;
  const selfApprovalBlocked = awaiting && canApprove && previewData !== undefined && !previewData.canApprove;
  // G-09: recusar não depende da prévia (nem usa o hash dela). Só some quando o servidor disse que esta pessoa não decide
  // este pedido (alçada: o próprio criador acima do valor).
  const mayReject = awaiting && canApprove && !selfApprovalBlocked;
  const previewFailed = awaiting && canApprove && preview.isError;

  const sendForApproval = async () => {
    setError(null);
    try {
      await submit.mutateAsync(order.id);
      toast.success("Pedido enviado para aprovação.");
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  const columns: DataTableColumn<OrderLine>[] = [
    { id: "product", header: "Produto", cell: (line) => <span className="font-medium">{line.description || productName(line.productId)}</span> },
    {
      id: "qty",
      header: "Quantidade",
      cell: (line) => {
        const stockUnit = unitOf(line.productId);
        return (
          <span>
            {`${formatQty(line.qtyMilli)} ${line.purchaseUnit}`}
            {line.conversionFactor4 !== 10_000 ? <span className="block text-xs text-muted-foreground">{stockUnit ? describeConversion(line.purchaseUnit, line.conversionFactor4, stockUnit) : `${line.purchaseUnit} com ${formatFactor(line.conversionFactor4)}`}</span> : null}
          </span>
        );
      },
    },
    { id: "received", header: "Recebido", cell: (line) => `${formatQty(line.receivedQtyMilli)} ${line.purchaseUnit}` },
    { id: "price", header: "Preço", cell: (line) => formatCents(line.unitPriceCents), className: "text-right" },
    { id: "total", header: "Total da linha", cell: (line) => formatCents(line.lineTotalCents), className: "text-right" },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <OrderStatusBadge status={order.status} />
        <span className="text-sm text-muted-foreground">{supplierName(order.supplierPartyId)}</span>
      </div>

      <dl className="divide-y divide-border rounded-md border border-border px-3">
        <DetailRow label="Depósito">{seesLocations ? locationName(order.locationId) : "Depósito do pedido"}</DetailRow>
        <DetailRow label="Previsão de entrega">{formatDateBR(order.expectedOn, companyZone)}</DetailRow>
        <DetailRow label="Condição de pagamento">{termsText(order)}</DetailRow>
        {order.cancelReason ? <DetailRow label="Motivo do cancelamento">{order.cancelReason}</DetailRow> : null}
      </dl>

      <DataTable label="Itens do pedido" columns={columns} rows={order.lines} getRowId={(line) => line.id} state="ready" emptyState={<p className="text-sm text-muted-foreground">Pedido sem itens.</p>} />

      <dl aria-label="Totais do pedido" className="divide-y divide-border rounded-md border border-border px-3">
        <DetailRow label="Mercadorias">{formatCents(order.goodsCents)}</DetailRow>
        <DetailRow label="Frete">{formatCents(order.freightCents)}</DetailRow>
        <DetailRow label="Seguro">{formatCents(order.insuranceCents)}</DetailRow>
        <DetailRow label="Outras despesas">{formatCents(order.otherCents)}</DetailRow>
        <DetailRow label="Desconto">{formatCents(order.discountCents)}</DetailRow>
        <DetailRow label="Total do pedido" strong>{formatCents(order.totalCents)}</DetailRow>
      </dl>
      <p className="text-xs text-muted-foreground">Os valores são calculados pelo servidor ao salvar o pedido.</p>

      {selfApprovalBlocked ? (
        <p role="alert" className="text-sm font-medium text-danger">
          {previewData?.differentApproverRequired && previewData.approvalRule
            ? `Você não pode aprovar o próprio pedido acima de ${formatCents(previewData.approvalRule.minTotalCents)}. Peça a outra pessoa com permissão de aprovar.`
            : "O seu perfil não pode aprovar este pedido agora."}
        </p>
      ) : null}

      {previewFailed ? (
        <ActionError
          info={{ ...purchaseErrorInfo(preview.error), message: `Não foi possível conferir se você pode aprovar este pedido. ${purchaseErrorInfo(preview.error).message}` }}
          onRetry={() => void preview.refetch()}
        />
      ) : null}

      <ActionError info={error} />

      <div className="flex flex-wrap gap-2">
        {order.status === "rascunho" && canEdit ? <Button type="button" variant="outline" onClick={() => onEdit(order)}>Editar pedido</Button> : null}
        {order.status === "rascunho" && canEdit ? <Button type="button" disabled={submit.isPending} onClick={() => void sendForApproval()}>Enviar para aprovação</Button> : null}
        {mayApprove ? <Button type="button" onClick={() => setApproving(true)}>Aprovar pedido</Button> : null}
        {mayReject ? <Button type="button" variant="outline" onClick={() => setRejecting(true)}>Recusar</Button> : null}
        {(order.status === "aprovado" || order.status === "parcialmente_recebido") && canReceive ? <Button type="button" onClick={() => onReceive(order)}>Receber mercadoria</Button> : null}
        {canDelete && (order.status === "rascunho" || order.status === "aguardando_aprovacao" || (order.status === "aprovado" && canApprove)) ? (
          <Button type="button" variant="ghost" onClick={() => setCancelling(true)}>Cancelar pedido</Button>
        ) : null}
      </div>

      <section aria-label="Histórico" className="space-y-2">
        <h3 className="text-sm font-semibold">Histórico</h3>
        <PurchaseTimeline orderId={order.id} />
      </section>

      {approving ? <ApproveDialog order={order} open onOpenChange={setApproving} onApproved={() => { toast.success("Pedido aprovado."); }} /> : null}
      <ReasonDialog
        open={rejecting}
        onOpenChange={setRejecting}
        title={`Recusar o pedido ${order.number}`}
        description="O pedido volta para rascunho e quem comprou corrige e envia de novo. O motivo fica no histórico."
        confirmLabel="Recusar pedido"
        onConfirm={(reason) => reject.mutateAsync({ id: order.id, reason })}
      />
      <ReasonDialog
        open={cancelling}
        onOpenChange={setCancelling}
        title={`Cancelar o pedido ${order.number}`}
        description="O pedido cancelado não pode mais ser recebido nem reaberto. O motivo fica no histórico."
        confirmLabel="Cancelar pedido"
        onConfirm={(reason) => cancel.mutateAsync({ id: order.id, reason })}
        onDone={onClose}
      />
    </div>
  );
}
