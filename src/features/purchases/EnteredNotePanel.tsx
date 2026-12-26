import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";

import type { PurchaseErrorInfo } from "./api";
import { formatCents, formatIssuedDay } from "./format";
import { useCancelReceipt, useDismissReceiptNote } from "./hooks";
import { ReasonDialog } from "./ReasonDialog";

export interface EnteredNotePanelProps {
  receiptId: string;
  /** O erro PURCHASE_RECEIPT_NOTE_ALREADY_ENTERED do confirm (as notas vêm do servidor, em `details.enteredNotes`). */
  info: PurchaseErrorInfo;
  /** O recebimento foi cancelado (a mercadoria já entrou pela nota): fechar o diálogo e o recebimento. */
  onCancelled: () => void;
  /** Registrado "é outra compra": a pessoa confirma de novo (a conta será a do recebimento). */
  onDismissed: () => void;
}

/** Final da chave de acesso (número e série estão nela): o suficiente para achar a nota sem a chave inteira. */
function shortKey(accessKey: string): string {
  return accessKey.length > 12 ? `…${accessKey.slice(-12)}` : accessKey;
}

/**
 * FIX-O13A (R2-M-01) na tela: a nota deste fornecedor já entrou no estoque pela entrada por XML (com a conta da nota) depois que
 * este recebimento manual foi aberto. Confirmar daria entrada e conta em DOBRO: o servidor recusou (409) e a tela mostra as notas
 * e as duas saídas — cancelar este recebimento (a mercadoria já entrou pela nota; quem pode excluir recebimento) ou, se for outra
 * compra, registrar isso com o motivo (só quem aprova compras) e confirmar de novo.
 */
export function EnteredNotePanel({ receiptId, info, onCancelled, onDismissed }: EnteredNotePanelProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const cancel = useCancelReceipt();
  const dismiss = useDismissReceiptNote();
  const [asking, setAsking] = useState<"cancel" | "dismiss" | null>(null);
  const canCancel = can("purchases", "delete");
  const canDismiss = can("purchases", "approve");
  const busy = cancel.isPending || dismiss.isPending;

  return (
    <section aria-label="Nota já entrou por XML" className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h3 className="font-semibold">A nota desta compra já entrou no estoque</h3>
      <p>
        Este fornecedor tem nota que já deu entrada pela entrada por XML, com a conta a pagar da nota, depois que este recebimento foi aberto.
        Confirmar este recebimento daria entrada e conta em dobro: nada foi gravado.
      </p>
      <ul aria-label="Notas deste fornecedor que já entraram por XML" className="space-y-2">
        {info.enteredNotes.map((note) => (
          <li key={note.id} className="rounded-md border border-border bg-background p-2">
            {`Nota ${shortKey(note.accessKey)}`}
            {note.issuedAt ? ` · emitida em ${formatIssuedDay(note.issuedAt, companyZone)}` : ""}
            {note.totalCents !== undefined ? ` · ${formatCents(note.totalCents)}` : ""}
            {note.purchaseOrderId ? " · com pedido" : " · sem pedido"}
          </li>
        ))}
      </ul>
      {canCancel || canDismiss ? (
        <div className="flex flex-wrap gap-2">
          {canCancel ? <Button type="button" variant="destructive" disabled={busy} onClick={() => setAsking("cancel")}>Cancelar recebimento</Button> : null}
          {canDismiss ? <Button type="button" variant="outline" disabled={busy} onClick={() => setAsking("dismiss")}>É outra compra</Button> : null}
        </div>
      ) : null}
      {!canDismiss ? (
        <p className="text-xs text-muted-foreground">
          {canCancel
            ? "Se for outra compra, peça a quem aprova compras para registrar isso; depois confirme de novo."
            : "O seu perfil não cancela este recebimento nem registra outra compra: peça a quem aprova compras para resolver."}
        </p>
      ) : null}
      <ReasonDialog
        open={asking === "cancel"}
        onOpenChange={(open) => setAsking(open ? "cancel" : null)}
        title="Cancelar este recebimento"
        description="A mercadoria já entrou no estoque pela nota: nada entra de novo e nenhuma conta nasce. O motivo fica no histórico."
        confirmLabel="Cancelar recebimento"
        onConfirm={(reason) => cancel.mutateAsync({ id: receiptId, reason })}
        onDone={() => {
          toast.success("Recebimento cancelado. A entrada e a conta são as da nota.");
          onCancelled();
        }}
      />
      <ReasonDialog
        open={asking === "dismiss"}
        onOpenChange={(open) => setAsking(open ? "dismiss" : null)}
        title="Registrar que este recebimento é de outra compra"
        description="Nenhuma destas notas é desta mercadoria: o recebimento vai dar entrada e gerar a conta dele ao confirmar. Escreva por quê (de 10 a 500 caracteres)."
        confirmLabel="Registrar"
        onConfirm={(reason) => Promise.all(info.enteredNotes.map((note) => dismiss.mutateAsync({ receivedDocumentId: note.id, receiptIds: [receiptId], reason })))}
        onDone={() => {
          toast.success("Registrado: este recebimento é de outra compra. Confirme a entrada de novo.");
          onDismissed();
        }}
      />
    </section>
  );
}
