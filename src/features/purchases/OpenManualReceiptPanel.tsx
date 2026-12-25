import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { purchaseErrorInfo, type PurchaseErrorInfo } from "./api";
import { formatCents, formatDateBR } from "./format";
import { useDismissReceiptNote, useLinkReceiptNote } from "./hooks";
import { ActionError } from "./parts";
import { ReasonDialog } from "./ReasonDialog";

export interface OpenManualReceiptPanelProps {
  receivedDocumentId: string;
  /** O erro PURCHASE_XML_OPEN_MANUAL_RECEIPT da prévia (a lista vem do servidor, só o que a pessoa vê). */
  info: PurchaseErrorInfo;
  /** A nota foi ligada a um recebimento: não há mais entrada a fazer. */
  onLinked: () => void;
  /** A nota foi marcada como outra compra: refazer a prévia. */
  onDismissed: () => void;
}

/**
 * FIX-O10B (M-03): a mercadoria deste fornecedor já entrou por um recebimento manual sem nota. A tela NÃO deixa dar entrada de
 * novo: mostra os recebimentos em aberto e leva ao vínculo (a nota passa a usar o recebimento e a conta dele, sem entrar de
 * novo no estoque). Se for outra compra, quem aprova compras registra com o motivo e a entrada pela nota segue.
 */
export function OpenManualReceiptPanel({ receivedDocumentId, info, onLinked, onDismissed }: OpenManualReceiptPanelProps) {
  const companyZone = useCompanyZone();
  const link = useLinkReceiptNote();
  const dismiss = useDismissReceiptNote();
  // JUNCAO-O11 (triagem O10, T11): um guardião só, criado uma vez (antes `useRef(criar())` criava e descartava um a cada render).
  const [keeper] = useState(() => createIdempotencyKeeper("compra-vinculo"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const [asking, setAsking] = useState(false);
  const busy = link.isPending || dismiss.isPending;

  const linkTo = async (receiptId: string) => {
    setError(null);
    try {
      await link.mutateAsync({ receiptId, receivedDocumentId, idempotencyKey: keeper.keyFor(`${receiptId}|${receivedDocumentId}`) });
      keeper.reset();
      toast.success("Nota ligada ao recebimento. Nada entrou de novo no estoque e a conta a pagar é a do recebimento.");
      onLinked();
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <section aria-label="Recebimento manual em aberto" className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h3 className="font-semibold">Esta mercadoria pode já ter entrado no estoque</h3>
      <p>{info.message}</p>
      {info.openReceipts.length > 0 ? (
        <ul aria-label="Recebimentos sem nota deste fornecedor" className="space-y-2">
          {info.openReceipts.map((receipt) => (
            <li key={receipt.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2">
              <span>
                {`Recebido em ${formatDateBR(receipt.confirmedAt, companyZone)}`}
                {receipt.totalCostCents !== undefined ? ` · ${formatCents(receipt.totalCostCents)}` : ""}
                {receipt.purchaseOrderId ? " · com pedido" : " · sem pedido"}
              </span>
              <Button type="button" size="sm" disabled={busy} onClick={() => void linkTo(receipt.id)}>Ligar a nota a este recebimento</Button>
            </li>
          ))}
        </ul>
      ) : null}
      {info.hiddenOpenReceipts > 0 ? (
        <p className="text-xs text-muted-foreground">
          {`Há ${info.hiddenOpenReceipts === 1 ? "1 recebimento" : `${info.hiddenOpenReceipts} recebimentos`} deste fornecedor que o seu perfil não vê. Peça a quem cuida dessa unidade para ligar a nota.`}
        </p>
      ) : null}
      <ActionError info={error} />
      {info.openReceipts.length > 0 ? (
        <Button type="button" variant="outline" disabled={busy} onClick={() => setAsking(true)}>É outra compra</Button>
      ) : null}
      <ReasonDialog
        open={asking}
        onOpenChange={setAsking}
        title="Registrar que a nota é de outra compra"
        description="A nota não é de nenhum destes recebimentos: ela vai dar entrada no estoque e gerar a conta dela. Só quem aprova compras pode registrar. Escreva por quê (de 10 a 500 caracteres)."
        confirmLabel="Registrar e continuar"
        onConfirm={(reason) => dismiss.mutateAsync({ receivedDocumentId, receiptIds: info.openReceipts.map((receipt) => receipt.id), reason })}
        onDone={() => {
          toast.success("Registrado: a nota é de outra compra.");
          onDismissed();
        }}
      />
    </section>
  );
}
