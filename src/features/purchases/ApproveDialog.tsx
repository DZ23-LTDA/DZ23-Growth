import { useRef, useState } from "react";

import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { purchaseErrorInfo, type PurchaseErrorInfo, type PurchaseOrder } from "./api";
import { formatCents } from "./format";
import { useApproveOrder, useOrderPreview } from "./hooks";
import { useSupplierNames } from "./lookups";
import { ActionError, DetailRow } from "./parts";

export interface ApproveDialogProps {
  order: PurchaseOrder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApproved?: (order: PurchaseOrder) => void;
}

/**
 * F5-F1 — aprovação do pedido (confirmação vinculada, regra 6): mostra o resumo que o servidor devolveu na prévia e envia o
 * `previewHash`. Pedido que mudou depois da prévia volta como "prévia velha": a pessoa vê de novo antes de aprovar.
 */
export function ApproveDialog({ order, open, onOpenChange, onApproved }: ApproveDialogProps) {
  const [nonce, setNonce] = useState(0);
  const preview = useOrderPreview(order.id, open, nonce);
  const approve = useApproveOrder();
  const keeper = useRef(createIdempotencyKeeper("compra-aprovar"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const { nameOf } = useSupplierNames();

  const data = preview.data;
  // P-d: quem criou o pedido, pelo NOME que o servidor manda (contrato da auditoria O7, Lote A). Sem nome, nada (nunca o id).
  const creatorName = data?.createdByName?.trim() || data?.order.createdByName?.trim() || null;
  const reload = () => {
    setError(null);
    setNonce((value) => value + 1);
  };

  const confirm = async () => {
    if (!data) return;
    setError(null);
    try {
      const result = await approve.mutateAsync({ id: order.id, previewHash: data.previewHash, idempotencyKey: keeper.current.keyFor(data.previewHash) });
      keeper.current.reset();
      onOpenChange(false);
      onApproved?.(result.order);
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{`Aprovar o pedido ${order.number}`}</DialogTitle>
          <DialogDescription>Confira o resumo. Depois de aprovado, o pedido pode ser recebido.</DialogDescription>
        </DialogHeader>
        {preview.isPending ? <ScreenState kind="loading" headingLevel="h2" title="Carregando o resumo do pedido…" /> : null}
        {preview.isError ? (
          <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o resumo" description={purchaseErrorInfo(preview.error).message} action={{ label: "Tentar de novo", onClick: reload }} />
        ) : null}
        {data ? (
          <div className="space-y-3">
            <dl className="divide-y divide-border rounded-md border border-border px-3">
              <DetailRow label="Fornecedor">{nameOf(data.order.supplierPartyId)}</DetailRow>
              {creatorName ? <DetailRow label="Criado por">{creatorName}</DetailRow> : null}
              <DetailRow label="Itens">{String(data.order.lines.length)}</DetailRow>
              <DetailRow label="Total do pedido" strong>{formatCents(data.order.totalCents)}</DetailRow>
            </dl>
            <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              <li>O que muda: o pedido passa a Aprovado e pode ser recebido.</li>
              <li>Nada entra no estoque nem vira conta a pagar até o recebimento.</li>
              <li>Para desfazer: cancele o pedido antes do primeiro recebimento.</li>
            </ul>
            {!data.canApprove ? (
              <p role="alert" className="text-sm font-medium text-danger">
                {data.differentApproverRequired && data.approvalRule
                  ? `Você não pode aprovar o próprio pedido acima de ${formatCents(data.approvalRule.minTotalCents)}. Peça a outra pessoa com permissão de aprovar.`
                  : "O seu perfil não pode aprovar este pedido agora."}
              </p>
            ) : null}
          </div>
        ) : null}
        <ActionError info={error} onRetry={error?.previewStale ? reload : undefined} retryLabel="Ver o pedido de novo" />
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={approve.isPending} onClick={() => onOpenChange(false)}>Voltar</Button>
          <Button type="button" disabled={!data || !data.canApprove || approve.isPending} onClick={() => void confirm()}>Aprovar pedido</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
