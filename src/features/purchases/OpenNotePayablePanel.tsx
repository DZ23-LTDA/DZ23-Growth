import { useState } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { Button } from "@/components/ui/button";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { purchaseErrorInfo, type PurchaseErrorInfo } from "./api";
import { formatCents, formatIssuedDay } from "./format";
import { useDismissReceiptNote, useLinkReceiptNote } from "./hooks";
import { ActionError } from "./parts";
import { ReasonDialog } from "./ReasonDialog";

export interface OpenNotePayablePanelProps {
  receiptId: string;
  /** A prévia e os aceites do confirm: "confirmar e ligar" confirma exatamente o que foi conferido. */
  previewHash: string;
  acceptedDivergenceIds: string[];
  /** O erro PURCHASE_RECEIPT_OPEN_NOTE_PAYABLE do confirm (as notas vêm do servidor). */
  info: PurchaseErrorInfo;
  /** O recebimento foi confirmado e ligado à nota: fechar o diálogo. */
  onLinked: () => void;
  /** Registrado "é outra compra": a pessoa confirma de novo (a conta será a do recebimento). */
  onDismissed: () => void;
}

/** Final da chave de acesso (número e série estão nela): o suficiente para achar a nota sem a chave inteira. */
function shortKey(accessKey: string): string {
  return accessKey.length > 12 ? `…${accessKey.slice(-12)}` : accessKey;
}

/**
 * FIX-O11A (REQ-F5-011, caminho inverso): a nota deste fornecedor já virou conta a pagar pela tela de notas recebidas (F4) e
 * ainda não tem recebimento ligado. Confirmar o recebimento sozinho criaria a SEGUNDA conta da mesma compra: a tela leva ao
 * vínculo ("confirmar e ligar" — a mercadoria entra no estoque e a conta é a da nota). Se for outra compra, quem aprova compras
 * registra com o motivo e o confirm normal segue.
 */
export function OpenNotePayablePanel({ receiptId, previewHash, acceptedDivergenceIds, info, onLinked, onDismissed }: OpenNotePayablePanelProps) {
  const companyZone = useCompanyZone();
  const link = useLinkReceiptNote();
  const dismiss = useDismissReceiptNote();
  const [keeper] = useState(() => createIdempotencyKeeper("compra-confirma-e-liga"));
  const [error, setError] = useState<PurchaseErrorInfo | null>(null);
  const [asking, setAsking] = useState(false);
  const busy = link.isPending || dismiss.isPending;

  const linkTo = async (noteId: string) => {
    setError(null);
    try {
      await link.mutateAsync({
        receiptId, receivedDocumentId: noteId, idempotencyKey: keeper.keyFor(`${receiptId}|${noteId}|${previewHash}|${acceptedDivergenceIds.join(",")}`),
        confirm: { previewHash, acceptedDivergenceIds },
      });
      keeper.reset();
      toast.success("Entrada confirmada e ligada à nota. A conta a pagar é a da nota: nenhuma conta nova.");
      onLinked();
    } catch (failure) {
      setError(purchaseErrorInfo(failure));
    }
  };

  return (
    <section aria-label="Nota com conta a pagar já lançada" className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      <h3 className="font-semibold">A nota desta compra já virou conta a pagar</h3>
      <p>Este fornecedor tem nota recebida que já virou conta a pagar e ainda não tem recebimento ligado: confirmar só o recebimento criaria uma segunda conta para a mesma compra.</p>
      <ul aria-label="Notas deste fornecedor com conta a pagar" className="space-y-2">
        {info.openNotes.map((note) => (
          <li key={note.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2">
            <span>
              {`Nota ${shortKey(note.accessKey)}`}
              {note.issuedAt ? ` · emitida em ${formatIssuedDay(note.issuedAt, companyZone)}` : ""}
              {note.totalCents !== undefined ? ` · ${formatCents(note.totalCents)}` : ""}
            </span>
            <Button type="button" size="sm" disabled={busy} onClick={() => void linkTo(note.id)}>Confirmar e ligar a esta nota</Button>
          </li>
        ))}
      </ul>
      <ActionError info={error} />
      <Button type="button" variant="outline" disabled={busy} onClick={() => setAsking(true)}>É outra compra</Button>
      <ReasonDialog
        open={asking}
        onOpenChange={setAsking}
        title="Registrar que este recebimento é de outra compra"
        description="Nenhuma destas notas é desta mercadoria: o recebimento vai gerar a conta dele ao confirmar. Só quem aprova compras pode registrar. Escreva por quê (de 10 a 500 caracteres)."
        confirmLabel="Registrar"
        onConfirm={(reason) => Promise.all(info.openNotes.map((note) => dismiss.mutateAsync({ receivedDocumentId: note.id, receiptIds: [receiptId], reason })))}
        onDone={() => {
          toast.success("Registrado: este recebimento é de outra compra. Confirme a entrada de novo.");
          onDismissed();
        }}
      />
    </section>
  );
}
